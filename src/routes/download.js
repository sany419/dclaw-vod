import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { URL } from 'node:url';
import { getDb } from '../db/index.js';
import { ok, badRequest, notFound } from '../lib/http.js';
import { config, dirs } from '../config.js';
import { normTitleKey } from '../lib/titlekey.js';

/**
 * 播放页 / 管理后台的「下载到 NAS」。
 *
 * 流程：前端只传 episodeId（单个）或 videoId（整部），服务端从库里取真实地址，
 * 用容器的 ffmpeg 把 m3u8 / mp4 拉成 mp4 落到固定目录（/app/downloads，
 * 对应 compose 里的 ./downloads 挂载，不可修改），不会变成任意 URL 下载器。
 *
 * 可靠性：
 * - 候选源：当前线路 → 同影片其它线路 → 同名影片同名集，按顺序自动重试；
 * - 看门狗：卡住（连续 N 秒没进展）或平均速度过低，自动换下一个源；
 * - 同一集重复下载时，先删掉上一次留下的半成品，避免目录里堆一堆同名残缺文件；
 * - 并发上限 2，整部下载走队列，避免把 NAS 打满。
 */

const FF_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
/** 可被 ffmpeg 直接拉取的媒体直链（否则视为网页/分享页） */
const MEDIA_RE = /\.(m3u8|mp4|flv|mkv|ts)(\?|#|$)/i;
const MAX_RUNNING = 2; // 同时进行的下载任务上限
const MAX_KEEP = 300; // 内存里最多保留多少条历史任务记录

/** 「太慢/卡住」判定：平均速度低于该值（KB/s），或连续这么久没有进展，就自动换下一个源 */
const MIN_BPS = Math.max(10, Number(process.env.DOWNLOAD_MIN_SPEED_KBPS || 40)) * 1024;
const STALL_SEC = Math.max(5, Number(process.env.DOWNLOAD_STALL_SEC || 12));
const SLOW_AFTER_SEC = Math.max(10, Number(process.env.DOWNLOAD_SLOW_AFTER_SEC || 25));

/** 测速：每个源最多试这么久，并行探测后按实测速度排序，直接下最快的那个 */
const PROBE_MS = Math.max(1200, Number(process.env.DOWNLOAD_PROBE_MS || 2600));
const PROBE_CONCURRENCY = 6;
const MAX_PROBE = 24; // 一次最多探测多少个源
const PROBE_TTL_MS = 10 * 60 * 1000; // 同一部片 10 分钟内复用测速结果，避免每集都测一遍
const probeCache = new Map(); // titleKey -> { at, urls: [最快→最慢], best }

/** 探测单个源的真实下载速度（byte/s）：m3u8 取第一个分片，mp4 直接拉前几 MB */
async function probeBps(url, ms) {
  const t0 = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms + 1500);
  let bytes = 0;
  try {
    let target = url;
    let headers = { 'user-agent': FF_UA };
    try {
      const u = new URL(url);
      headers.referer = u.origin + '/';
    } catch {
      /* ignore */
    }
    if (/\.m3u8(\?|#|$)/i.test(url)) {
      const r = await fetch(url, { signal: ac.signal, headers });
      if (!r.ok) return 0;
      const txt = await r.text();
      const seg = txt
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s && !s.startsWith('#'));
      if (!seg) return 0;
      target = new URL(seg, url).toString();
    }
    const r2 = await fetch(target, { signal: ac.signal, headers });
    if (!r2.ok || !r2.body) return 0;
    const reader = r2.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (Date.now() - t0 > ms) {
        try {
          reader.cancel();
        } catch {
          /* ignore */
        }
        break;
      }
    }
  } catch {
    /* 超时/连不上 → 速度按 0 算 */
  } finally {
    clearTimeout(timer);
  }
  const dt = Math.max(0.25, (Date.now() - t0) / 1000);
  return Math.round(bytes / dt);
}

/**
 * 把候选源按「实测速度」排序，最快的放第一位。
 * force=true 时忽略 10 分钟缓存（下载中途变慢时重新测一遍）。
 */
async function rankCandidates(job, force) {
  if (!job.candidates.length) return 0;
  if (job.candidates.length === 1) return 0;

  const key = job.titleKey || normTitleKey(job.title);
  const hit = probeCache.get(key);
  if (!force && hit && Date.now() - hit.at < PROBE_TTL_MS) {
    const order = new Map(hit.urls.map((u, i) => [u, i]));
    job.candidates.sort(
      (a, b) => (order.has(a.url) ? order.get(a.url) : 999) - (order.has(b.url) ? order.get(b.url) : 999),
    );
    if (order.has(job.candidates[0].url)) return hit.best || 0;
  }

  const list = job.candidates.slice(0, MAX_PROBE);
  const speed = new Map();
  let idx = 0;
  const worker = async () => {
    while (idx < list.length) {
      const c = list[idx];
      idx += 1;
      speed.set(c.url, await probeBps(c.url, PROBE_MS));
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, list.length) }, worker));

  job.candidates.sort((a, b) => (speed.get(b.url) || 0) - (speed.get(a.url) || 0));
  const best = speed.get(job.candidates[0].url) || 0;
  probeCache.set(key, { at: Date.now(), urls: job.candidates.map((c) => c.url), best });
  if (probeCache.size > 300) probeCache.delete(probeCache.keys().next().value);
  return best;
}

/** 回源重新采集这部片（可能有新线路/新集），然后重建候选源 */
async function recollect(job) {
  if (job.collected) return;
  job.collected = true;
  try {
    const port = process.env.PORT || 8080;
    const headers = { 'content-type': 'application/json' };
    if (config.gateUser && config.gatePass) {
      headers.authorization =
        'Basic ' + Buffer.from(`${config.gateUser}:${config.gatePass}`).toString('base64');
    }
    await fetch(`http://127.0.0.1:${port}/api/videos/${job.videoId}/refresh`, {
      method: 'POST',
      headers,
      body: '{}',
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    /* 回源失败就用手上的源，不影响下载 */
  }
  try {
    const row = episodeRow(getDb(), job.episodeId);
    if (row) {
      const cands = buildCandidates(getDb(), row);
      if (cands.length) {
        job.candidates = cands;
        job.candidateCount = cands.length;
      }
    }
  } catch {
    /* ignore */
  }
}

const jobs = new Map(); // jobId -> job
const byOut = new Map(); // 输出文件 -> jobId（同一文件并发去重）
let queue = []; // 待开始的 jobId
let seq = 0;

/**
 * 任务状态落盘：任务表只在内存里的话，容器一重启（部署、NAS 重启、手动重启）
 * 任务列表就全空、半成品 .part 还会被当成垃圾清掉，表现就是「下载自动消失了」。
 * 这里把任务状态写到 data/download-jobs.json，重启后自动恢复并重新排队。
 */
const STATE_FILE = path.join(config.dataDir, 'download-jobs.json');
let saveTimer = null;

function serialize(j) {
  return {
    id: j.id,
    videoId: j.videoId,
    episodeId: j.episodeId,
    title: j.title,
    epName: j.epName,
    file: j.file,
    outPath: j.outPath,
    tmpPath: j.tmpPath,
    candidates: j.candidates,
    candidateCount: j.candidateCount,
    attempt: j.attempt,
    url: j.url,
    altSource: j.altSource,
    status: j.status,
    bytes: j.bytes,
    size: j.size,
    time: j.time,
    error: j.error,
    note: j.note,
    movedTo: j.movedTo || '',
    archived: !!j.archived,
    createdAt: j.createdAt,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
  };
}

function saveNow() {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const list = [...jobs.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-MAX_KEEP)
      .map(serialize);
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list));
    fs.renameSync(tmp, STATE_FILE);
  } catch {
    /* 状态文件写不了不影响下载本身 */
  }
}

