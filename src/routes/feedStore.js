/**
 * /feed 的本地库读写与后台刷新 —— 从 feed.js 拆出，纯搬不改行为。
 * 只负责「查本地表 / 拼卡片 / 后台分批入库」，不参与探测与收口判定。
 */
import { transaction } from '../db/index.js';
import { ok } from '../lib/http.js';
import { clearCache } from '../lib/cache.js';
import { proxied } from '../lib/image.js';
import { regionText, normalizeRegion } from '../lib/regions.js';
import { hideDisabledSql, disabledCategoryIds, categorySubtreeIds } from '../lib/catstate.js';
import { upsertCollected } from './admin.js';
import { feedTargets, pullFeedPage } from '../lib/livefeed.js';
import { TIMING } from '../lib/timing.js';

const { REFRESH_DELAY_MS, REFRESH_MIN_INTERVAL_MS, REFRESH_STALE_MS, REFRESH_BATCH } = TIMING;

export const CARD_FIELDS = `
  v.id, v.title, v.sub_title AS subTitle, v.year, v.remarks, v.rating,
  v.poster, v.backdrop, v.views, v.updated_at, v.area,
  v.is_recommend AS isRecommend, v.is_slider AS isSlider,
  v.category_id AS categoryId, c.name AS categoryName, c.slug AS categorySlug`;
export function mapCard(row) {
  return {
    ...row,
    isRecommend: !!row.isRecommend,
    isSlider: !!row.isSlider,
    area: regionText(row.area),
    poster: proxied(row.poster, row.title, row.year),
    backdrop: proxied(row.backdrop || row.poster || '', row.title, row.year),
  };
}
export function empty(page, size, extra = {}) {
  return ok({
    items: [], total: 0, page, size, pages: 0,
    hasMore: false, dedupe: true, live: true, ...extra,
  });
}
/**
 * 「本地优先」用的 where 子句：分类子树 + 已发布 + 代表行，可选按分页游标截断。
 *
 * 为什么不复用 localPage()：localPage 是给带筛选（年份/地区/关键词/排序）的
 * 老口径用的，那次查询自带 ORDER BY + COUNT，这里要拆成两次（先 COUNT 判够不够
 * 一屏、再取这一页），所以单独拼 where。
 */
export function localLiveWhere(database, cat, snap) {
  const ids = categorySubtreeIds(database, cat.id);
  if (!ids.length) return null;
  const where = ["v.status = 'published'", 'v.rep = 1'];
  const params = [];
  const hide = hideDisabledSql(disabledCategoryIds(database), 'v.category_id');
  if (hide.sql) where.push(hide.sql.replace(/^\s*AND\s+/i, ''));
  if (hide.params.length) params.push(...hide.params);
  where.push(`v.category_id IN (${ids.map(() => '?').join(',')})`);
  params.push(...ids);
  if (snap) {
    where.push('v.updated_at <= ?');
    params.push(snap);
  }
  return { sql: where.join(' AND '), params };
}
/**
 * 首屏秒开之后，把回源刷新丢到后台（按分类节流）。
 *
 * 原来每次打开分类都要等源站 9~16 秒；既然库里已经有片，就该先给用户看。
 * 但「浏览即采集」不能丢，所以后台仍然拉第 1 页并入库，让下次打开能看到新片。
 * keepTime 不刷新老片的 updated_at，避免每次刷新都把老片顶到「最新」。
 */
