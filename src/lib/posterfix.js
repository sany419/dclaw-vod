/**
 * 海报自愈：把「没采集到图 / 图床已挂」的影片补上一张真正能打开的图。
 *
 * 背景：源站给的 vod_pic 分散在十几个第三方图床，pic.youkupic.com 这类
 * 域名在国内直接不可达；/api/img 只能降级到豆瓣，冷门片/短剧搜不到就变
 * 「暂无海报」。数据库里 poster 字段并不空，所以看起来像「没采集到图片」。
 *
 * 修复优先级（只改 poster / backdrop，不动影片线路、分类和归并关系）：
 *   ① 同一部片在别的采集源上的海报（同一 title_key 组，零外部请求）
 *   ② 拿片名去其它启用采集源搜 ?ac=videolist&wd=片名，取同名条目的 vod_pic
 *   ③ 都拿不到就保持原样，交给 /api/img 的豆瓣兜底
 * 所有候选都会先实际下载校验，确认是 >1KB 的图片才写库。
 *
 * 另外提供两条自动入口，保证「以后采集到新源也不会再缺图」：
 *   - pickGroupPoster()：upsertCollected 入库时给新片复用同组好图
 *   - queuePosterFix()：/api/img 降级时按片名排队自愈
 */
import { getDb } from '../db/index.js';
import { categorySubtreeIds } from './catstate.js';
import { clearCache } from './cache.js';

/**
 * 实测完全不可达的图床；新增坏图床时加到这里即可。
 *
 * 这些域名在 NAS 出口网络被 TLS/SNI 层阻断（同 IP 换 SNI 就能握手成功，
 * 说明是按域名阻断而非 IP）。其中 jkuntupiaxxzz 连 DNS 都已解析失败，
 * 域名实际已废弃。命中后不再反复下载校验/去别源搜图（番号片基本搜不到），
 * 直接交给 /api/img 出文字海报。
 *
 * 用「主域名 + 所有子域名」匹配：poster 里实测是 www.jkuntubrwjbe.com，
 * 但同一图床可能换 img./pic. 等子域，写主域即可全覆盖。
 */
const BAD_HOSTS = [
  'pic.youkupic.com',
  'jkuntupiaxxzz.com',
  'jkuntubrwjbe.com',
  'heiliaozyimg.com',
  'ffeiimg.com',
];

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const FETCH_MS = 8000;
const MAX_SOURCES = 6;
const MAX_CANDIDATES = 6;
/** 修不动的组先冷却 30 分钟，避免后台按钮反复重试同一批 */
const COOLDOWN_MS = 30 * 60 * 1000;
const cooldown = new Map();