/** 合并短时间内的多次变更，避免每 4 秒看门狗都写一次盘 */
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 800);
  if (saveTimer.unref) saveTimer.unref();
}

/** 重启后恢复任务：已结束的保留历史，没下完的重新排队（换新地址重拉） */
function restoreJobs() {
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { total: 0, resumed: 0 };
  }
  if (!Array.isArray(list)) return { total: 0, resumed: 0 };

  let resumed = 0;
  for (const raw of list) {
    if (!raw || !raw.id || !raw.outPath || !raw.tmpPath) continue;
    const m = /_(\d+)$/.exec(String(raw.id));
    if (m) seq = Math.max(seq, Number(m[1]));
    const job = Object.assign(
      { ranked: false, collected: false, rankBusy: false, reRanks: 0, errTail: '', switching: false, proc: null, watchdog: null },
      raw,
    );
    // 旧版本写的是隐藏的 .xxx.mp4.part，统一改成正式名 + .part，下次重启后文件管理器里也看得见
    job.tmpPath = job.outPath + '.part';

    if (job.status === 'done' || job.status === 'error' || job.status === 'canceled') {
      jobs.set(job.id, job);
      continue;
    }
    // 没下完：地址可能已经过期，从库里重新取一遍候选源再排队
    try {
      const row = episodeRow(getDb(), job.episodeId);
      if (row) {
        const cands = buildCandidates(getDb(), row);
        if (cands.length) {
          job.candidates = cands;
          job.candidateCount = cands.length;
          job.url = cands[0].url;
          job.altSource = cands[0].source;
        }
      }
    } catch {
      /* 库暂时不可用就用旧地址试 */
    }
    job.status = 'queued';
    job.attempt = 0;
    job.bytes = 0;
    job.time = '';
    job.error = '';
    job.note = '服务重启，已自动续传';
    job.startedAt = 0;
    job.finishedAt = 0;
    jobs.set(job.id, job);
    byOut.set(job.outPath, job.id);
    queue.push(job.id);
    resumed += 1;
  }
  return { total: list.length, resumed };
}

function sanitize(name) {
  return (
    String(name || '视频')
      .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || '视频'
  );
}

/* ---------- 下载完成后按分类归档 ---------- */
/**
 * 顶级分类名：影片挂在「动作片」这类子分类下时，一路往上找到「电影」。
 * 取不到就返回空字符串，文件留在下载目录里不动。
 */
function topCategoryName(videoId) {
  try {
    const db = getDb();
    let row = db
      .prepare(
        `SELECT c.id, c.name, c.parent_id AS parentId
         FROM videos v LEFT JOIN categories c ON c.id = v.category_id
         WHERE v.id = ?`,
      )
      .get(Number(videoId));
    let guard = 0;
    while (row && row.parentId != null && guard < 8) {
      const p = db
        .prepare('SELECT id, name, parent_id AS parentId FROM categories WHERE id = ?')
        .get(row.parentId);
      if (!p) break;
      row = p;
      guard += 1;
    }
    return row && row.name ? String(row.name).trim() : '';
  } catch {
    return '';
  }
}

/** 分类名 → 目录名：去掉路径分隔符等文件系统非法字符 */
function folderName(name) {
  return (
    String(name || '')
      .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
      .replace(/^\.+/, '')
      .trim()
      .slice(0, 60) || ''
  );
}

/**
 * 片名归一化：只去空白，用来做「同一个文件夹」的精确比对。
 * 「凡人修仙传 慕兰之战」「凡人修仙传真人版」都会保持独立，不会被并到「凡人修仙传」。
 */
function normTitle(title) {
  return String(title || '')
    .replace(/[\s\u3000\u200e\u200f]+/g, '')
    .trim()
    .toLowerCase();
}

/** 去掉结尾年份（凡人修仙传2020 → 凡人修仙传），用于「同年份变体」的宽松匹配 */
function stripYear(name) {
  const s = normTitle(name);
  const t = s.replace(/[(（\[【]\s*(19|20)\d{2}\s*[)）\]】]$/, '').replace(/(19|20)\d{2}$/, '');
  return t.length >= 2 ? t : s;
}

