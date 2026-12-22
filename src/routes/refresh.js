/**
 * 单片回源刷新：观众打开播放页时，向采集源重新拉取该片的集数，
 * 让正在追的剧能拿到最新几集，而不必等整站定时采集。
 *
 * 设计要点：
 * - 只更新「集数 + 更新状态」，不动分类、海报、标题，避免覆盖人工修改过的内容
 * - 同一影片 60 秒内只回源一次（可 force 强制），避免频繁点开把源站打爆
 * - 某个源连续失败会短期熔断，源站挂掉时不会让播放页变慢
 * - 源站返回空集数时不落库，防止误删本地已有集数
 */
import { getDb, transaction } from '../db/index.js';
import { ok, notFound, badRequest } from '../lib/http.js';
import { upsertCollected, categoryCollectOff } from './admin.js';
import { fastEnough, SLOW_MS } from '../lib/speedtest.js';
import { normTitleKey } from '../lib/titlekey.js';
import { TIMING } from '../lib/timing.js';

// 与浏览取数共用一张超时表（以前这里写 8s、livefeed 写 6s，App 又是 8s，各说各话）
const REQ_TIMEOUT_MS = TIMING.REQ_TIMEOUT_MS;
const THROTTLE_MS = 60 * 1000; // 同一影片的刷新间隔
const MAX_TARGETS = 4; // 同名多源时最多回源几个
const FAIL_LIMIT = 5; // 连续失败几次后熔断
const FAIL_COOLDOWN_MS = 3 * 60 * 1000; // 熔断时长

/**
 * 多源发现：本地只有一两个源时，拿片名去其余启用源搜一遍。
 * 之前只刷「库里已有记录的那几个源」，所以点开播放页永远只有当初采到的那一两个源，
 * 而实测《谋杀厨房》在 13 个源里都有 —— 这些源从没被问过。
 */
const DISCOVER_CONCURRENCY = 6; // 同时搜几个源
const DISCOVER_BUDGET_MS = 10000; // 整轮搜索的时间预算，超时的源本轮放弃
const DISCOVER_GAP_MS = 10 * 60 * 1000; // 同一影片多久内不重复全网搜
const DISCOVER_SKIP_ABOVE = 8; // 已经有这么多源的片不必再找

const SEARCH_THROTTLE_MS = TIMING.SEARCH_THROTTLE_MS; // 同一关键词的补采集间隔
const MAX_PER_SOURCE = TIMING.MAX_PER_SOURCE; // 单个源一次最多入库几部，避免搜个热门词塞进几百部
const SEARCH_CONCURRENCY = TIMING.SEARCH_CONCURRENCY; // 并行扇出，总耗时≈最慢的那个源
const MAX_SEARCH_SOURCES = TIMING.MAX_SEARCH_SOURCES; // 一次补采集最多动用几个源：
// 源站大多有速率限制，几十个源一口气全打过去，响应会从 300ms 涨到 8s 并大面积超时，
// 反而采不到东西。取测速最快的若干个，又快又不容易被限流。

/**
 * 只有「网络层」故障才计入熔断。
 * 源站明文回「暂不支持搜索」、返回 403、或者根本是个 .py 文件——这些是源本身的性质，
 * 重试一万次也一样，不该把熔断计数器打满，否则会把整批源一起拖进熔断，
 * 表现就是「搜索补采集突然全都失效了」。
 */
function isNetworkError(msg) {
  const m = String(msg || '');
  return (
    /timeout|aborted|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network|ETIMEDOUT/i.test(m) ||
    /HTTP 5\d\d/.test(m)
  );
}

/** videoId -> { t, payload } */
const throttle = new Map();
/** 关键词 -> { t, payload } */
const searchThrottle = new Map();
/** sourceId -> { n, until } */
const failures = new Map();

function db() {
  return getDb();
}

function str(v) {
  return v == null ? '' : String(v).trim();
}