/** catId -> { at: 上次刷新完成时间戳, empty: 上次刷新是否「源站首页一条新的都没有」 } */
export const liveRefreshed = new Map();
export function refreshLiveInBackground(app, database, cat) {
  const key = Number(cat.id);
  const now = Date.now();
  const prev = liveRefreshed.get(key) || { at: 0, empty: false };
  if (now - prev.at < REFRESH_MIN_INTERVAL_MS) return;
  let targets;
  try {
    targets = feedTargets(database, cat);
  } catch (e) {
    return;
  }
  if (!targets.length) return;
  const where = localLiveWhere(database, cat, '');
  const countNow = () =>
    where ? database.prepare(`SELECT COUNT(*) AS n FROM videos v WHERE ${where.sql}`).get(...where.params).n : 0;
  const before = countNow();
  // 本地快照新鲜度闸：库里最近 REFRESH_STALE_MS 内刚更新过，就没必要再打源站。
  // 以前是「每隔 3 分钟无脑回源一次」，在 NAS 上就是持续的小写事务 + 无谓外网请求。
  // 时间列是北京时间字符串，补 +08:00 再解析，避免服务器本地时区不一致。
  if (before > 0) {
    const maxAt = database
      .prepare(`SELECT MAX(v.updated_at) AS mx FROM videos v WHERE ${where.sql}`)
      .get(...where.params)?.mx;
    const t = maxAt ? Date.parse(String(maxAt).replace(' ', 'T') + '+08:00') : NaN;
    if (Number.isFinite(t) && now - t < REFRESH_STALE_MS) return;
  }
  liveRefreshed.set(key, { at: now, empty: prev.empty });
  // 延后再跑：首屏刚返回，用户很可能马上点下一个分类；这时后台批量入库会抢 CPU/写锁，
  // 让下一次「本该 30ms」的本地查询变成 1 秒级。等 1.2 秒的点击空档再干。
  setTimeout(() => {
    Promise.resolve()
      .then(() => pullFeedPage(targets, 1, 24))
      .then((pulled) => {
        if (!pulled.rows.length) return;
        const rows = pulled.rows;
        // 分小批入库：better-sqlite3 是同步的，一次写 190 行会把事件循环整段堵死，
        // 用户下一次点击就要陪着等。40 行一批 + 批间让出事件循环（setImmediate，
        // 比固定 80ms 定时器快得多，又同样把单次阻塞压到几十毫秒）。
        const BATCH = REFRESH_BATCH;
        let at = 0;
        const step = () => {
          const slice = rows.slice(at, at + BATCH);
          at += BATCH;
          if (!slice.length) {
            clearCache('videos:');
            // 记下「源站首页有没有新片」：没有的话，滚到本地尽头就不必再空等一次回源
            liveRefreshed.set(key, { at: Date.now(), empty: countNow() <= before });
            return;
          }
          try {
            transaction((d) => {
              for (const r of slice) {
                try {
                  upsertCollected(d, r.source, r.item, { categoryId: r.categoryId, live: true, keepTime: true });
                } catch (e) {
                  /* 单条失败不影响其它 */
                }
              }
            });
          } catch (e) {
            /* 这一批失败不影响后续批次 */
          }
          setImmediate(step);
        };
        step();
      })
      .catch((e) => {
        if (app && app.log && app.log.debug) app.log.debug({ err: e }, '[feed] 后台刷新失败');
      });
  }, REFRESH_DELAY_MS);
}
/** 带筛选时走本地库：与 /api/videos 同口径，但只服务下拉续页 */
export function localPage(database, { cat, page, size, offset, sort, year, area, keyword }) {
  const where = ["v.status = 'published'", 'v.rep = 1'];
  const params = [];
  const hide = hideDisabledSql(disabledCategoryIds(database), 'v.category_id');
  if (hide.sql) where.push(hide.sql.replace(/^\s*AND\s+/i, ''));
  if (hide.params.length) params.push(...hide.params);
  if (cat) {
    const ids = categorySubtreeIds(database, cat.id);
    if (!ids.length) return { items: [], total: 0 };
    where.push(`v.category_id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (year) { where.push('v.year = ?'); params.push(Number.parseInt(year, 10) || 0); }
  if (area) {
    where.push('v.id IN (SELECT video_id FROM video_areas WHERE area = ?)');
    params.push(normalizeRegion(area) || area);
  }
  if (keyword) {
    where.push('(v.title LIKE ? OR v.actors LIKE ? OR v.director LIKE ?)');
    const k = `%${keyword}%`;
    params.push(k, k, k);
  }
  const whereSql = where.join(' AND ');
  const orderBy = {
    hot: 'v.views DESC, v.updated_at DESC',
    rating: 'v.rating DESC, v.updated_at DESC',
    year: 'v.year DESC, v.updated_at DESC',
    latest: 'v.updated_at DESC',
  }[sort] || 'v.updated_at DESC';
  const total = database.prepare(`SELECT COUNT(*) AS n FROM videos v WHERE ${whereSql}`).get(...params).n;
  const rows = database
    .prepare(
      `SELECT ${CARD_FIELDS} FROM videos v LEFT JOIN categories c ON c.id = v.category_id
       WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    )
    .all(...params, size, offset)
    .map(mapCard);
  return { items: rows, total };
}