/** 集数：> 1 就是多集剧（电视剧/动漫/短剧），归档要进 <片名> 文件夹 */
const epCountCache = new Map();
function episodeCount(videoId) {
  const id = Number(videoId);
  if (!id) return 0;
  if (epCountCache.has(id)) return epCountCache.get(id);
  let n = 0;
  try {
    const r = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM episodes e JOIN play_lines l ON l.id = e.line_id WHERE l.video_id = ?`,
      )
      .get(id);
    n = (r && Number(r.n)) || 0;
  } catch {
    n = 0;
  }
  epCountCache.set(id, n);
  return n;
}

/**
 * 单片分类（默认「电影」）：不建片名子文件夹，直接放分类根下。
 * 电影在源站常有「正片/预告/多条线路」几条 episode，按集数判断会误当成剧集，所以按分类直接排除。
 */
const FLAT_CATEGORIES = new Set(
  String(process.env.FLAT_CATEGORIES || '电影')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
function isFlatCategory(name) {
  const n = String(name || '').trim();
  if (!n) return false;
  if (FLAT_CATEGORIES.has(n)) return true;
  return /电影/.test(n);
}

/** 分类目录里已存在的「同一部剧」文件夹名，没有返回空串 */
function matchSeriesFolder(catDir, title) {
  const want = normTitle(title);
  if (!want) return '';
  let names = [];
  try {
    names = fs
      .readdirSync(catDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name);
  } catch {
    return '';
  }
  // 1) 完全同名（忽略空格）
  for (const n of names) if (normTitle(n) === want) return n;
  // 2) 只差结尾年份：凡人修仙传2020 ↔ 凡人修仙传
  const base = stripYear(want);
  const loose = names.filter((n) => stripYear(n) === base);
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) {
    // 多个候选（库自己就分裂了）：优先名字最短的那个，通常是不带年份的原名
    loose.sort((a, b) => a.length - b.length);
    return loose[0];
  }
  return '';
}

/**
 * 归档目标：<库目录>/<顶级分类>/[<片名>/]<文件名>。
 * 多集剧自动进片名子文件夹（已存在同名文件夹就复用，没有就新建）；单片电影仍直接放分类根下。
 */
function archiveTarget(videoId, fileName, title) {
  const folder = folderName(topCategoryName(videoId));
  if (!folder) return null;
  let dir = path.join(dirs.library, folder);
  let label = (dirs.libraryLabel || dirs.library) + '/' + folder;
  const name = String(title || '').trim();
  if (name && !isFlatCategory(folder) && episodeCount(videoId) > 1) {
    const sub = matchSeriesFolder(dir, name) || folderName(name);
    if (sub) {
      dir = path.join(dir, sub);
      label += '/' + sub;
    }
  }
  return { dir, label, path: path.join(dir, fileName) };
}

/**
 * 启动时把「顶级分类」的目录都建好（纪录片、生活、解说这类还没有文件夹的），
 * 以后新增顶级分类也会在下次启动时自动补上，不用手动去 NAS 里建。
 */
function ensureCategoryFolders() {
  let names = [];
  try {
    names = getDb()
      .prepare('SELECT name FROM categories WHERE parent_id IS NULL ORDER BY id')
      .all()
      .map((r) => r.name);
  } catch {
    return 0;
  }
  let made = 0;
  for (const name of names) {
    const folder = folderName(name);
    if (!folder) continue;
    try {
      fs.mkdirSync(path.join(dirs.library, folder), { recursive: true });
      made += 1;
    } catch {
      /* 库目录没挂载或没权限：下载完成时会再试一次，失败就留在下载目录 */
    }
  }
  return made;
}

/**
 * 把下完的文件从暂存目录搬到分类目录。
 * 同一分区下 rename 是瞬时且原子的；跨分区（比如以后换成独立硬盘）自动退化为复制后删除。
 * 返回归档后的目录（展示用），失败返回空串并留下 archiveError。
 */
function archiveFile(job) {
  const src = job.outPath;
  const fileName = path.basename(src);
  let t = null;
  try {
    t = archiveTarget(job.videoId, fileName, job.title);
  } catch {
    return '';
  }
  if (!t) return '';
  if (path.resolve(t.dir) === path.resolve(path.dirname(src))) return '';
  try {
    fs.mkdirSync(t.dir, { recursive: true });
    // 目标位置已经有同大小的文件（之前归档过）→ 只删暂存的，不重复搬
    try {
      const st = fs.statSync(t.path);
      if (!job.size || st.size === job.size) {
        fs.rmSync(src, { force: true });
        job.outPath = t.path;
        job.file = fileName;
        job.movedTo = t.label;
        job.archived = true;
        return t.label;
      }
    } catch {
      /* 目标不存在，正常搬 */
    }
    try {
      fs.renameSync(src, t.path);
    } catch {
      fs.copyFileSync(src, t.path);
      fs.rmSync(src, { force: true });
    }
    try {
      fs.chmodSync(t.path, 0o644); // 让宿主机其它应用也能读
    } catch {
      /* ignore */
    }
    job.outPath = t.path;
    job.file = fileName;
    job.movedTo = t.label;
    job.archived = true;
    return t.label;
  } catch (e) {
    job.archiveError = e.message;
    return '';
  }
}

/**
 * 把分类根目录下散落的多集文件收进 <分类>/<片名>/。
 * 只处理「文件名 = 片名 - 集名」且这部片集数 > 1 的；单片电影不动。
 * 已有同名文件夹（含年份差异）直接用，没有就新建。
 */
function groupSeriesFiles() {
  const out = { moved: 0, items: [], failed: [] };
  let cats = [];
  let byName = new Map();
  try {
    const db = getDb();
    cats = db
      .prepare('SELECT name FROM categories WHERE parent_id IS NULL ORDER BY id')
      .all()
      .map((r) => r.name);
    // 文件名里的片名是 sanitize 过的，比对时也统一 sanitize；记下原始片名，用来建文件夹
    for (const v of db.prepare("SELECT id, title FROM videos WHERE status = 'published'").all()) {
      const k = sanitize(v.title);
      if (k && !byName.has(k)) byName.set(k, { id: v.id, title: v.title });
    }
  } catch {
    return out;
  }
  for (const cat of cats) {
    const folder = folderName(cat);
    if (!folder) continue;
    if (isFlatCategory(folder)) continue; // 电影：单片直接放分类根下，不建文件夹
    const catDir = path.join(dirs.library, folder);
    let entries = [];
    try {
      entries = fs.readdirSync(catDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !/\.mp4$/i.test(ent.name)) continue;
      const title = ent.name.replace(/\.mp4$/i, '').split(' - ')[0];
      const hit = byName.get(title);
      if (!hit || episodeCount(hit.id) <= 1) continue;
      const sub = matchSeriesFolder(catDir, hit.title) || folderName(hit.title);
      if (!sub) continue;
      const srcPath = path.join(catDir, ent.name);
      const dstDir = path.join(catDir, sub);
      const dstPath = path.join(dstDir, ent.name);
      if (srcPath === dstPath) continue;
      try {
        fs.mkdirSync(dstDir, { recursive: true });
        let srcSize = 0;
        try {
          srcSize = fs.statSync(srcPath).size;
        } catch {
          srcSize = 0;
        }
        let already = false;
        try {
          const st = fs.statSync(dstPath);
          if (!srcSize || st.size === srcSize) already = true; // 里面已经有了，删掉外面这份
          else {
            out.failed.push({ name: ent.name, why: '文件夹里有同名但大小不同的文件' });
            continue;
          }
        } catch {
          /* 目标不存在 */
        }
        if (already) {
          fs.rmSync(srcPath, { force: true });
        } else {
          try {
            fs.renameSync(srcPath, dstPath);
          } catch {
            fs.copyFileSync(srcPath, dstPath);
            fs.rmSync(srcPath, { force: true });
          }
          try {
            fs.chmodSync(dstPath, 0o644);
          } catch {
            /* ignore */
          }
        }
        const label = (dirs.libraryLabel || dirs.library) + '/' + folder + '/' + sub;
        // 同步任务记录，后台「已完成」里路径跟着变
        for (const j of jobs.values()) {
          if (j.outPath === srcPath) {
            j.outPath = dstPath;
            j.file = ent.name;
            j.movedTo = label;
            j.archived = true;
          }
        }
        if (byOut.has(srcPath)) {
          const id = byOut.get(srcPath);
          byOut.delete(srcPath);
          byOut.set(dstPath, id);
        }
        out.moved += 1;
        out.items.push({ name: ent.name, to: label });
      } catch (e) {
        out.failed.push({ name: ent.name, why: e.message });
      }
    }
  }
  return out;
}

function publicJob(j) {
  const now = Date.now();
  const span = ((j.finishedAt || now) - (j.startedAt || j.createdAt)) / 1000;
  return {
    id: j.id,
    videoId: j.videoId,
    episodeId: j.episodeId,
    title: j.title,
    epName: j.epName,
    file: j.file,
    status: j.status, // queued | running | done | error | canceled
    bytes: j.bytes,
    size: j.size,
    time: j.time,
    error: j.error,
    note: j.note || '',
    altSource: j.altSource || '',
    speed: j.status === 'running' && span > 1 ? Math.round(j.bytes / span) : 0,
    tries: j.candidateCount ? `${Math.min(j.attempt + 1, j.candidateCount)}/${j.candidateCount}` : '',
    dir: j.archived && j.movedTo ? j.movedTo : dirs.downloadsLabel || dirs.downloads,
    movedTo: j.movedTo || '',
    archived: !!j.archived,
    dirInner: dirs.downloads,
    createdAt: j.createdAt,
    finishedAt: j.finishedAt || 0,
  };
}

/** 只允许删除下载目录下的文件，防止路径穿越 */
function safePath(name) {
  const base = path.basename(String(name || ''));
  if (!base || base === '.' || base === '..') return '';
  const p = path.join(dirs.downloads, base);
  if (!p.startsWith(dirs.downloads + path.sep)) return '';
  return p;
}

function listFiles() {
  let names = [];
  try {
    names = fs.readdirSync(dirs.downloads);
  } catch {
    return [];
  }
  return names
    // 点开头的临时文件（下载中的 .xxx.mp4.part）一律不算“已完成”
    .filter((n) => !n.startsWith('.') && !/\.part$/i.test(n))
    .map((n) => {
      const p = path.join(dirs.downloads, n);
      try {
        const st = fs.statSync(p);
        if (!st.isFile()) return null;
        return { name: n, size: st.size, mtime: st.mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
}

/** 已归档文件：搬出下载目录后就扫不到了，以任务记录为准（只列磁盘上还在的） */
function listArchived() {
  const out = [];
  const seen = new Set();
  for (const j of jobs.values()) {
    if (j.status !== 'done' || !j.archived || !j.outPath) continue;
    if (!j.outPath.startsWith(dirs.library + path.sep)) continue;
    const name = path.basename(j.outPath);
    if (seen.has(name)) continue;
    try {
      const st = fs.statSync(j.outPath);
      if (!st.isFile()) continue;
      seen.add(name);
      out.push({
        name,
        size: st.size,
        mtime: st.mtimeMs,
        archived: true,
        dir: j.movedTo || '',
        jobId: j.id,
      });
    } catch {
      /* 用户手动删了，忽略 */
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 允许删除/操作的范围：暂存目录 + 影视库（下载完的成品会被归档到库里） */
function inAllowedRoot(p) {
  const abs = path.resolve(String(p || ''));
  return [dirs.downloads, dirs.library].some(
    (base) => abs === path.resolve(base) || abs.startsWith(path.resolve(base) + path.sep),
  );
}

/** 删除时定位真实路径：先看下载目录，再看任务记录（限制在两个根目录内，防路径穿越） */
function resolveFile(name, jobId) {
  const p = safePath(name);
  if (p) {
    // safePath 只做路径拼接，文件可能已经被归档走了 —— 真存在才用它
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* 不在下载目录，往下找任务记录里的真实路径 */
    }
  }
  const base = path.basename(String(name || ''));
  const okJob = (j) =>
    j && j.status === 'done' && j.outPath && inAllowedRoot(j.outPath) && fs.existsSync(j.outPath);
  if (jobId) {
    const j = jobs.get(String(jobId));
    if (okJob(j)) return j.outPath;
  }
  if (!base) return '';
  for (const j of jobs.values()) if (okJob(j) && path.basename(j.outPath) === base) return j.outPath;
  return '';
}

/** 清理上次进程被强杀/重启后残留的半成品（.xxx.mp4.part）；keep 里的文件属于待续传任务，保留 */
function cleanupPartials(keep) {
  let names = [];
  try {
    names = fs.readdirSync(dirs.downloads);
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    if (!/\.part$/i.test(name)) continue;
    const p = path.join(dirs.downloads, name);
    if (keep && keep.has(p)) continue;
    try {
      fs.rmSync(p, { force: true });
      n++;
    } catch {
      /* ignore */
    }
  }
  return n;
}

function trimJobs() {
  if (jobs.size <= MAX_KEEP) return;
  const finished = [...jobs.values()]
    .filter((j) => j.status !== 'running' && j.status !== 'queued')
    .sort((a, b) => (a.finishedAt || a.createdAt) - (b.finishedAt || b.createdAt));
  while (jobs.size > MAX_KEEP && finished.length) {
    const j = finished.shift();
    jobs.delete(j.id);
  }
}

/**
 * 同一集重复下载（换源重下）时，取消旧任务、清掉旧的半成品。
 * 注意：**已下完的 .mp4 不动**——新任务写的是 .part，成功后才原子替换，
 * 否则「重新下一集」会让已经下好的文件凭空消失。
 */
function removeEpisodeFiles(job) {
  const prefix = sanitize(job.title) + ' - ' + sanitize(job.epName);
  const dir = path.dirname(job.outPath);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const re = new RegExp(
    '^\\.?' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '( \\(\\d+\\))?\\.mp4(\\.part)?$',
  );
  for (const n of names) {
    if (!re.test(n)) continue;
    const p = path.join(dir, n);
    const owner = byOut.get(p);
    if (owner && owner !== job.id) {
      const other = jobs.get(owner);
      if (other && (other.status === 'running' || other.status === 'queued')) {
        cancel(other, '同一集改用新的源，已取消旧任务');
      }
    }
    if (!/\.part$/i.test(n)) continue; // 正式文件保留
    try {
      fs.rmSync(p, { force: true });
    } catch {
      /* ignore */
    }
    byOut.delete(p);
  }
}

function pump() {
  const running = [...jobs.values()].filter((j) => j.status === 'running').length;
  let slots = MAX_RUNNING - running;
  while (slots > 0 && queue.length) {
    const id = queue.shift();
    const job = jobs.get(id);
    if (!job || job.status !== 'queued') continue;
    startAttempt(job);
    slots -= 1;
  }
}

function ffmpegArgs(src, outPath) {
  let origin = '';
  let isHttp = false;
  try {
    const u = new URL(src);
    // -user_agent / -headers / -rw_timeout 都是 http 协议专用参数，file:// 等传了会报 Option not found
    if (/^https?:$/i.test(u.protocol)) {
      isHttp = true;
      origin = u.origin;
    }
  } catch {
    /* ignore */
  }
  const isMp4 = /\.mp4(\?|$)/i.test(src);
  return [
    '-hide_banner',
    '-y',
    ...(isHttp ? ['-user_agent', FF_UA] : []),
    ...(origin ? ['-headers', `Referer: ${origin}/\r\nOrigin: ${origin}\r\n`] : []),
    ...(isHttp ? ['-rw_timeout', '20000000'] : []),
    '-i',
    src,
    '-c',
    'copy',
    // HLS 的 AAC 通常是 ADTS，转 mp4 需要该 bitstream filter；直链 mp4 不能加，否则报错
    ...(isMp4 ? [] : ['-bsf:a', 'aac_adtstoasc']),
    '-movflags',
    '+faststart',
    // 输出名是 .part（隐藏的临时文件），ffmpeg 无法按扩展名推断封装格式，必须显式指定
    '-f',
    'mp4',
    outPath,
  ];
}

function stopWatchdog(job) {
  if (job.watchdog) {
    clearInterval(job.watchdog);
    job.watchdog = null;
  }
}

/** 换到下一个候选源；没有下一个就返回 false 由调用方收尾 */
function switchToNext(job, reason) {
  if (job.switching) return false;
  if (job.attempt + 1 >= job.candidates.length) return false;
  job.switching = true;
  job.note = reason;
  try {
    if (job.proc) job.proc.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  job.attempt += 1;
  setTimeout(() => {
    if (job.status !== 'running') return;
    job.switching = false;
    startAttempt(job);
  }, 300);
  return true;
}

/**
 * 下载中途变慢/卡住：回源重新采集一次 → 把**所有候选源**重新并行测速 → 用最快的重下。
 * 每个任务最多触发一次，避免一直测速不下载。
 */
function reRankAndRestart(job, reason) {
  if (job.rankBusy || job.reRanks >= 1) return false;
  if (job.candidates.length < 2) return false; // 只有一个源，测速没意义
  job.reRanks += 1;
  job.rankBusy = true;
  job.note = reason;
  try {
    if (job.proc) job.proc.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  job.switching = true; // 让 exit 回调不要再去按顺序换源
  if (job.watchdog) {
    clearInterval(job.watchdog);
    job.watchdog = null;
  }
  (async () => {
    await recollect(job); // 可能有新线路
    const bps = await rankCandidates(job, true);
    if (job.status !== 'running') return;
    job.rankBusy = false;
    job.switching = false;
    job.attempt = 0;
    job.note =
      bps > 0
        ? `已重新采集并测速全部 ${job.candidateCount} 个源，改用最快（约 ${Math.round(bps / 1024)}KB/s）`
        : '已重新采集并测速全部源，但没有跑得动的源，继续重试';
    startProcess(job);
  })().catch(() => {
    job.rankBusy = false;
    job.switching = false;
    if (job.status !== 'running') return;
    if (!switchToNext(job, reason)) finishError(job);
  });
  return true;
}

/**
 * 真正开跑：先（首次）测速挑最快源，再交给 startProcess 拉流。
 * 有多个候选源时先并行测速，而不是按顺序硬试——这样「慢」在开始前就被排除了。
 */
function startAttempt(job) {
  if (!job.candidates.length) {
    finishError(job, '没有可用的下载地址');
    return;
  }
  if (!job.ranked && job.candidates.length > 1) {
    job.ranked = true;
    job.status = 'running';
    job.startedAt = job.startedAt || Date.now();
    job.bytes = 0;
    job.time = '';
    job.note = `正在测速 ${Math.min(job.candidates.length, MAX_PROBE)} 个源，挑最快的…`;
    job.wm = { t: Date.now(), bytes: 0, stall: 0, startedAt: Date.now() };
    saveSoon();
    rankCandidates(job, false)
      .then((bps) => {
        if (job.status !== 'running') return;
        job.attempt = 0;
        job.note = bps > 0 ? `已按测速选源（最快约 ${Math.round(bps / 1024)}KB/s）` : '';
        startProcess(job);
      })
      .catch(() => {
        if (job.status === 'running') {
          job.attempt = 0;
          startProcess(job);
        }
      });
    return;
  }
  startProcess(job);
}

/** 开始一次尝试（job.candidates[job.attempt]） */
function startProcess(job) {
  const cand = job.candidates[job.attempt];
  if (!cand) {
    finishError(job, '没有可用的下载地址');
    return;
  }
  job.status = 'running';
  job.startedAt = job.startedAt || Date.now();
  job.url = cand.url;
  job.altSource = cand.source;
  job.bytes = 0;
  job.time = '';
  job.errTail = '';
  job.wm = { t: Date.now(), bytes: 0, stall: 0, startedAt: Date.now() };
  // 先写到隐藏的临时文件，成功后再改名为正式文件名：
  // 否则下载中的半成品会出现在「已完成」列表里，看起来和「正在下载」一模一样
  const tmp = job.tmpPath;
  try {
    fs.rmSync(tmp, { force: true });
  } catch {
    /* ignore */
  }

  const proc = spawn('ffmpeg', ffmpegArgs(cand.url, tmp), {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  job.proc = proc;

  proc.stderr.on('data', (d) => {
    const s = d.toString();
    job.errTail = (job.errTail + s).slice(-800);
    const m = s.match(/time=(\d+:\d+:\d+\.\d+)/);
    if (m) job.time = m[1];
    try {
      job.bytes = fs.statSync(tmp).size;
    } catch {
      /* 文件还没建出来 */
    }
  });

  proc.on('error', (e) => {
    finishError(job, '无法启动 ffmpeg：' + e.message);
  });

  proc.on('exit', (code) => {
    let bytes = 0;
    try {
      bytes = fs.statSync(tmp).size;
    } catch {
      /* ignore */
    }
    job.bytes = bytes;

    if (code === 0 && bytes > 0) {
      stopWatchdog(job);
      // 原子改名 → 「已完成」里只会出现真正下完的文件；
      // POSIX 的 rename 会直接覆盖同名文件，所以重下一集时旧文件是「被替换」而不是先消失
      try {
        try {
          fs.renameSync(tmp, job.outPath);
        } catch {
          fs.rmSync(job.outPath, { force: true });
          fs.renameSync(tmp, job.outPath);
        }
        fs.chmodSync(job.outPath, 0o644); // 让宿主机其它应用也能读
      } catch (err) {
        finishError(job, '保存文件失败：' + err.message);
        return;
      }
      job.status = 'done';
      job.size = bytes;
      job.finishedAt = Date.now();
      job.note = job.note || '';
      // 按分类归档到影视库目录（/app/library/电影 这种）；失败就留在下载目录，不影响已下好的文件
      const before = job.outPath;
      const movedTo = archiveFile(job);
      if (movedTo) job.note = (job.note ? job.note + ' · ' : '') + '已归档到 ' + movedTo;
      else if (job.archiveError) job.note = (job.note ? job.note + ' · ' : '') + '归档失败，文件留在下载目录';
      byOut.delete(before);
      if (job.outPath !== before) byOut.delete(job.outPath);
      trimJobs();
      saveSoon();
      pump();
      return;
    }

    if (job.switching) return; // 看门狗已经在换源
    if (switchToNext(job, '当前源下载失败，已自动切换')) return;
    finishError(job);
  });

  // 速度看门狗
  stopWatchdog(job);
  job.watchdog = setInterval(() => {
    if (job.status !== 'running' || job.switching) return;
    const now = Date.now();
    const wm = job.wm;
    const dt = (now - wm.t) / 1000;
    if (dt < 4) return;
    const delta = job.bytes - wm.bytes;
    wm.t = now;
    wm.bytes = job.bytes;
    if (delta <= 0) wm.stall += dt;
    else wm.stall = 0;

    const elapsed = (now - wm.startedAt) / 1000;
    // 用「本次尝试的平均速度」而不是瞬时速度：mp4 是分段刷盘的，瞬时会低得离谱
    const avgBps = job.bytes / Math.max(1, elapsed);

    if (wm.stall >= STALL_SEC) {
      const msg = `源卡住 ${Math.round(wm.stall)} 秒没进展`;
      if (reRankAndRestart(job, msg + '，已重新采集并改下最快的源')) return;
      if (!switchToNext(job, msg + '，已自动切换')) wm.stall = 0;
      return;
    }
    if (elapsed >= SLOW_AFTER_SEC && avgBps < MIN_BPS) {
      const msg = `源速度过慢（平均 ${Math.round(avgBps / 1024)}KB/s）`;
      if (reRankAndRestart(job, msg + '，已重新采集并改下最快的源')) return;
      if (!switchToNext(job, msg + '，已自动切换')) {
        wm.startedAt = now; // 没有备选源就别反复判断
      }
    }
  }, 4000);

  saveSoon();
}

function finishError(job, msg) {
  stopWatchdog(job);
  job.status = 'error';
  job.finishedAt = Date.now();
  if (!job.error) {
    const lines = String(job.errTail || '')
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => x && !/^\s*(frame|size|video:|audio:|Stream|Output|Input|Metadata|Duration)/.test(x));
    const tail = lines.slice(-2).join(' / ').slice(0, 220);
    job.error = msg || (tail ? '拉流失败：' + tail : '下载失败');
    if (!msg && job.candidateCount > 1) job.error += `（已试 ${job.candidateCount} 个源）`;
  }
  // 失败：只删半成品；同名正式文件（之前下好的）保留
  try {
    if (job.tmpPath) fs.rmSync(job.tmpPath, { force: true });
  } catch {
    /* ignore */
  }
  byOut.delete(job.outPath);
  saveSoon();
  trimJobs();
  pump();
}

function cancel(job, reason) {
  if (!job || job.status === 'done' || job.status === 'error' || job.status === 'canceled') return;
  stopWatchdog(job);
  try {
    if (job.proc) job.proc.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  job.status = 'canceled';
  job.finishedAt = Date.now();
  job.error = reason || '已取消';
  // 只删半成品；已下完的同名文件保留（取消一个慢任务不该连带删掉之前下好的）
  try {
    if (job.tmpPath) fs.rmSync(job.tmpPath, { force: true });
  } catch {
    /* ignore */
  }
  byOut.delete(job.outPath);
  queue = queue.filter((x) => x !== job.id);
  saveSoon();
  pump();
}

/** 组装候选源：当前集 → 同影片其它线路 → 同名影片同名集 */
function buildCandidates(database, row) {
  const titleKey = row.titleKey || normTitleKey(row.title);
  const candidates = [];
  const push = (u, source) => {
    const v = String(u || '').trim();
    if (!v || !MEDIA_RE.test(v)) return;
    if (candidates.some((c) => c.url === v)) return;
    candidates.push({ url: v, source: source || '' });
  };
  push(row.url, '');
  const rows = database
    .prepare(
      `SELECT e.url, s.name AS sourceName
       FROM videos v
       JOIN play_lines l ON l.video_id = v.id
       JOIN episodes e ON e.line_id = l.id
       LEFT JOIN sources s ON s.id = v.source_id
       WHERE COALESCE(v.title_key, v.title) = ?
         AND e.name = ?
         AND (e.url LIKE '%.m3u8%' OR e.url LIKE '%.mp4%')
       ORDER BY (v.id = ?) DESC, e.id DESC
       LIMIT 24`,
    )
    .all(titleKey, row.epName, row.videoId);
  for (const a of rows) push(a.url, a.sourceName);
  return candidates;
}

/** 建一个下载任务（不立即启动，交给 pump）；skipExisting=true 时已下完的集直接跳过 */
function createJob({ database, row, episodeId, skipExisting }) {
  const candidates = buildCandidates(database, row);
  if (!candidates.length) {
    return { error: '这一集的地址是这个源给的网页（不是视频直链），其它源也没有可替代的直链。' };
  }

  // 下载目录固定为容器内 /app/downloads（compose 里的 ./downloads 挂载），不再支持修改
  try {
    fs.mkdirSync(dirs.downloads, { recursive: true });
  } catch {
    return { error: `下载目录不可写：${dirs.downloadsLabel || dirs.downloads}` };
  }

  const base = sanitize(row.title) + ' - ' + sanitize(row.epName);
  const outPath = path.join(dirs.downloads, `${base}.mp4`);
  // 临时文件不再用点开头：部分文件管理器默认隐藏点文件，看起来像「下载消失了」。
  // 用 .mp4.part 后缀同样能区分（播放器不会播放未完成的文件），后台列表也按类型过滤。
  const tmpPath = `${outPath}.part`;

  // 同一集已经有任务在跑/排队 → 直接复用，不重复下
  const existId = byOut.get(outPath);
  if (existId) {
    const exist = jobs.get(existId);
    if (exist && (exist.status === 'queued' || exist.status === 'running')) return { job: exist, exists: true };
  }

  // 已经下好了（批量下载时不要重复拉）—— 暂存目录和已归档的分类目录都要看
  if (skipExisting) {
    const targets = [outPath];
    const t = archiveTarget(row.videoId, path.basename(outPath), row.title);
    if (t) targets.push(t.path);
    for (const p of targets) {
      try {
        if (fs.statSync(p).size > 0) return { exists: true };
      } catch {
        /* 文件不存在，正常下载 */
      }
    }
  }

  const job = {
    id: 'dl' + Date.now().toString(36) + '_' + ++seq,
    videoId: row.videoId,
    episodeId,
    title: row.title,
    titleKey: row.titleKey || normTitleKey(row.title),
    epName: row.epName,
    file: path.basename(outPath),
    outPath,
    tmpPath,
    candidates,
    candidateCount: candidates.length,
    attempt: 0,
    ranked: false, // 是否已经按测速排过序
    collected: false, // 慢的时候是否已回源重采过
    rankBusy: false,
    reRanks: 0,
    url: candidates[0].url,
    altSource: candidates[0].source,
    status: 'queued',
    bytes: 0,
    size: 0,
    time: '',
    error: '',
    note: '',
    errTail: '',
    switching: false,
    proc: null,
    watchdog: null,
    createdAt: Date.now(),
    startedAt: 0,
    finishedAt: 0,
  };

  // 同一集重复下载（换源重下）：清掉旧文件与旧的慢任务，避免目录里堆积重复的半成品
  removeEpisodeFiles(job);

  jobs.set(job.id, job);
  byOut.set(outPath, job.id);
  queue.push(job.id);
  saveSoon();
  return { job };
}

function episodeRow(database, episodeId) {
  return database
    .prepare(
      `SELECT e.id AS epId, e.name AS epName, e.url, l.video_id AS videoId,
              v.title, v.title_key AS titleKey
       FROM episodes e
       JOIN play_lines l ON l.id = e.line_id
       JOIN videos v ON v.id = l.video_id
       WHERE e.id = ?`,
    )
    .get(episodeId);
}

export default async function downloadRoutes(app) {
  const db = () => getDb();

  // 先恢复上次的任务列表（容器重启不丢任务、没下完的自动续传），
  // 再把没有归属的 .part 当垃圾清掉
  const restored = restoreJobs();
  if (restored.resumed) app.log?.info?.(`下载：恢复 ${restored.resumed} 个未完成任务，已重新排队续传`);
  const keep = new Set(
    [...jobs.values()]
      .filter((j) => j.status === 'queued' || j.status === 'running')
      .map((j) => j.tmpPath),
  );
  const cleaned = cleanupPartials(keep);
  if (cleaned) app.log?.info?.(`下载：清理残留半成品 ${cleaned} 个`);
  // 顶级分类目录缺失就自动新建（纪录片/生活/解说这种一开始没有文件夹的）
  try {
    const folders = ensureCategoryFolders();
    if (folders) app.log?.info?.(`下载：已确保 ${folders} 个分类目录存在`);
  } catch {
    /* ignore */
  }
  pump();

  // 概览：目录 + 任务列表
  app.get('/download/info', async () => {
    const list = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).map(publicJob);
    return ok({
      dir: dirs.downloadsLabel || dirs.downloads,
      dirInner: dirs.downloads,
      libraryDir: dirs.libraryLabel || dirs.library,
      archiveOnDone: true,
      maxRunning: MAX_RUNNING,
      counts: {
        running: list.filter((j) => j.status === 'running').length,
        queued: list.filter((j) => j.status === 'queued').length,
        done: list.filter((j) => j.status === 'done').length,
        error: list.filter((j) => j.status === 'error').length,
      },
      jobs: list,
    });
  });

  // 下载目录里的实际文件（已完成的权威来源，重启也不会丢）+ 已归档到分类目录的
  app.get('/download/files', async () => {
    const staged = listFiles().map((f) => ({
      ...f,
      archived: false,
      dir: dirs.downloadsLabel || dirs.downloads,
    }));
    const names = new Set(staged.map((f) => f.name));
    const archived = listArchived().filter((f) => !names.has(f.name));
    for (const f of archived) names.add(f.name);
    const files = staged.concat(archived);
    const total = files.reduce((n, f) => n + f.size, 0);
    return ok({
      dir: dirs.downloadsLabel || dirs.downloads,
      libraryDir: dirs.libraryLabel || dirs.library,
      total,
      files,
    });
  });

  // 删除文件（批量）：只删下载目录里的文件，同时清掉对应任务记录
  app.post('/download/delete', async (request) => {
    const names = Array.isArray(request.body && request.body.names)
      ? request.body.names
      : request.body && request.body.name
        ? [request.body.name]
        : [];
    if (!names.length) throw badRequest('请选择要删除的文件');
    let deleted = 0;
    let freed = 0;
    const failed = [];
    for (const n of names) {
      const p = resolveFile(n, request.body && request.body.id);
      if (!p) {
        failed.push(n);
        continue;
      }
      const jid = byOut.get(p);
      if (jid) {
        const j = jobs.get(jid);
        if (j && (j.status === 'running' || j.status === 'queued')) cancel(j, '文件被删除，任务已取消');
        byOut.delete(p);
      }
      let exists = true;
      try {
        freed += fs.statSync(p).size;
      } catch {
        exists = false; // 文件已经不在了（比如任务取消时已删），不算失败
      }
      try {
        fs.rmSync(p, { force: true });
        if (exists) deleted += 1;
      } catch {
        failed.push(n);
        continue;
      }
      // 清掉指向这个文件的任务记录
      for (const [id, j] of jobs) if (j.outPath === p) jobs.delete(id);
    }
    saveSoon();
    return ok({ deleted, freed, failed });
  });

  // 手动整理：把还留在下载目录里的成品按片名找到分类，搬到对应的分类目录
  app.post('/download/archive', async () => {
    ensureCategoryFolders(); // 顺手补齐缺失的分类目录
    const moved = [];
    const failed = [];
    let pool = [];
    try {
      pool = getDb().prepare("SELECT id, title FROM videos WHERE status = 'published'").all();
    } catch {
      throw badRequest('数据库暂时不可用');
    }
    // 文件名里的片名是 sanitize 过的，比对时也统一 sanitize 一遍；记下原始片名用来建文件夹
    const byName = new Map();
    for (const v of pool) {
      const k = sanitize(v.title);
      if (k && !byName.has(k)) byName.set(k, { id: v.id, title: v.title });
    }
    for (const f of listFiles()) {
      const title = f.name.replace(/\.mp4$/i, '').split(' - ')[0];
      const hit = byName.get(title);
      if (!hit) {
        failed.push({ name: f.name, why: '库里找不到同名影片' });
        continue;
      }
      const videoId = hit.id;
      const before = path.join(dirs.downloads, f.name);
      const jobLike = { videoId, title: hit.title, outPath: before, size: f.size, file: f.name };
      const label = archiveFile(jobLike);
      if (!label) {
        failed.push({ name: f.name, why: '归档失败（库目录不可写？）' });
        continue;
      }
      // 同步任务记录，后台「已完成」里不会出现两条
      for (const j of jobs.values()) {
        if (j.outPath === before) {
          j.outPath = jobLike.outPath;
          j.file = jobLike.file;
          j.movedTo = label;
          j.archived = true;
          j.note = (j.note ? j.note + ' · ' : '') + '已归档到 ' + label;
        }
      }
      if (byOut.has(before)) {
        const id = byOut.get(before);
        byOut.delete(before);
        byOut.set(jobLike.outPath, id);
      }
      moved.push({ name: f.name, to: label });
    }
    // 再把分类根下散落的多集文件收进各自的片名文件夹（凡人修仙传 → 动漫/凡人修仙传/）
    const grouped = groupSeriesFiles();
    saveSoon();
    return ok({
      moved: moved.length,
      failed: failed.length,
      items: moved,
      errors: failed,
      grouped: grouped.moved,
      groupedItems: grouped.items,
      groupedErrors: grouped.failed,
    });
  });

  // 取消任务（运行的会 kill 并删半成品，排队的直接移除）
  app.post('/download/cancel', async (request) => {
    const ids = Array.isArray(request.body && request.body.ids)
      ? request.body.ids
      : request.body && request.body.id
        ? [request.body.id]
        : [];
    if (!ids.length) throw badRequest('请选择要取消的任务');
    let canceled = 0;
    for (const id of ids) {
      const j = jobs.get(String(id));
      if (!j) continue;
      if (j.status === 'running' || j.status === 'queued') {
        cancel(j, '手动取消');
        canceled += 1;
      }
    }
    return ok({ canceled });
  });

  // 清空失败/已取消记录
  app.post('/download/clear-failed', async () => {
    let cleared = 0;
    for (const [id, j] of [...jobs]) {
      if (j.status === 'error' || j.status === 'canceled') {
        jobs.delete(id);
        cleared += 1;
      }
    }
    saveSoon();
    return ok({ cleared });
  });

  // 重试一条失败任务
  app.post('/download/retry', async (request) => {
    const id = String((request.body && request.body.id) || '');
    const old = jobs.get(id);
    if (!old) throw notFound('任务不存在');
    if (!old.episodeId) throw badRequest('该任务没有可重试的剧集信息');
    const database = db();
    const row = episodeRow(database, old.episodeId);
    if (!row) throw notFound('剧集已不存在');
    const made = createJob({ database, row, episodeId: old.episodeId });
    if (made.error) throw badRequest(made.error);
    pump();
    return ok(publicJob(made.job));
  });

  // 单个下载：按 episodeId 从库里取真实地址
  app.post('/videos/:id/download', async (request) => {
    const vid = Number.parseInt(request.params.id, 10);
    const episodeId = Number.parseInt(request.body && request.body.episodeId, 10);
    if (!Number.isFinite(vid) || !Number.isFinite(episodeId)) throw badRequest('参数不正确');

    const database = db();
    const row = episodeRow(database, episodeId);
    if (!row) throw notFound('剧集不存在');

    /**
     * 播放页会把「同名不同源」的影片合并成多个候选线路，每条的视频 id 都不一样
     * （例如《炼气十万年》在库里有 7 条记录），所以这里不要求 id 完全相等，
     * 只要归一化标题一致就放行；真实地址仍然只从 episodes 表取。
     */
    if (Number(row.videoId) !== vid) {
      const req = database.prepare('SELECT title, title_key AS titleKey FROM videos WHERE id = ?').get(vid);
      const a = row.titleKey || normTitleKey(row.title);
      const b = req ? req.titleKey || normTitleKey(req.title) : '';
      if (!req || !a || !b || a !== b) throw notFound('剧集不存在');
    }

    fs.mkdirSync(dirs.downloads, { recursive: true });
    const made = createJob({ database, row, episodeId });
    if (made.error) throw badRequest(made.error);
    pump();
    return ok(publicJob(made.job));
  });

  // 一键下载整部：把该影片（同名其它源也纳入）某一线路的全部剧集排队
  app.post('/videos/:id/download-all', async (request) => {
    const vid = Number.parseInt(request.params.id, 10);
    if (!Number.isFinite(vid)) throw badRequest('参数不正确');
    const database = db();
    const v = database.prepare('SELECT id, title, title_key AS titleKey FROM videos WHERE id = ?').get(vid);
    if (!v) throw notFound('影片不存在');

    // 取该影片剧集最多的那条线路
    const line = database
      .prepare(
        `SELECT l.id, COUNT(*) AS n FROM play_lines l
         JOIN episodes e ON e.line_id = l.id
         WHERE l.video_id = ? GROUP BY l.id ORDER BY n DESC LIMIT 1`,
      )
      .get(vid);
    if (!line) throw badRequest('这部影片还没有可下载的剧集');

    const eps = database
      .prepare('SELECT id, name FROM episodes WHERE line_id = ? ORDER BY sort ASC, id ASC')
      .all(line.id);
    if (!eps.length) throw badRequest('这部影片还没有可下载的剧集');

    fs.mkdirSync(dirs.downloads, { recursive: true });
    let queued = 0;
    let skipped = 0;
    const failed = [];
    for (const ep of eps) {
      const row = episodeRow(database, ep.id);
      if (!row) continue;
      const made = createJob({ database, row, episodeId: ep.id, skipExisting: true });
      if (made.error) {
        failed.push(ep.name);
        continue;
      }
      if (made.exists) skipped += 1;
      else queued += 1;
    }
    pump();
    return ok({ total: eps.length, queued, skipped, failed: failed.slice(0, 20), failedCount: failed.length });
  });

  // 查询任务进度
  app.get('/download/status/:jobId', async (request) => {
    const job = jobs.get(String(request.params.jobId));
    if (!job) throw notFound('任务不存在');
    return ok(publicJob(job));
  });
}
