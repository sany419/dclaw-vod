/**
 * 海报图片代理 + 本地磁盘缓存 + 多级降级。
 *
 * 背景（实测数据）：采集来的海报分散在 20 多个第三方图床，首页 100 张里 64 张直连失败——
 * pic.youkupic.com 解析到 Cloudflare IP，国内直接被 RST，属于「域名本身不可达」，
 * 加 Referer、换 UA 都救不回来。全库 4038 个有海报的标题里，youkupic 一家占 872 部。
 *
 * 所以这里的策略是「先自建缓存，再逐级降级」：
 *   ① 直连抓取 → 成功即落盘，此后永久本地返回（immutable 长缓存）
 *   ② 失败 → 找同一部片在别的采集源上的海报（23.5% 的标题有多个不同图床）
 *   ③ 再失败 → 交给 /api/poster 走豆瓣搜图
 *   ④ 都没有 → 返回带片名的 SVG 占位图，保证版面不出现白块
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dirs } from '../config.js';
import { getDb } from '../db/index.js';
import { safeUrl } from '../lib/safeUrl.js';
import { isBadPoster, queuePosterFix } from '../lib/posterfix.js';
import { posterSvg } from '../lib/posterSvg.js';

const CACHE_DIR = path.join(dirs.posters, 'imgcache');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MAX_BYTES = 12 * 1024 * 1024;
const FETCH_TIMEOUT = 12000;
const EXTS = ['.jpg', '.jpeg', '.webp', '.png', '.gif', '.avif'];

/** 同一个 URL 正在抓取时，后来者复用同一个 Promise，避免首页并发打穿图床 */
const inflight = new Map();

/** 已确认抓不到的 URL，30 分钟内不再重试（图床挂掉是常态，别每次都耗 12 秒超时） */
const dead = new Map();
/** 记录「实际下载失败」的原 URL，供后台批量修复直接定位（dead 里只有哈希） */
const deadUrls = new Set();
const DEAD_TTL = 30 * 60 * 1000;

/*
 * 海报缓存容量上限（默认 2GB，POSTER_CACHE_MAX_MB 可调，0 = 不限）：
 * 此前缓存只增不减，图床海报越囤越多，迟早把 NAS 磁盘塞满。
 * 超限时按 mtime 从旧到新删到上限的 90%，给新海报留出空间。
 * 清理在后台异步跑（启动后 + 每新增约 200 张触发一次），不阻塞图片请求。
 */
const CACHE_MAX_BYTES = Number(process.env.POSTER_CACHE_MAX_MB ?? 2048) * 1024 * 1024;
let writesSincePrune = 0;
let pruning = false;
async function prunePosterCache(log) {
  if (!CACHE_MAX_BYTES || pruning) return;
  pruning = true;
  try {
    const names = await fs.promises.readdir(CACHE_DIR);
    const files = [];
    let total = 0;
    for (const name of names) {
      if (name.endsWith('.tmp')) continue;
      try {
        const st = await fs.promises.stat(path.join(CACHE_DIR, name));
        if (st.isFile()) { files.push({ name, size: st.size, mtime: st.mtimeMs }); total += st.size; }
      } catch { /* ignore */ }
    }
    if (total <= CACHE_MAX_BYTES) return;
    files.sort((a, b) => a.mtime - b.mtime);
    const target = CACHE_MAX_BYTES * 0.9;
    let removed = 0;
    for (const f of files) {
      if (total <= target) break;
      try {
        await fs.promises.unlink(path.join(CACHE_DIR, f.name));
        total -= f.size;
        removed++;
      } catch { /* ignore */ }
    }
    log?.info?.(`海报缓存超限清理：删除 ${removed} 张最旧海报，剩余约 ${Math.round(total / 1048576)}MB`);
  } catch {
    /* 清理失败不影响正常伺服 */
  } finally {
    pruning = false;
  }
}
// 启动后先查一次（老缓存可能已经超限）
setTimeout(() => prunePosterCache(console), 60 * 1000).unref();

