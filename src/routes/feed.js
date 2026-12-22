/**
 * GET /api/feed —— 浏览即实时取数（网页版 / 局域网版共用）。
 *
 * 拆文件后这里只负责「编排」：本地优先 → 回源探测 → 入库 → 收口。
 * 本地库读写在 feedStore.js，探测收口状态在 feedProbe.js，关键词补采在 feedKeywords.js。
 * 超时 / 并发常量统一在 lib/timing.js。
 */
import { getDb, transaction, getSetting, setSetting } from '../db/index.js';
import { ok, parsePaging } from '../lib/http.js';
import { clearCache } from '../lib/cache.js';
import { normTitleKey } from '../lib/titlekey.js';
import { upsertCollected } from './admin.js';
import { findCategory, feedTargets, pullFeedPage, pullOne, feedPerSize } from '../lib/livefeed.js';
import { localStamp } from '../lib/timezone.js';
import { TIMING, makeDeadline } from '../lib/timing.js';
import {
  CARD_FIELDS, mapCard, empty, localLiveWhere, localPage, refreshLiveInBackground,
} from './feedStore.js';
import {
  EMPTY_STOP, clearEmptyGuard, bumpEmpty, emptyGuardKey, makePicker,
  isMappedDead, markMappedDead, clearMappedDead,
} from './feedProbe.js';
import {
  keywordFill, kwPauseState, kwPauseWrite, KW_ZERO_LIMIT, KW_PAUSE_MS,
} from './feedKeywords.js';

const {
  FEED_PROBE_DEADLINE_MS, FIRST_SCREEN_CACHE_S,
  SCAN_CURSOR_PREFIX, SCAN_DEFAULT_PAGES, SCAN_MAX_PAGES, SCAN_PAGE_SIZE,
  SCAN_CONCURRENCY, SCAN_BUDGET_MS, SCAN_BATCH, SCAN_BATCH_GAP_MS,
} = TIMING;

/**
 * 关键词补采：映射的栏目确实翻完了，分类还是不够滚 → 拿分类名/同义词跨源搜索。
 *
 * 只在「映射到底」那一刻调用，所以前几屏永远是干净的映射结果；补进来的片
 * 还要过「片名含关键词 + 源站栏目是电影正片」两道闸（见 lib/livefeed.js）。
 * 游标存 settings，保证同一个分类反复滚是逐页往后，不会每次重拉第 1 页。
 */

// 注意：曾经的「后台刷新判空 → 本地尽头立刻收口」已删。
// 后台刷新只拉源站第 1 页，而第 1 页的片必然已全在本地（正是本地优先的来源），
// 它「没有新片」只说明没有更新的首发，完全不代表后面几页也没货。
// 拿它当「到底」信号会把 449 部的分类卡在 20 部（实测武侠片），所以不收口了。

