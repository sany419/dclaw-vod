import { ok } from '../lib/http.js';
import { queuePosterFix } from '../lib/posterfix.js';
import { posterSvg } from '../lib/posterSvg.js';

/**
 * 豆瓣元数据：海报兜底
 *
 *   GET  /api/poster?title=片名&year=年份   海报（源站图裂了/没有时用，服务端代理并长缓存）
 *   GET  /api/douban/info?title=&year=      单片元数据 { id, rating, cover, subtitle }
 *
 * 说明：豆瓣图片有 Referer 防盗链，浏览器直连会 403，所以图片也由 NAS 代理出去。
 * 只缓存「片名 → 豆瓣条目」的映射（内存，7 天），不落盘，避免把磁盘撑大。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const CACHE_TTL = 7 * 24 * 3600 * 1000;
const CACHE_MAX = 4000;
const metaCache = new Map(); // 'q:片名' -> { t, data }
const imgCache = new Map(); // 'i:片名' -> { t, buf, ct }

function cacheGet(map, key) {
  const c = map.get(key);
  if (!c) return null;
  if (Date.now() - c.t > (c.ttl || CACHE_TTL)) {
    map.delete(key);
    return null;
  }
  return c;
}
function cacheSet(map, key, val, ttl) {
  if (map.size >= CACHE_MAX) {
    // 简单淘汰：删最早的 200 条
    let n = 0;
    for (const k of map.keys()) {
      map.delete(k);
      if (++n >= 200) break;
    }
  }
  map.set(key, { t: Date.now(), ttl: ttl || CACHE_TTL, ...val });
}

async function doubanJson(url, timeout = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

async function doubanBuffer(url, timeout = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const origin = new URL(url).origin;
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: origin + '/', Accept: 'image/*,*/*' },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return { buf: Buffer.from(await r.arrayBuffer()), ct: r.headers.get('content-type') || 'image/jpeg' };
  } finally {
    clearTimeout(timer);
  }
}

/** 按片名搜豆瓣，取最匹配的一条（标题完全一致优先） */
async function lookup(title, year) {
  const key = 'q:' + title;
  const hit = cacheGet(metaCache, key);
  if (hit) return hit.data;

  const url =
    'https://m.douban.com/rexxar/api/v2/search/subjects?q=' + encodeURIComponent(title);
  let json;
  try {
    json = await doubanJson(url, 6000);
  } catch (e) {
    cacheSet(metaCache, key, { data: null }, 10 * 60 * 1000);
    return null;
  }
  const items = json?.subjects?.items || [];
  const cands = items
    .map((x) => x.target)
    .filter(Boolean)
    .map((t) => ({
      id: String(t.id || ''),
      title: String(t.title || ''),
      year: String(t.year || ''),
      rating: t.rating && t.rating.value ? Number(t.rating.value) : null,
      count: (t.rating && t.rating.count) || 0,
      cover: String(t.cover_url || ''),
      subtitle: String(t.card_subtitle || ''),
    }));
  if (!cands.length) {
    cacheSet(metaCache, key, { data: null });
    return null;
  }
  // 只认标题对得上的：豆瓣搜不到时会返回一堆不相关结果，
  // 拿第一条去配会给影片配上别人的评分，宁可不补也不能配错。
  const nt = normalizeTitle(title);
  const exact =
    cands.find((c) => c.title === title && String(c.year) === String(year || '')) ||
    cands.find((c) => c.title === title) ||
    cands.find((c) => normalizeTitle(c.title) === nt);
  if (!exact) {
    cacheSet(metaCache, key, { data: null });
    return null;
  }
  cacheSet(metaCache, key, { data: exact });
  return exact;
}

/** 简化片名：去掉「第二季」「国语版」「(2024)」等后缀，提高豆瓣命中率 */
function normalizeTitle(t) {
  let s = String(t || '').trim();
  s = s.replace(/[（(][^）)]*[）)]/g, ' ');
  s = s.replace(/(第[一二三四五六七八九十\d]+季|国语版|粤语版|普通话版|高清版|未删减版|完整版|TV版|剧场版)/g, ' ');
  s = s.replace(/[\s·:：\-—_]+/g, ' ').trim();
  return s || String(t || '').trim();
}

/** 豆瓣也搜不到时（短剧、新片、成人源基本都搜不到）返回一张带片名的文字海报，
 *  保证卡片版面不出现「灰块」——比 404 让前端 hide 掉图片观感好得多。
 *  具体画法统一放到 lib/posterSvg.js，/api/img 的最后一级兜底复用同一套。 */
function placeholderSvg(title, year) {
  return posterSvg(title, year);
}

export default async function doubanRoutes(app) {
  // ── 海报：源站图挂掉时按片名去豆瓣找一张 ────────────
  app.get('/poster', async (request, reply) => {
    const title = String(request.query.title || '').trim();
    const year = String(request.query.year || '').trim();
    const directUrl = String(request.query.url || '').trim();

    // 模式二：直接代理某张图（源站图 403 但其实是防盗链的场合）
    if (directUrl && /^https?:\/\//i.test(directUrl)) {
      try {
        const { buf, ct } = await doubanBuffer(directUrl);
        return reply
          .header('content-type', ct)
          .header('cache-control', 'public, max-age=2592000')
          .send(buf);
      } catch (e) {
        return reply
          .header('content-type', 'image/svg+xml; charset=utf-8')
          .header('cache-control', 'public, max-age=21600')
          .send(placeholderSvg(title, year));
      }
    }

    if (!title) return reply.code(400).send();
    // 走到这里说明这张片没拿到能用的海报；排队去其它采集源补一张真地址写回库，
    // 下次列表就直接出真图，不用每次都靠豆瓣/占位图兜底。
    queuePosterFix(title);
    const key = 'i:' + title;
    const hit = cacheGet(imgCache, key);
    if (hit && hit.buf) {
      return reply
        .header('content-type', hit.ct)
        .header('cache-control', 'public, max-age=2592000')
        .send(hit.buf);
    }

    let meta = null;
    try {
      meta = await lookup(title, year);
    } catch (e) {}
    if (!meta && normalizeTitle(title) !== title) {
      try {
        meta = await lookup(normalizeTitle(title), year);
      } catch (e) {}
    }
    if (!meta || !meta.cover) {
      return reply
        .header('content-type', 'image/svg+xml; charset=utf-8')
        .header('cache-control', 'public, max-age=21600')
        .send(placeholderSvg(title, year));
    }

    try {
      const { buf, ct } = await doubanBuffer(meta.cover);
      cacheSet(imgCache, key, { buf, ct });
      return reply
        .header('content-type', ct)
        .header('cache-control', 'public, max-age=2592000')
        .send(buf);
    } catch (e) {
      return reply
        .header('content-type', 'image/svg+xml; charset=utf-8')
        .header('cache-control', 'public, max-age=21600')
        .send(placeholderSvg(title, year));
    }
  });

  // ── 单片元数据 ──────────────────────────────────────
  app.get('/douban/info', async (request) => {
    const title = String(request.query.title || '').trim();
    const year = String(request.query.year || '').trim();
    if (!title) return ok(null);
    const meta = await lookup(title, year);
    return ok(meta ? { ...meta, cover: meta.cover ? `/api/poster?title=${encodeURIComponent(title)}&year=${encodeURIComponent(year)}` : '' } : null);
  });
}