const PLACEHOLDER = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420" viewBox="0 0 300 420">
     <rect width="300" height="420" fill="#22232b"/>
     <g fill="#4a4b57">
       <rect x="118" y="150" width="64" height="48" rx="4"/>
       <circle cx="136" cy="166" r="7"/>
       <path d="M120 196l16-16 12 12 10-10 22 22z"/>
     </g>
     <text x="150" y="240" fill="#6b6c78" font-family="sans-serif" font-size="15" text-anchor="middle">暂无海报</text>
   </svg>`,
);

function hashOf(url) {
  return crypto.createHash('sha1').update(url).digest('hex');
}

function cachedFile(h) {
  for (const ext of EXTS) {
    const p = path.join(CACHE_DIR, h + ext);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** 这张图是否已在本地缓存（已缓存 = 实测可用，批量修复可直接跳过） */
export function isPosterCached(urlStr) {
  const u = safeUrl(urlStr);
  return u ? !!cachedFile(hashOf(u.toString())) : false;
}

/** 近 30 分钟内实测下载失败的外链 */
export function failedPosterUrls() {
  return [...deadUrls];
}

function mimeOf(file) {
  switch (path.extname(file).toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.avif':
      return 'image/avif';
    default:
      return 'image/jpeg';
  }
}

function extOfType(ct) {
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('png')) return '.png';
  if (ct.includes('gif')) return '.gif';
  if (ct.includes('avif')) return '.avif';
  return '.jpg';
}

/**
 * 同一部片在别的采集源上的海报。
 * 全库 4038 个标题里 23.5% 有多个不同海报，youkupic 这类不可达的能靠这个换掉。
 */
function altPosters(title, currentUrl) {
  if (!title) return [];
  try {
    return getDb()
      .prepare(
        `SELECT DISTINCT poster FROM videos
          WHERE title_key = (SELECT title_key FROM videos WHERE title = ? LIMIT 1)
            AND poster LIKE 'http%' AND poster <> ?
          LIMIT 12`,
      )
      .all(title, currentUrl)
      .map((r) => String(r.poster || ''))
      // 已知挂掉的图床不能再当备选，否则换过去还是裂图
      .filter((p) => p && !isBadPoster(p));
  } catch {
    return [];
  }
}

async function download(u) {
  const attempts = [{ referer: u.origin + '/' }, {}]; // 先带 Referer，被拦再裸奔一次
  let lastErr = null;
  for (const extra of attempts) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT);
    try {
      const res = await fetch(u.toString(), {
        signal: ctrl.signal,
        redirect: 'follow',
        headers: {
          'user-agent': UA,
          accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
          ...extra,
        },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const ct = String(res.headers.get('content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!ct.startsWith('image/')) throw new Error('不是图片：' + ct);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error('空文件');
      if (buf.length > MAX_BYTES) throw new Error('文件过大 ' + buf.length);
      return { buf, ext: extOfType(ct) };
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('下载失败');
}

/** 确保某张图已在本地，返回文件路径；失败返回 null */
async function ensure(urlStr) {
  const u = safeUrl(urlStr);
  if (!u) return null;
  const h = hashOf(u.toString());
  if ((dead.get(h) || 0) > Date.now()) return null;

  const hit = cachedFile(h);
  if (hit) return hit;

  let task = inflight.get(h);
  if (!task) {
    task = download(u)
      .then(({ buf, ext }) => {
        const final = path.join(CACHE_DIR, h + ext);
        const tmp = final + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, final);
        if (++writesSincePrune >= 200) {
          writesSincePrune = 0;
          prunePosterCache(console).catch(() => {});
        }
        deadUrls.delete(urlStr);
        return final;
      })
      .catch((e) => {
        dead.set(h, Date.now() + DEAD_TTL);
        deadUrls.add(urlStr);
        throw e;
      })
      .finally(() => inflight.delete(h));
    inflight.set(h, task);
  }
  try {
    return await task;
  } catch {
    return null;
  }
}

function sendFile(reply, file) {
  reply.header('cache-control', 'public, max-age=31536000, immutable');
  return reply.type(mimeOf(file)).send(fs.createReadStream(file));
}

export default async function imgRoutes(app) {
  app.get('/img', async (request, reply) => {
    const raw = String(request.query.u || '');
    const u = safeUrl(raw);
    const title = String(request.query.t || '').trim();
    if (!u) {
      // 没给图或地址非法：有片名就走豆瓣补图，别让客户端收到 400 变成白块
      if (title) {
        const year = String(request.query.y || '').trim();
        const to = '/api/poster?title=' + encodeURIComponent(title) +
          (year ? '&year=' + encodeURIComponent(year) : '');
        return reply.code(302).header('location', to).send();
      }
      reply.header('cache-control', 'public, max-age=1800');
      return reply.type('image/svg+xml; charset=utf-8').send(PLACEHOLDER);
    }

    // ① 原图
    const local = await ensure(u.toString());
    if (local) return sendFile(reply, local);

    // ② 同片其他采集源的海报
    for (const alt of altPosters(title, u.toString())) {
      const f = await ensure(alt);
      if (f) {
        request.log.info({ from: u.host, to: new URL(alt).host }, 'poster switched to alt source');
        return sendFile(reply, f);
      }
    }

    // ③ 豆瓣；同时排队自愈：下次刷新前把这张图换成其它采集源上能打开的真图
    if (title) {
      queuePosterFix(title, u.toString()); // 原图实测打不开，带上它才能触发换图
      const year = String(request.query.y || '').trim();
      const to = '/api/poster?title=' + encodeURIComponent(title) + (year ? '&year=' + encodeURIComponent(year) : '');
      reply.header('cache-control', 'public, max-age=86400');
      return reply.code(302).header('location', to).send();
    }

    // ④ 占位：有片名就生成「文字海报」（渐变 + 片名 + 年份），只有连片名都没有才用灰块。
    //    之前这里统一发灰块，首页 96 张图里 37 张是灰的，观感像整站挂了图床。
    request.log.warn({ url: u.toString(), title }, 'poster unavailable, served text poster');
    if (title) {
      const year = String(request.query.y || '').trim();
      reply.header('cache-control', 'public, max-age=21600');
      return reply.type('image/svg+xml; charset=utf-8').send(posterSvg(title, year));
    }
    reply.header('cache-control', 'public, max-age=1800');
    return reply.type('image/svg+xml; charset=utf-8').send(PLACEHOLDER);
  });

  /** 缓存预热：把最近更新的海报提前抓到本地，用户第一次打开就不用等图床 */
  app.get('/img/warm', async (request) => {
    const limit = Math.min(400, Math.max(10, Number(request.query.limit) || 150));
    let rows = [];
    try {
      rows = getDb()
        .prepare(
          `SELECT DISTINCT poster FROM videos
            WHERE status = 'published' AND poster LIKE 'http%'
            ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(limit);
    } catch {
      /* ignore */
    }
    const queue = rows.map((r) => String(r.poster || '')).filter(Boolean);
    const total = queue.length;
    let cached = 0;
    const worker = async () => {
      for (;;) {
        const url = queue.shift();
        if (!url) return;
        const f = await ensure(url);
        if (f) cached += 1;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    request.log.info({ total, cached }, 'poster warm done');
    return { ok: true, data: { total, cached, failed: total - cached } };
  });

  /** 缓存规模，供后台/排查用 */
  app.get('/img/stats', async () => {
    let files = 0;
    let bytes = 0;
    try {
      for (const name of fs.readdirSync(CACHE_DIR)) {
        try {
          const st = fs.statSync(path.join(CACHE_DIR, name));
          if (st.isFile() && !name.endsWith('.tmp')) {
            files += 1;
            bytes += st.size;
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    return { ok: true, data: { files, bytes, maxBytes: CACHE_MAX_BYTES, dir: CACHE_DIR, dead: dead.size } };
  });
}