export default async function feedRoutes(app) {
  app.get('/feed', async (request, reply) => {
    const database = getDb();
    const { page, size, offset } = parsePaging(request.query, { defaultSize: 24 });
    const q = request.query;
    const category = String(q.category || '').trim();
    const sort = String(q.sort || 'latest').trim() || 'latest';
    const year = String(q.year || '').trim();
    const area = String(q.area || '').trim();
    const keyword = String(q.keyword || q.q || '').trim();

    const cat = findCategory(database, category);
    if (category && !cat) return empty(page, size, { reason: 'category_not_found' });

    // 源站只支持「栏目 + 页码」，年份/地区/关键词/非默认排序一律走本地库
    const offline = !!(year || area || keyword || sort !== 'latest');
    if (offline) {
      const r = localPage(database, { cat, page, size, offset, sort, year, area, keyword });
      const pages = Math.ceil(r.total / size);
      return ok({
        items: r.items, total: r.total, page, size, pages,
        hasMore: page < pages, dedupe: true, live: false, offline: true,
      });
    }

    // ── 实时模式：本地优先 + 回源补齐 ──────────────────────────
    // 没传分类（「全部」）时没有栏目可映射，按用户口径保持空，不做全站最新兜底。
    if (!cat) return empty(page, size, { reason: 'no_category' });

    // 分页游标：首屏不带，服务端返回后本会话一直沿用。
    // 作用：本会话期间后台刷新入库的新行 updated_at 会大于游标，翻页时被排除，
    // 不会出现「往下滚却把第 1 页看过的片又看一遍」。
    const snapIn = String(q.snap || '').trim();
    const snap = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(snapIn) ? snapIn : '';
    const snapOut = snap || localStamp();

    // ① 先读本地库：已采集过的分类毫秒级出结果，不再每次等源站
    const localWhere = localLiveWhere(database, cat, snap);
    const localTotal = localWhere
      ? database.prepare(`SELECT COUNT(*) AS n FROM videos v WHERE ${localWhere.sql}`).get(...localWhere.params).n
      : 0;
    const localRows = localWhere && offset < localTotal
      ? database
          .prepare(
            `SELECT ${CARD_FIELDS} FROM videos v LEFT JOIN categories c ON c.id = v.category_id
             WHERE ${localWhere.sql} ORDER BY v.updated_at DESC, v.id DESC LIMIT ? OFFSET ?`,
          )
          .all(...localWhere.params, size, offset)
      : [];

    // 首屏本地快照是毫秒级、且 30 秒内基本不变：允许浏览器短缓存，重复进入分类零请求。
    // 带 snap 的翻页 / 回源混合结果一律 no-store，否则游标被复用会串页。
    const allowFirstScreenCache = () => {
      if (page === 1 && !snap) {
        reply.header('Cache-Control', `private, max-age=${FIRST_SCREEN_CACHE_S}`);
      }
    };

    // 本地够一屏 → 立即返回，回源刷新转后台，首屏完全不阻塞
    if (localRows.length >= size) {
      refreshLiveInBackground(app, database, cat);
      allowFirstScreenCache();
      return ok({
        items: localRows.map(mapCard), total: localTotal, page, size,
        pages: Math.ceil(localTotal / size),
        hasMore: offset + localRows.length < localTotal,
        dedupe: true, live: false, source: 'local', snap: snapOut,
      });
    }

    // ② 本地这一页不满（首次浏览 / 滚到本地尽头）→ 回源补齐，这才是需要等待的情况
    const targets = feedTargets(database, cat);
    if (!targets.length) {
      // 没配采集源：只能给本地已有的，不做全站兜底
      if (localRows.length) {
        allowFirstScreenCache();
        return ok({
          items: localRows.map(mapCard), total: localTotal, page, size,
          pages: Math.ceil(localTotal / size),
          hasMore: offset + localRows.length < localTotal,
          dedupe: true, live: false, source: 'local', snap: snapOut,
        });
      }
      return empty(page, size, { reason: 'no_sources_or_mapping', categoryId: cat.id });
    }

    // 去重：同 (源, vod_id) 只留一条；跨源同片按归一标题留一条。
    // 关键：排除整个分类「本地已有的全部标题」，不只是本页 ——
    // 否则滚到本地尽头回源时，会把前面几页已经看过的片再喂一遍。
    const dedupe = q.dedupe !== '0' && q.dedupe !== 'false';
    const seenSrc = new Set();
    const seenTitle = new Set();
    for (const r of localRows) {
      const tk = normTitleKey(String(r.title || ''));
      if (tk) seenTitle.add(tk);
    }
    if (localWhere) {
      const known = database
        .prepare(
          `SELECT v.title_key FROM videos v
           WHERE v.rep = 1 AND v.title_key IS NOT NULL AND v.title_key <> '' AND ${localWhere.sql}`,
        )
        .all(...localWhere.params);
      for (const k of known) seenTitle.add(k.title_key);
    }
    const pickFresh = makePicker(seenSrc, seenTitle, dedupe);

    /*
     * 每个目标从「本地这个源已覆盖到的页码之后」开始拉。
     *
     * 旧写法只按「本页页码 − 本地占满的整页数」估远端页码：本地不满一屏时它恒等于第 1 页，
     * 而第 1 页的片必然全在本地 → 被去重丢光 → 判成「源站没有新片」直接收口，
     * 于是分类永远停在本地条数上（实测武侠片本地 20 部 / 源站 449 部，
     * 剧情片本地 80 部 / 源站 12 万部，都在本地尽头断掉）。
     */
    const per = feedPerSize(size, targets.length);
    const cntRows = localWhere
      ? database
          .prepare(
            `SELECT v.source_id AS sid, COUNT(*) AS n FROM videos v WHERE ${localWhere.sql} GROUP BY v.source_id`,
          )
          .all(...localWhere.params)
      : [];
    const cntBy = new Map(cntRows.map((r) => [Number(r.sid), Number(r.n) || 0]));
    const localFullPages = Math.floor(localTotal / size);
    const uiPage = Math.max(1, page - localFullPages);

    // 这一轮全是旧片时不收口：源站后面还有页就继续往后探几页。
    // 「一直往下滚就一直加载」靠的是这里，而不是等后台刷新（它只看第 1 页，看不出更深还有货）。
    const MAX_PROBE = 3;
    // 一次探测只有一个总死线：所有轮次、所有在飞请求共享同一个 AbortController。
    // 旧写法每轮内部各有 12s 预算、外层却只在轮次结束后判 6s，第 1 轮跑满就把兜底架空，
    // 最坏一次点击等 20 秒以上。现在到点统一 abort，已回来的片照常入库出画。
    const deadline = makeDeadline(FEED_PROBE_DEADLINE_MS);
    let pulled = { rows: [], pageCount: 0, failures: [], timedOut: false };
    let picked = [];
    let remotePage = uiPage;
    // 映射栏目是不是「真的翻不动了」：源站返回空页 / 明确说到头 / 连探多轮也没新片。
    // 关键词补采只认这个信号——网络超时导致的中断不算到底，不能拿它去补采。
    let mappedExhausted = false;
    let probes = 0;
    let allOld = true;
    // 刚确认过「这个分类的映射栏目翻不动」→ 5 分钟内直接跳过探测，省一次源站往返。
    // 有新片时后台刷新会补进本地，本地够一屏就不会走到这里。
    const deadAt = isMappedDead(Number(cat.id));
    // isMappedDead 内部已判 TTL，这里只认「有没有」，别再写一份过期判断
    const skipProbe = !!deadAt;
    if (skipProbe) {
      pulled = { rows: [], pageCount: 0, failures: [], timedOut: false };
      mappedExhausted = true;
    } else {
      for (let attempt = 0; attempt <= MAX_PROBE; attempt++) {
        if (deadline.aborted()) break;
        const batch = targets.map((t) => {
          const have = cntBy.get(Number(t.source.id)) || 0;
          const skip = Math.floor(have / per); // 本地已采过这个源的整页数
          // 最多比 UI 页码多跳 4 页：本地堆的都是老片时，别一次跳过一整段新片
          return { ...t, page: Math.min(Math.max(uiPage, skip + 1), uiPage + 4) + attempt };
        });
        pulled = await pullFeedPage(batch, uiPage, size, {
          signal: deadline.signal,
          budgetMs: deadline.left(),
        });
        probes += 1;
        remotePage = Math.max(uiPage, ...batch.map((b) => Number(b.page) || uiPage));
        picked = pickFresh(pulled.rows);
        if (picked.length) { allOld = false; break; }
        if (deadline.aborted()) break; // 总死线到了：这是超时，不是「源站到底」
        if (!pulled.rows.length) { mappedExhausted = true; break; } // 源站这一页真的是空
        if (pulled.timedOut) break; // 已经等超时，别再叠加重试
        if (pulled.pageCount > 0 && remotePage >= pulled.pageCount) { mappedExhausted = true; break; } // 源站明确说到头
      }
      // 连探 ≥2 轮全是旧片（含因时间预算提前退出）→ 这个栏目确实翻不动了。
      // 只探过 1 轮不算，避免一次抖动就把用户带到「跨源搜索」那条慢路径上。
      // 总死线触发时不判「到底」，否则一次网络慢就把分类永久收口。
      if (allOld && probes >= 2 && !deadline.aborted()) mappedExhausted = true;
      if (mappedExhausted) markMappedDead(Number(cat.id));
    }
    deadline.close();

    /*
     * 映射栏目已经翻到底，但一条都没能入库 → 关键词补采兜底。
     *
     * 用户的诉求是「分类要能一直往下滚」，而源站栏目总数是硬上限（灾难片栏目全网只有 13 部）。
     * 这时改用分类名/同义词跨源搜索（ac=videolist&wd=），把片名匹配的片补进来。
     * 只有「映射到底」才触发，所以前几屏永远是干净的映射结果；补采片还要过
     * 「片名含关键词 + 源站栏目是电影正片」两道闸，并且只新建不覆盖已有分类。
     *
     * 判定用 stored（真正入库条数）而不是 picked：整页都是云播解析地址时
     * picked 非空但 stored=0，那种「栏目里没货可播」正是最该补采的情况。
     */
    // 同步入库：详情 / 播放线路 / 收藏 / 历史都还依赖 videos 表，
    // 必须等写完再返回卡片，否则点进去是 404。整批一个事务，控制写锁时间。
    const ids = [];
    let stored = 0;
    const storePicked = (list) => {
      if (!list.length) return;
      try {
        transaction((d) => {
          for (const r of list) {
            // 关键词补采只补缺：已存在的片（可能已归到别的分类）一律不碰，
            // 免得把别人正确的分类覆盖成当前分类。
            const kwRow = !!r.keyword;
            const act = upsertCollected(d, r.source, r.item, {
              categoryId: r.categoryId,
              live: true,
              ...(kwRow ? { onlyNew: true, keepTime: true } : {}),
            });
            if (act !== 'created' && act !== 'updated') continue;
            stored++;
            const tk = normTitleKey(String(r.item.vod_name || ''));
            const rep = tk
              ? d.prepare('SELECT id FROM videos WHERE title_key = ? AND rep = 1 LIMIT 1').get(tk)
              : null;
            const row = rep || d
              .prepare('SELECT id FROM videos WHERE source_id = ? AND source_key = ?')
              .get(r.source.id, String(r.item.vod_id ?? '').trim());
            if (row?.id && !ids.includes(row.id)) ids.push(row.id);
          }
        });
      } catch (e) {
        app.log.warn({ err: e }, '[feed] 入库失败，返回已入库部分');
      }
    };
    storePicked(picked);

    let kw = null;
    let kwStored = 0;
    const mappedEnd = stored === 0 && !pulled.timedOut && mappedExhausted;
    // 补采冷却：连着几轮一条新片都没补上 → 说明这个分类的检索词也榨干了。
    // 这时直接收口，别让用户一页页滚空页、每页还等 2~3 秒。冷却过后自动恢复。
    const kwPause = kwPauseState(database, cat.id);
    const kwPaused = kwPause.until > Date.now();
    app.log.debug(
      { cat: cat.id, probes, allOld, exhausted: mappedExhausted, mappedEnd,
        timedOut: !!pulled.timedOut, pageCount: pulled.pageCount, remotePage, rows: pulled.rows.length },
      '[feed] 探测结束',
    );
    if (mappedEnd && !kwPaused) {
      try {
        kw = await keywordFill(database, cat, size, pickFresh);
      } catch (e) {
        app.log.warn({ err: e }, '[feed] 关键词补采失败，按原结果返回');
        kw = null;
      }
      if (kw && kw.picked && kw.picked.length) {
        const before = stored;
        picked = kw.picked;
        storePicked(picked);
        kwStored = stored - before;
      }
      // 记账：本轮有收获就清零，连续空手 KW_ZERO_LIMIT 轮就冷却 KW_PAUSE_MS
      if (!kw || !kw.timeout) {
        if (kwStored > 0) {
          if (kwPause.zero) kwPauseWrite(database, cat.id, { zero: 0, until: 0 });
        } else {
          const zero = (kwPause.zero || 0) + 1;
          kwPauseWrite(
            database,
            cat.id,
            zero >= KW_ZERO_LIMIT
              ? { zero: 0, until: Date.now() + KW_PAUSE_MS }
              : { zero, until: 0 },
          );
        }
      }
    }

    const fillItems = [];
    if (ids.length) {
      const rows = database
        .prepare(
          `SELECT ${CARD_FIELDS} FROM videos v LEFT JOIN categories c ON c.id = v.category_id
           WHERE v.status = 'published' AND v.id IN (${ids.map(() => '?').join(',')})`,
        )
        .all(...ids);
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const id of ids) {
        const r = byId.get(id);
        if (r) fillItems.push(mapCard(r));
      }
    }
    // 入库会让 /api/videos 的 30 秒缓存里的内容变旧，顺手失效它
    if (stored) clearCache('videos:');

    // 这一页 = 本地已有（≤size）+ 本轮回源补上的，顺序仍是「新→旧」
    const items = localRows.map(mapCard).concat(fillItems);

    // 收口 = 连续空页安全闸 ∧ 源站真实页数，谁先到谁停：
    //   ① 连续 EMPTY_STOP 页在线+入库都空 → 到底（挡网络抖动 / 源站空洞）；
    //   ② 源站 max(pagecount) 明确到头 → 到底（服务端比 App 多这条准确信号）。
    const emptyRun = bumpEmpty(emptyGuardKey(cat, { year, area, keyword, sort }), page, items.length > 0);
    const reachedSourceEnd = pulled.pageCount > 0 && remotePage >= pulled.pageCount;
    // 往后连探几页、确实一条新的都没有，且源站没给 pagecount（给不出到头信号）→ 才认为补到尽头。
    // 有 pagecount 时以它为准（reachedSourceEnd），避免把「这一页刚好全是旧片」误判成列表结束。
    const nothingNew = picked.length === 0 && pulled.rows.length > 0 && !(pulled.pageCount > 0);
    // 关键词补采：映射栏目到底≠这个分类没片了，补到新片就继续给下一页；
    // 补采连着几轮也没捞到才收口（2 页），比空页闸的 8 页更早停，免得用户空滚。
    const kwGot = kwStored > 0;
    const kwActive = !!kw;
    const stopAt = kwActive ? 2 : EMPTY_STOP;
    // 补采计划整体翻完（每个源每个词都到 pagecount 尽头）→ 这条兜底路也走完了，
    // 必须和映射栏目到头一样收口，否则末页会一直 hasMore=true 让前端空转。
    // 冷却期内同样收口：再滚也只是空页，不如直接告诉用户到头了。
    const kwDone = !!(kw && kw.done);
    const sourceExhausted = reachedSourceEnd || nothingNew || kwDone || kwPaused;
    const hasMore = emptyRun < stopAt && (kwGot || !sourceExhausted);
    return ok({
      items, total: Math.max(localTotal, offset + items.length), page, size,
      pages: hasMore ? page + 1 : page,
      hasMore, dedupe, live: true, source: 'mixed',
      targets: targets.length, stored, emptyRun, localTotal, remotePage, snap: snapOut,
      ...(nothingNew ? { nothingNew: true } : {}),
      ...(pulled.timedOut ? { timedOut: true } : {}),
      ...(pulled.failures.length ? { failures: pulled.failures } : {}),
      ...(kw ? {
        keyword: {
          words: kw.words, scanned: kw.scanned || 0, stored: kwStored,
          discard: kw.discard || {}, ms: kw.ms || 0,
          ...(kw.timeout ? { timeout: true } : {}),
          ...(kw.done ? { done: true } : {}),
          ...(kw.failures && kw.failures.length ? { failures: kw.failures } : {}),
        },
      } : {}),
    });
  });

  /* ═══════════════════════════════════════════════════════════════════════
   * GET /api/feed/scan —— 下拉触发的「从源站后续页继续采集」
   *
   * 与 /feed 的分工：/feed 是浏览（本地优先 + 按需补齐一页），
   * /scan 是用户主动下拉时，按同一套「指定采集源 + 手动映射 + 真实 type_id」
   * 从上次停下的页码继续往后扫 N 页（默认 10），只新建不覆盖地入库。
   * 游标持久化在 settings（feedscan:<catId>），重复下拉一页页往后走，
   * 不会每次重扫前 10 页。主/子分类、内置/自定义全部分类一视同仁，无分支。
   *
   * 与网络版 CmsRepo.forceScan 同口径：固定推进 pages 页、onlyNew 只补缺、
   * 清缓存让列表重新合并本机快照。
   * ═══════════════════════════════════════════════════════════════════════ */

  app.get('/feed/scan', async (request) => {
    const database = getDb();
    const q = request.query;
    const category = String(q.category || '').trim();
    const pagesRaw = Number.parseInt(String(q.pages || ''), 10);
    const pages = Math.min(SCAN_MAX_PAGES,
      Math.max(1, Number.isFinite(pagesRaw) ? pagesRaw : SCAN_DEFAULT_PAGES));
    const result = { added: 0, from: 0, to: 0, hit: false, cursor: 0,
      pages, targets: 0, failures: [] };
    const cat = findCategory(database, category);
    if (!cat) return ok({ ...result, reason: 'category_not_found' });

    const targets = feedTargets(database, cat);
    result.targets = targets.length;
    const cursorKey = SCAN_CURSOR_PREFIX + cat.id;
    let cursor = 0;
    try {
      cursor = Math.max(0, Number.parseInt(getSetting(cursorKey, '0'), 10) || 0);
    } catch { cursor = 0; }
    const from = cursor + 1;
    const to = cursor + pages;
    result.from = from;
    result.to = to;
    // 没配采集源 / 映射就保持空，且不推进游标（避免空点一下跳过一整段页）
    if (!targets.length) return ok({ ...result, reason: 'no_sources_or_mapping' });

    // 任务：每页 × 每个 (源, 栏目) 组合；限并发 + 总时间预算，慢源不拖垮一次下拉
    const jobs = [];
    for (let p = from; p <= to; p++) {
      for (const t of targets) jobs.push({ target: t, page: p });
    }
    const rows = [];
    const failures = [];
    let idx = 0;
    let timedOut = false;
    const t0 = Date.now();
    const worker = async () => {
      for (;;) {
        if (Date.now() - t0 > SCAN_BUDGET_MS) { timedOut = true; return; }
        const i = idx++;
        if (i >= jobs.length) return;
        const { target, page } = jobs[i];
        try {
          const got = await pullOne(target, page, SCAN_PAGE_SIZE);
          if (got && got.length) rows.push(...got);
        } catch (e) {
          failures.push(`${target.source.name}#${target.typeId}@${page}: ${e.message}`);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SCAN_CONCURRENCY, jobs.length) }, worker),
    );

    // 去重：同 (源, vod_id) 只留一条，跨源同片按归一标题留一条
    const picked = makePicker(new Set(), new Set(), true)(rows);
    result.hit = picked.length > 0;

    let added = 0;
    // 分批 + 批间让出事件循环：一次深采可能上千行，单事务同步写会把整个服务卡住几秒
    for (let at = 0; at < picked.length; at += SCAN_BATCH) {
      const slice = picked.slice(at, at + SCAN_BATCH);
      try {
        transaction((d) => {
          for (const r of slice) {
            try {
              // 只新建不覆盖（绝不把已归到别的分类的片抢过来）；老片不顶到「最新」
              const act = upsertCollected(d, r.source, r.item, {
                categoryId: r.categoryId, live: true, onlyNew: true, keepTime: true,
              });
              if (act === 'created') added++;
            } catch (e) { /* 单条失败不影响其它 */ }
          }
        });
      } catch (e) {
        app.log.warn({ err: e }, '[feed/scan] 某批入库失败，继续后续批次');
      }
      if (at + SCAN_BATCH < picked.length) {
        await new Promise((resolve) => setTimeout(resolve, SCAN_BATCH_GAP_MS));
      }
    }
    result.added = added;

    // 游标固定推进 pages 页：某页网络失败也往后走，重复下拉总能继续深入
    try { setSetting(cursorKey, String(to)); } catch (e) { /* 记账失败不阻断返回 */ }
    result.cursor = to;

    // 让列表立刻看到新片：清 /api/videos 缓存、清连续空页闸、清「映射到底」缓存
    clearCache('videos:');
    clearEmptyGuard();
    clearMappedDead(Number(cat.id));

    app.log.info(
      { cat: cat.id, from, to, targets: targets.length, rows: rows.length,
        picked: picked.length, added, timedOut, failures: failures.length },
      '[feed/scan] 深采完成',
    );
    return ok({
      ...result,
      ...(timedOut ? { timedOut: true } : {}),
      ...(failures.length ? { failures: failures.slice(0, 8) } : {}),
    });
  });
}