/* ── 与 admin.js 采集侧一致的播放串解析 ────────────────── */
function splitList(value, sep) {
  return String(value || '')
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 能直接播放的地址（HLS / MP4）；云播解析页一律不要 */
const DIRECT_URL_RE = /\.(m3u8|mp4)(?=$|[?#&])/i;

function parsePlay(playFrom, playUrl) {
  const froms = splitList(playFrom, '$$$');
  const groups = splitList(playUrl, '$$$');
  const lines = [];
  groups.forEach((group, i) => {
    const episodes = [];
    for (const item of group.split('#')) {
      if (!item) continue;
      const idx = item.indexOf('$');
      if (idx < 0) {
        if (item.startsWith('http')) episodes.push({ name: `第${episodes.length + 1}集`, url: item });
        continue;
      }
      const name = item.slice(0, idx).trim() || `第${episodes.length + 1}集`;
      const url = item.slice(idx + 1).trim();
      if (url) episodes.push({ name, url });
    }
    if (!episodes.length) return;
    // 整条线路没有一条直链 = 云播解析线路，不再入库
    if (!episodes.some((e) => DIRECT_URL_RE.test(e.url))) return;
    const flag = (froms[i] || 'line').trim();
    lines.push({ flag, name: flag, episodes });
  });
  return lines;
}

function countEpisodes(database, videoId) {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS n FROM episodes e JOIN play_lines l ON l.id = e.line_id
       WHERE l.video_id = ?`,
    )
    .get(videoId);
  return row ? row.n : 0;
}

function lastEpisodeUrl(database, videoId) {
  const row = database
    .prepare(
      `SELECT e.url FROM episodes e JOIN play_lines l ON l.id = e.line_id
       WHERE l.video_id = ? ORDER BY e.sort DESC, e.id DESC LIMIT 1`,
    )
    .get(videoId);
  return row ? row.url : '';
}

function replaceLines(database, videoId, lines) {
  database.prepare('DELETE FROM play_lines WHERE video_id = ?').run(videoId);
  let sort = 0;
  for (const line of lines || []) {
    const res = database
      .prepare('INSERT INTO play_lines (video_id, flag, name, sort) VALUES (?, ?, ?, ?)')
      .run(videoId, str(line.flag) || 'm3u8', str(line.name) || `线路${sort + 1}`, sort);
    const lineId = Number(res.lastInsertRowid);
    let esort = 0;
    for (const ep of line.episodes || []) {
      const url = str(ep.url);
      if (!url) continue;
      database
        .prepare('INSERT INTO episodes (line_id, name, url, sort) VALUES (?, ?, ?, ?)')
        .run(lineId, str(ep.name) || `第${esort + 1}集`, url, esort);
      esort += 1;
    }
    sort += 1;
  }
}

/* ── 回源拉取 ──────────────────────────────────────────── */
async function requestJson(apiUrl, params) {
  const url = new URL(apiUrl);
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== '') url.searchParams.set(k, String(v));
  }
  const res = await fetch(url.toString(), {
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
    headers: { Accept: 'application/json,text/plain,*/*' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(await res.text());
}

function firstUsable(json) {
  const list = Array.isArray(json?.list) ? json.list : [];
  const hit = list.find((x) => x && (x.vod_play_url || x.vod_play_from));
  return hit || null;
}

/** 从搜索结果里认出目标那一条：源内 ID 优先，其次标题完全相同 */
function matchInList(json, key, title) {
  const list = Array.isArray(json?.list) ? json.list : [];
  return (
    list.find((x) => String(x?.vod_id ?? '') === String(key) && (x.vod_play_url || x.vod_play_from)) ||
    list.find((x) => str(x?.vod_name) === title && (x.vod_play_url || x.vod_play_from)) ||
    null
  );
}

/**
 * 三种方式一起并发拿详情，谁先拿到可用结果用谁：
 * 1) ac=videolist&ids=源内ID（与整站采集同一套参数，兼容最好）
 * 2) ac=detail&ids=源内ID
 * 3) ac=videolist&wd=片名（少数源不支持 ids，只能搜了再精确匹配）
 * 串行回退最坏要等三倍超时（实测 18 秒），并发后最坏只等一次超时。
 */
async function pullDetail(source, key, title) {
  const tries = [
    requestJson(source.apiUrl, { ac: 'videolist', ids: key }).then(firstUsable).catch(() => null),
    requestJson(source.apiUrl, { ac: 'detail', ids: key }).then(firstUsable).catch(() => null),
  ];
  if (title) {
    tries.push(
      requestJson(source.apiUrl, { ac: 'videolist', wd: title })
        .then((j) => matchInList(j, key, title))
        .catch(() => null),
    );
  }
  const done = await Promise.all(tries);
  return done.find(Boolean) || null;
}

/** 并发跑但最多同时 limit 个：源站一多，全量并发会把彼此都拖到超时 */
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    while (cursor < list.length) {
      const i = cursor;
      cursor += 1;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 落库：只在确实有变化时才重建线路，避免无谓删表 */
function applyItem(database, videoId, item) {
  const lines = parsePlay(item.vod_play_from, item.vod_play_url);
  const before = countEpisodes(database, videoId);
  if (!lines.length) return { added: 0, episodes: before, changed: false };

  const after = lines.reduce((n, l) => n + (l.episodes ? l.episodes.length : 0), 0);
  const afterLast = lines[0].episodes.length ? lines[0].episodes[lines[0].episodes.length - 1].url : '';
  if (after <= before && lastEpisodeUrl(database, videoId) === afterLast) {
    return { added: 0, episodes: before, changed: false };
  }

  replaceLines(database, videoId, lines);
  const remarks = str(item.vod_remarks);
  if (remarks) {
    database
      .prepare("UPDATE videos SET remarks = ?, updated_at = datetime('now','localtime') WHERE id = ?")
      .run(remarks, videoId);
  } else {
    database.prepare("UPDATE videos SET updated_at = datetime('now','localtime') WHERE id = ?").run(videoId);
  }
  return { added: Math.max(0, after - before), episodes: after, changed: true };
}

/** 从源站搜索结果里挑出最相关的几条：标题完全相同 → 包含关键词 → 源站原序 */
function pickRelevant(list, q, max) {
  const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
  const nq = norm(q);
  const exact = [];
  const contains = [];
  for (const it of list) {
    const t = str(it && it.vod_name);
    if (!t) continue;
    const nt = norm(t);
    if (nt === nq) exact.push(it);
    else if (nq && nt.includes(nq)) contains.push(it);
  }
  const out = exact.concat(contains);
  if (out.length < max) {
    for (const it of list) {
      if (out.length >= max) break;
      if (out.indexOf(it) < 0 && str(it && it.vod_name)) out.push(it);
    }
  }
  return out.slice(0, max);
}

/** videoId -> 上次全网搜索的时间 */
const discoverAt = new Map();
/** 同时最多跑几个「全网找源」任务：连点几部片时别把 28 个源一次打满 */
let discoverRunning = 0;
const DISCOVER_MAX_PARALLEL = 2;

/**
 * 拿片名去「本地还没有这条记录」的源搜一遍，命中就入库。
 * 入库后会多出一条同名记录：前台列表按 title_key 去重只显示一条，
 * 详情页 /sources 会把各源的线路合并进选源栏 —— 这正是想要的效果。
 */
async function discoverSources(database, video, knownSourceIds) {
  const title = str(video.title);
  const wantKey = normTitleKey(title);
  if (!title || !wantKey) return { searched: 0, discovered: 0, hits: [] };

  const sources = database.prepare('SELECT * FROM sources WHERE enabled = 1').all();
  const targets = sources.filter((s) => !knownSourceIds.has(s.id) && fastEnough(s));
  if (!targets.length) return { searched: 0, discovered: 0, hits: [] };

  const deadline = Date.now() + DISCOVER_BUDGET_MS;
  const hits = [];

  await mapLimit(targets, DISCOVER_CONCURRENCY, async (src) => {
    if (Date.now() > deadline) return;
    const f = failures.get(src.id);
    if (f && f.n >= FAIL_LIMIT && Date.now() < f.until) return;
    try {
      const json = await requestJson(src.api_url, { ac: 'videolist', wd: title });
      const list = Array.isArray(json && json.list) ? json.list : [];
      // 只认归一化标题完全一致的：搜索接口很爱回一堆「相关推荐」
      const hit = list.find(
        (x) => x && (x.vod_play_url || x.vod_play_from) && normTitleKey(x.vod_name) === wantKey,
      );
      if (!hit) return;
      // 同名但年份差太多的不是同一部（「西游记」这类翻拍片），别合并进来
      const hitYear = Number.parseInt(hit.vod_year, 10);
      if (video.year && Number.isFinite(hitYear) && hitYear && Math.abs(hitYear - video.year) > 1) return;
      const action = transaction((d) => upsertCollected(d, src, hit));
      if (action !== 'created' && action !== 'updated') return;
      // 分类与时间对齐主记录：否则同一部片会散落在两个分类里，
      // 老片也会因为「刚入库」被顶到首页最新
      database
        .prepare(
          `UPDATE videos SET category_id = ?, created_at = COALESCE(?, created_at),
                  updated_at = COALESCE(?, updated_at)
            WHERE source_id = ? AND source_key = ?`,
        )
        .run(video.categoryId, video.createdAt, video.updatedAt, src.id, String(hit.vod_id).trim());
      failures.delete(src.id);
      hits.push({ source: src.name, action });
    } catch (err) {
      const msg = str(err.message) || '搜索失败';
      if (isNetworkError(msg)) {
        const cur = failures.get(src.id) || { n: 0, until: 0 };
        cur.n += 1;
        cur.until = Date.now() + FAIL_COOLDOWN_MS;
        failures.set(src.id, cur);
      }
    }
  });

  return { searched: targets.length, discovered: hits.length, hits };
}

export default async function refreshRoutes(app) {
  /**
   * POST /api/videos/:id/refresh
   * body: { force: true } 可绕过 60 秒节流
   */
  app.post('/videos/:id/refresh', async (request) => {
    const id = Number.parseInt(request.params.id, 10);
    if (!Number.isFinite(id)) throw badRequest('参数错误');

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const force = body.force === true || body.force === 'true' || body.force === 1;

    const database = db();
    const v = database
      .prepare(
        'SELECT id, title, year, category_id AS categoryId, source_id AS sourceId, source_key AS sourceKey, created_at AS createdAt, updated_at AS updatedAt FROM videos WHERE id = ?',
      )
      .get(id);
    if (!v) throw notFound('影片不存在');

    // 分类被停用采集 / 被禁用（含上级主分类）时不再回源，避免"关掉了还在变"
    if (v.categoryId && categoryCollectOff(database, v.categoryId)) {
      return ok({
        videoId: id,
        title: v.title,
        updated: false,
        added: 0,
        checked: 0,
        sources: [],
        reason: 'category-off',
      });
    }

    // 节流：同一个影片短时间内的重复请求直接回上次结果
    const cached = throttle.get(id);
    if (!force && cached && Date.now() - cached.t < THROTTLE_MS) {
      return ok({ ...cached.payload, cached: true });
    }

    // 目标：本片 + 同名且同样来自采集源的其他记录（多源采集时一并刷新）
    const targets = [];
    const seen = new Set();
    const add = (videoId, sourceId, sourceKey) => {
      if (!sourceId || !sourceKey) return;
      const k = `${sourceId}|${sourceKey}`;
      if (seen.has(k)) return;
      seen.add(k);
      targets.push({ videoId, sourceId, sourceKey });
    };
    add(v.id, v.sourceId, v.sourceKey);
    if (v.title) {
      const siblings = database
        .prepare(
          "SELECT id, source_id AS sourceId, source_key AS sourceKey FROM videos WHERE title = ? AND id <> ? AND status = 'published'",
        )
        .all(v.title, v.id);
      for (const s of siblings) {
        if (targets.length >= MAX_TARGETS) break;
        add(s.id, s.sourceId, s.sourceKey);
      }
    }

    if (!targets.length) {
      return ok({
        videoId: id,
        title: v.title,
        updated: false,
        added: 0,
        checked: 0,
        sources: [],
        reason: 'not-collected',
      });
    }

    // 本地同名记录有几个源（targets 被 MAX_TARGETS 截断，这里查库算真实值）
    const siblingCount = database
      .prepare(
        "SELECT COUNT(*) AS n FROM videos WHERE COALESCE(title_key, title) = ? AND status = 'published'",
      )
      .get(normTitleKey(v.title) || v.title).n;
    const knownIds = new Set(targets.map((t) => t.sourceId));
    // 打开视频只加载固定主源，不再后台跑一遍「全网跨源发现」（6 并发 / 10 秒预算）。
    // 只有显式传 discover=true（如用户手动点「找更多源」）才执行。
    const discoverRequested =
      body.discover === true || body.discover === 'true' || body.discover === 1;
    const wantDiscover =
      discoverRequested &&
      siblingCount < DISCOVER_SKIP_ABOVE &&
      Date.now() - (discoverAt.get(id) || 0) > DISCOVER_GAP_MS;
    // 多源发现放到后台：25 个源搜一轮要 8 秒，不该让观众盯着播放页干等。
    // 这里先返回「已有源」的刷新结果，补进来的源由前端过几秒再拉一次选源栏。
    const discovering = wantDiscover && discoverRunning < DISCOVER_MAX_PARALLEL;
    if (discovering) {
      discoverAt.set(id, Date.now());
      discoverRunning += 1;
      discoverSources(database, v, knownIds)
        .catch(() => {})
        .finally(() => {
          discoverRunning -= 1;
        });
    }

    const results = await Promise.all(
      targets.map(async (t) => {
          const src = database
            .prepare('SELECT id, name, api_url AS apiUrl, enabled, latency_ms AS latencyMs FROM sources WHERE id = ?')
            .get(t.sourceId);
          if (!src) return { source: `源${t.sourceId}`, ok: false, added: 0, error: '采集源已删除' };
          if (!src.enabled) return { source: src.name, ok: false, added: 0, error: '采集源已停用' };
          if (!fastEnough(src)) {
            return { source: src.name, ok: false, added: 0, error: `响应 ${src.latencyMs}ms，过慢已跳过` };
          }

          const f = failures.get(src.id);
          if (f && f.n >= FAIL_LIMIT && Date.now() < f.until) {
            return { source: src.name, ok: false, added: 0, error: '该源近期连不上，已暂时跳过' };
          }

          try {
            const item = await pullDetail(src, t.sourceKey, v.title);
            if (!item) throw new Error('源站未返回该片');
            const r = transaction((d) => applyItem(d, t.videoId, item));
            failures.delete(src.id);
            return { source: src.name, ok: true, ...r };
          } catch (err) {
            const msg = str(err.message) || '回源失败';
            if (isNetworkError(msg)) {
              const cur = failures.get(src.id) || { n: 0, until: 0 };
              cur.n += 1;
              cur.until = Date.now() + FAIL_COOLDOWN_MS;
              failures.set(src.id, cur);
            }
            return { source: src.name, ok: false, added: 0, error: msg.slice(0, 60) };
          }
        }),
    );

    const added = results.reduce((n, r) => n + (r.added || 0), 0);
    const payload = {
      videoId: id,
      title: v.title,
      updated: added > 0,
      added,
      // 后台正在向其余源找片源，前端过几秒再拉一次选源栏
      discovering,
      sourcesBefore: siblingCount,
      // 集数以本片为准（同名多源时每个源的集数不同，取最大值会误导）
      episodes: countEpisodes(database, id),
      ver: 5,
      checked: results.length,
      sources: results,
    };
    throttle.set(id, { t: Date.now(), payload });
    if (throttle.size > 500) {
      const cut = Date.now() - THROTTLE_MS;
      for (const [k, val] of throttle) if (val.t < cut) throttle.delete(k);
    }
    return ok(payload);
  });

  /**
   * POST /api/search/collect
   * 本站搜不到时，拿这个关键词去所有启用的采集源搜一遍并入库，
   * 之后本地搜索就能查到。body: { q: 关键词, force: true 可绕过节流 }
   */
  app.post('/search/collect', async (request) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const q = str(body.q).slice(0, 40);
    if (!q) throw badRequest('缺少搜索关键词');
    const force = body.force === true || body.force === 'true' || body.force === 1;

    const hit = searchThrottle.get(q);
    if (!force && hit && Date.now() - hit.t < SEARCH_THROTTLE_MS) {
      return ok({ ...hit.payload, cached: true });
    }

    const database = db();
    // 取整行：落库时的分类解析要用 category_map / config，缺了会误建分类
    const all = database.prepare('SELECT * FROM sources WHERE enabled = 1 ORDER BY id').all();
    // 测速不过关的源直接不参与：它们既拖慢整批请求，采回来的播放地址也多半是坏的
    const usable = all.filter((s) => fastEnough(s));
    // 按测速结果取最快的若干个；没测过（latency_ms < 0）的排在后面
    const rank = (s) => {
      const ms = Number(s.latency_ms);
      return Number.isFinite(ms) && ms >= 0 ? ms : 9999;
    };
    const sources = usable.slice().sort((a, b) => rank(a) - rank(b)).slice(0, MAX_SEARCH_SOURCES);
    const slowRows = all
      .filter((s) => !fastEnough(s) || sources.indexOf(s) < 0)
      .map((s) => ({
        source: s.name,
        ok: false,
        added: 0,
        error: fastEnough(s) ? '本轮未参与（优先用更快的源）' : `响应 ${s.latency_ms}ms，过慢已跳过`,
      }));

    if (!sources.length) {
      return ok({
        q,
        created: 0,
        updated: 0,
        total: 0,
        sources: slowRows,
        reason: slowRows.length ? 'all-slow' : 'no-source',
      });
    }

    const results = await mapLimit(sources, SEARCH_CONCURRENCY, async (src) => {
        const f = failures.get(src.id);
        if (f && f.n >= FAIL_LIMIT && Date.now() < f.until) {
          return { source: src.name, ok: false, added: 0, error: '该源近期连不上，已跳过' };
        }
        try {
          const json = await requestJson(src.api_url, { ac: 'videolist', wd: q });
          const list = Array.isArray(json && json.list) ? json.list : [];
          if (!list.length) return { source: src.name, ok: true, created: 0, updated: 0, added: 0 };
          const picked = pickRelevant(list, q, MAX_PER_SOURCE);
          const r = transaction((d) => {
            let created = 0;
            let updated = 0;
            let failed = 0;
            for (const item of picked) {
              try {
                const action = upsertCollected(d, src, item);
                if (action === 'created') created += 1;
                else if (action === 'updated') updated += 1;
                else failed += 1;
              } catch {
                // 单条异常不拖累整批（源站字段脏数据）
                failed += 1;
              }
            }
            return { created, updated, failed };
          });
          failures.delete(src.id);
          return { source: src.name, ok: true, ...r, added: r.created + r.updated };
        } catch (err) {
          const msg = str(err.message) || '搜索失败';
          if (isNetworkError(msg)) {
            const cur = failures.get(src.id) || { n: 0, until: 0 };
            cur.n += 1;
            cur.until = Date.now() + FAIL_COOLDOWN_MS;
            failures.set(src.id, cur);
          }
          return { source: src.name, ok: false, created: 0, updated: 0, added: 0, error: msg.slice(0, 60) };
        }
    });

    const results2 = results.concat(slowRows);
    const created = results2.reduce((n, r) => n + (r.created || 0), 0);
    const updated = results2.reduce((n, r) => n + (r.updated || 0), 0);
    const payload = {
      q,
      created,
      updated,
      total: created + updated,
      checked: sources.length + slowRows.length,
      sources: results2,
    };
    searchThrottle.set(q, { t: Date.now(), payload });
    if (searchThrottle.size > 200) {
      const cut = Date.now() - SEARCH_THROTTLE_MS;
      for (const [k, val] of searchThrottle) if (val.t < cut) searchThrottle.delete(k);
    }
    return ok(payload);
  });
}