/** 空、非 http、以及已知挂掉的图床都算坏图 */
export function isBadPoster(u) {
  const s = String(u || '').trim();
  if (!s) return true;
  if (s.startsWith('/') || s.startsWith('data:')) return false; // 本站相对地址是可用的
  if (!/^https?:\/\//i.test(s)) return true;
  try {
    const h = new URL(s).hostname.toLowerCase().replace(/^\./, '');
    // 精确命中，或是某个坏主域名的子域（www.jkuntubrwjbe.com → jkuntubrwjbe.com）
    return BAD_HOSTS.some((bad) => h === bad || h.endsWith('.' + bad));
  } catch {
    return true;
  }
}

/** 坏图判定：已知坏图床 / 空值，外加本次实际探测确认抓不到的 URL */
function isBadUrl(poster, extraBad) {
  return isBadPoster(poster) || extraBad.has(String(poster || ''));
}

async function fetchWithTimeout(url, ms, headers) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'user-agent': UA, ...(headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

/** 实际下载校验：部分图床要带 Referer，失败再裸奔一次 */
export async function verifyPoster(url, ms = FETCH_MS) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  let referer = '';
  try {
    referer = new URL(url).origin + '/';
  } catch {
    return false;
  }
  for (const extra of [{ referer, accept: 'image/*,*/*;q=0.8' }, { accept: 'image/*,*/*;q=0.8' }]) {
    try {
      const r = await fetchWithTimeout(url, ms, extra);
      if (!r.ok) continue;
      const ct = String(r.headers.get('content-type') || '').toLowerCase();
      if (!ct.startsWith('image/')) continue;
      const buf = await r.arrayBuffer();
      if (buf.byteLength > 1024) return true;
    } catch {
      /* 换下一种方式 */
    }
  }
  return false;
}

/** 同步版本：入库时给新片直接复用同组已有好图，不产生网络请求 */
export function pickGroupPoster(database, titleKey, title) {
  const key = String(titleKey || '').trim();
  const where = key ? 'title_key = ?' : 'title = ?';
  try {
    const rows = database
      .prepare(`SELECT poster FROM videos WHERE ${where} AND poster IS NOT NULL AND poster <> '' ORDER BY id DESC LIMIT 20`)
      .all(key || title);
    for (const r of rows) {
      if (!isBadPoster(r.poster)) return String(r.poster);
    }
  } catch {
    /* 表结构异常时不影响采集主流程 */
  }
  return '';
}

/** 拿片名去其它启用采集源搜同名的海报（严格同名，避免配错图） */
async function searchPosterUrls(database, title) {
  let sources = [];
  try {
    sources = database
      .prepare(
        `SELECT id, name, api_url FROM sources
          WHERE enabled = 1 AND type = 'apple_cms' AND api_url LIKE 'http%'
            AND name NOT LIKE 'AV-%' AND name NOT LIKE '%🔞%'
          ORDER BY id LIMIT 8`,
      )
      .all();
  } catch {
    return [];
  }

  // 并发问几个源站，避免串行 6×7s 把批量修复拖到几十分钟
  const batches = await Promise.all(
    sources.slice(0, MAX_SOURCES).map(async (s) => {
      const hits = [];
      try {
        const u = new URL(s.api_url);
        u.searchParams.set('ac', 'videolist');
        u.searchParams.set('wd', title);
        const r = await fetchWithTimeout(u.toString(), 7000, { accept: 'application/json,*/*' });
        if (r.ok) {
          const j = await r.json();
          const list = Array.isArray(j?.list) ? j.list : [];
          for (const it of list) {
            if (String(it?.vod_name || '').trim() !== title) continue;
            const p = String(it?.vod_pic || '').trim();
            if (p && !isBadPoster(p)) hits.push(p);
          }
        }
      } catch {
        /* 单个源挂了跳过 */
      }
      return hits;
    }),
  );
  return [...new Set(batches.flat())].slice(0, 4);
}

/** 修一组（同 title_key 的所有坏图行一起换成同一张好图） */
async function fixGroup(database, row, stats, extraBad = new Set()) {
  const key = String(row.title_key || '').trim();
  const where = key ? 'title_key = ?' : 'title = ?';
  const group = database
    .prepare(`SELECT id, poster FROM videos WHERE ${where}`)
    .all(key || row.title);
  const badIds = group.filter((g) => isBadUrl(g.poster, extraBad)).map((g) => g.id);
  if (!badIds.length) return { fixed: 0, from: '' };

  const fromGroup = [
    ...new Set(group.map((g) => String(g.poster || '')).filter((p) => p && !isBadUrl(p, extraBad))),
  ].slice(0, 3);

  let url = '';
  let from = '';
  if (fromGroup.length) {
    const checks = await Promise.all(fromGroup.map((u) => verifyPoster(u)));
    const i = checks.findIndex(Boolean);
    if (i >= 0) {
      url = fromGroup[i];
      from = 'group';
    }
  }
  if (!url) {
    const searched = [...new Set(await searchPosterUrls(database, row.title))].slice(0, MAX_CANDIDATES);
    if (searched.length) {
      const checks = await Promise.all(searched.map((u) => verifyPoster(u)));
      const i = checks.findIndex(Boolean);
      if (i >= 0) {
        url = searched[i];
        from = 'source';
      }
    }
  }
  if (!url) return { fixed: 0, from: '' };

  const upd = database.prepare(
    `UPDATE videos SET poster = ?,
       backdrop = CASE WHEN backdrop IS NULL OR TRIM(backdrop) = '' THEN ? ELSE backdrop END
     WHERE id = ?`,
  );
  for (const id of badIds) upd.run(url, url, id);
  if (stats) {
    if (from === 'group') stats.fromGroup += badIds.length;
    else stats.fromSource += badIds.length;
    if (stats.samples.length < 6) stats.samples.push({ title: row.title, from, rows: badIds.length });
  }
  return { fixed: badIds.length, from, url };
}

/** 解析 root：'all' / 主分类名称 / 分类 id；返回子树分类 id 数组，null 表示全库 */
function resolveRootIds(database, root) {
  if (!root || root === 'all') return null;
  let id = Number.parseInt(root, 10);
  if (!Number.isFinite(id)) {
    const row = database
      .prepare('SELECT id FROM categories WHERE name = ? OR slug = ? LIMIT 1')
      .get(String(root), String(root));
    id = row ? Number(row.id) : NaN;
  }
  if (!Number.isFinite(id)) return null;
  const ids = categorySubtreeIds(database, id);
  return ids.length ? ids : [id];
}

/**
 * 批量修复。每批默认 40 组，后台按钮循环调用直到 remaining = 0。
 * opts.probe = true 时，额外把「看起来正常、但本站没缓存且实际下载失败」的图也找出来修。
 */
export async function fixPosters(database, opts = {}) {
  const t0 = Date.now();
  if (opts.ignoreCooldown) cooldown.clear();
  const limit = Math.min(120, Math.max(1, Number(opts.limit) || 40));
  const rootIds = resolveRootIds(database, opts.root);
  const inSql = rootIds ? ` AND v.category_id IN (${rootIds.map(() => '?').join(',')})` : '';

  const rows = database
    .prepare(
      `SELECT v.id, v.title, v.title_key, v.poster
       FROM videos v
       WHERE v.rep = 1 AND v.status = 'published'${inSql}
       ORDER BY v.updated_at DESC`,
    )
    .all(...(rootIds || []));

  const extraBad = new Set(opts.extraBadUrls || []);
  const now = Date.now();
  const keyOf = (r) => String(r.title_key || r.title);
  const bad = rows.filter(
    (r) =>
      isBadUrl(r.poster, extraBad) &&
      (cooldown.get(keyOf(r)) || 0) <= now,
  );
  const targets = bad.slice(0, limit);

  // probe：只验证「本站尚未缓存」的图，避免把 8000+ 张已缓存图重新下一遍
  let probed = 0;
  if (opts.probe && targets.length < limit) {
    const isHealthy = typeof opts.isHealthy === 'function' ? opts.isHealthy : () => false;
    const suspect = rows
      .filter((r) => !isBadUrl(r.poster, extraBad) && !isHealthy(r.poster) &&
        (cooldown.get(keyOf(r)) || 0) <= now)
      .slice(0, 120);
    probed = suspect.length;
    const chunkSize = 10;
    for (let i = 0; i < suspect.length && targets.length < limit; i += chunkSize) {
      const chunk = suspect.slice(i, i + chunkSize);
      const checks = await Promise.all(chunk.map((r) => verifyPoster(r.poster, 6000)));
      for (let j = 0; j < chunk.length && targets.length < limit; j += 1) {
        if (!checks[j]) {
          extraBad.add(String(chunk[j].poster || ''));
          targets.push(chunk[j]);
        }
      }
    }
  }

  const stats = {
    scanned: rows.length,
    knownBad: bad.length,
    probed,
    selected: targets.length,
    fixedGroups: 0,
    fixed: 0,
    fromGroup: 0,
    fromSource: 0,
    failed: 0,
    samples: [],
    remaining: 0,
    ms: 0,
    root: opts.root || 'all',
  };

  // 并发 3 组，避免一次性打爆源站接口 / 图床
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= targets.length) return;
      const row = targets[i];
      try {
        const r = await fixGroup(database, row, stats, extraBad);
        if (r.fixed > 0) {
          stats.fixed += r.fixed;
          stats.fixedGroups += 1;
        } else {
          stats.failed += 1;
          cooldown.set(keyOf(row), Date.now() + COOLDOWN_MS);
        }
      } catch {
        stats.failed += 1;
        cooldown.set(keyOf(row), Date.now() + COOLDOWN_MS);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  stats.remaining = Math.max(0, bad.length - targets.length) + stats.failed;
  stats.ms = Date.now() - t0;
  return stats;
}

// ── 自动补采队列：浏览到缺图的片就回其它采集源补一张真海报地址 ──────────
// 覆盖四种「没获取到海报」：① 入库时源站没给图；② 列表里 poster 为空；
// ③ 已知坏图床；④ /api/img 实测下载失败（此时把失败的 URL 一并带进来，
// 让 fixGroup 把它当坏图，否则 isBadPoster 只认域名会判成「图是好的」而不补）。
// 这是「浏览即补」，不设定时采集任务；补不到的片冷却 30 分钟，避免 3 秒一轮死循环。
const pending = new Map(); // 片名 -> Set<实测打不开的图片 URL>
let timer = null;
let flushing = false;
const FLUSH_MS = 3000;
const BATCH = 12;

/** 累计统计，供后台「海报修复」面板展示自动补采有没有在干活 */
const autoStats = {
  queued: 0, processed: 0, fixedGroups: 0, fixedRows: 0,
  failed: 0, lastAt: 0, lastMs: 0, recent: [],
};

export function posterAutoStats() {
  return { ...autoStats, pending: pending.size, recent: autoStats.recent.slice(0, 6) };
}

export function queuePosterFix(title, badUrl) {
  const t = String(title || '').trim();
  if (!t) return;
  if ((cooldown.get(t) || 0) > Date.now()) return; // 刚补过且没补到，先别反复排
  if (!pending.has(t) && pending.size > 300) return;
  let urls = pending.get(t);
  if (!urls) {
    urls = new Set();
    pending.set(t, urls);
    autoStats.queued += 1;
  }
  const b = String(badUrl || '').trim();
  if (b && /^https?:\/\//i.test(b)) urls.add(b);
  if (!timer) timer = setTimeout(flushQueue, FLUSH_MS);
}

async function flushQueue() {
  timer = null;
  if (flushing) return;
  flushing = true;
  const t0 = Date.now();
  try {
    const batch = [...pending.entries()].slice(0, BATCH);
    batch.forEach(([t]) => pending.delete(t));
    const database = getDb();
    let cursor = 0;
    let changed = 0;
    const worker = async () => {
      for (;;) {
        const i = cursor++;
        if (i >= batch.length) return;
        const [title, badUrls] = batch[i];
        try {
          // 归并后的代表行优先；没有 rep 标记时退回任意同名行，别漏掉整组
          const row = database
            .prepare(`SELECT id, title, title_key, poster FROM videos
                      WHERE title = ? ORDER BY rep DESC, id DESC LIMIT 1`)
            .get(title);
          if (!row) {
            cooldown.set(title, Date.now() + COOLDOWN_MS);
            autoStats.failed += 1;
            continue;
          }
          const extraBad = new Set(badUrls);
          const group = database
            .prepare('SELECT poster FROM videos WHERE title_key = ? OR (title_key IS NULL AND title = ?)')
            .all(String(row.title_key || ''), row.title);
          if (!group.some((g) => isBadUrl(g.poster, extraBad))) continue; // 已被别的请求修好了
          const r = await fixGroup(database, row, null, extraBad);
          autoStats.processed += 1;
          if (r.fixed > 0) {
            changed += r.fixed;
            autoStats.fixedGroups += 1;
            autoStats.fixedRows += r.fixed;
            autoStats.recent.push({ title: row.title, from: r.from, rows: r.fixed, at: Date.now() });
            if (autoStats.recent.length > 8) autoStats.recent.shift();
          } else {
            // 源站也搜不到同名封面：冷却，别每隔几秒重试同一批拖垮源站
            autoStats.failed += 1;
            cooldown.set(title, Date.now() + COOLDOWN_MS);
            cooldown.set(String(row.title_key || title), Date.now() + COOLDOWN_MS);
          }
        } catch {
          autoStats.failed += 1;
          cooldown.set(title, Date.now() + COOLDOWN_MS);
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (changed > 0) clearCache(); // 列表里缓存的是旧海报地址
    autoStats.lastAt = Date.now();
    autoStats.lastMs = Date.now() - t0;
  } catch {
    /* 自愈失败不影响正常请求 */
  } finally {
    flushing = false;
    if (pending.size && !timer) timer = setTimeout(flushQueue, FLUSH_MS);
  }
}
