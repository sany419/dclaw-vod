import { getDb } from '../db/index.js';
import { ok, notFound, parsePaging } from '../lib/http.js';
import { normTitleKey, pickVariant } from '../lib/titlekey.js';
import { cached } from '../lib/cache.js';
import { disabledCategoryIds, hideDisabledSql } from '../lib/catstate.js';
import { normalizeRegion, regionText, REGION_ORDER } from '../lib/regions.js';
import { proxied } from '../lib/image.js';
import { looksLikePinyin, pinyinHits } from '../lib/pinyin.js';
import { primarySource, blockedSource } from '../lib/primary.js';
import { ftsMatchParam } from '../lib/fts.js';

/** 列表卡片需要的字段，避免把 extra/description 带出去 */
const CARD_FIELDS = `
  v.id, v.title, v.sub_title AS subTitle, v.year, v.remarks, v.rating,
  v.poster, v.backdrop, v.views, v.updated_at, v.area,
  v.is_recommend AS isRecommend, v.is_slider AS isSlider,
  v.category_id AS categoryId, c.name AS categoryName, c.slug AS categorySlug`;

/* 外链海报统一走本地代理的实现已抽到 lib/image.js，供 history/play 等路由复用。 */

/**
 * 按上游给的片名反查本地影片，返回本站卡片。
 *
 * <p>命中的按上游的顺序走（上游是按相关度排的，首字母查询尤其依赖这个顺序）；
 * 命不上的直接丢掉 —— 免得出现「点进去是空详情」的片。
 *
 * <p>title_key 上有索引 idx_videos_titlekey，61628 条影片全部有值，查询很快。
 */
function localItemsByNames(database, hits, hide) {
  if (!hits || !hits.length) return [];
  const keys = [...new Set(hits.map((h) => normTitleKey(h.name)).filter(Boolean))];
  if (!keys.length) return [];

  const rows = database
    .prepare(
      `SELECT ${CARD_FIELDS}, v.title_key AS titleKey
       FROM videos v LEFT JOIN categories c ON c.id = v.category_id
       WHERE v.status = 'published' AND v.rep = 1
         AND v.title_key IN (${keys.map(() => '?').join(',')})${hide.sql}`,
    )
    .all(...keys, ...hide.params);

  const byKey = new Map();
  for (const r of rows) {
    const k = r.titleKey || normTitleKey(r.title);
    if (k && !byKey.has(k)) byKey.set(k, r);
  }

  const out = [];
  const seen = new Set();
  for (const h of hits) {
    const r = byKey.get(normTitleKey(h.name));
    if (!r || seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(mapCard(r));
  }
  return out;
}

function mapCard(row) {
  return {
    ...row,
    isRecommend: !!row.isRecommend,
    isSlider: !!row.isSlider,
    // 源站 area 是自由填的，可能出现「美国 / 澳大利亚 / 加拿」「叙利亚 Syria」这类脏值，
    // 展示前统一归一成标准国名（分组仍走 video_areas 索引）
    area: regionText(row.area),
    poster: proxied(row.poster, row.title, row.year),
    backdrop: proxied(row.backdrop || row.poster || '', row.title, row.year),
  };
}

/** 逗号分隔的多值字段（tags / actors / director）→ 数组。
 *  源站格式不统一：有中文逗号、顿号、竖线，也有少量存成 JSON 数组的。 */
function splitList(v) {
  if (!v) return [];
  const raw = String(v).trim();
  if (!raw) return [];
  if (raw[0] === '[') {
    try {
      const a = JSON.parse(raw);
      if (Array.isArray(a)) return a.map((x) => String(x).trim()).filter(Boolean);
    } catch {}
  }
  return raw
    .split(/[,，、|/]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** 解析分类参数：支持 slug 或 id；带子分类一并匹配 */
function resolveCategory(db, raw) {
  if (!raw) return null;
  const asId = Number.parseInt(raw, 10);
  const row = Number.isFinite(asId) && String(asId) === String(raw).trim()
    ? db.prepare('SELECT * FROM categories WHERE id = ?').get(asId)
    : db.prepare('SELECT * FROM categories WHERE slug = ?').get(String(raw));
  if (!row) return null;
  const children = db
    .prepare('SELECT id FROM categories WHERE parent_id = ?')
    .all(row.id)
    .map((r) => r.id);
  return { ...row, ids: [row.id, ...children] };
}

export default async function publicRoutes(app) {
  const db = () => getDb();

  // ── 首页聚合：轮播 + 推荐 + 各分类最新 ──────────────
  // 首页聚合结果缓存：这段要跑十几次全表窗口函数（标题去重），实测 1~2.5 秒；
  // 采集是定时的，内容不会秒变，缓存 5 分钟对体验没有影响。?fresh=1 可强制重算。
  app.get('/home', async (request) =>
    ok(
      cached(
        'home:v3',
        request.query.fresh ? 0 : Number(process.env.HOME_CACHE_MS || 300000),
        () => {
          const database = db();

    // 被禁用的分类（含其子孙）在前台完全隐藏：轮播、推荐、最新、分区、列表、搜索都不出现
    const hideIds = disabledCategoryIds(database);
    const hide = hideDisabledSql(hideIds);
    const hideSet = new Set(hideIds);

    // 推荐 / 最新 / 热播 / 最热都按标题归并：同一部片的「国语版」「原声版」不重复占位。
    // 去重靠物化的 videos.rep（代表行标记）：以前每个区块都要跑一次
    // ROW_NUMBER() 窗口函数（首页 8 个区块 = 扫 8 遍全表，冷启动 4.9 秒），
    // 现在退化成索引扫描。
    const dedupSql = (where) => `
      SELECT ${CARD_FIELDS} FROM videos v
      LEFT JOIN categories c ON c.id = v.category_id
      WHERE ${where} AND v.rep = 1`;

    // 轮播：优先后台手动标记 is_slider=1 的影片
    let slider = database
      .prepare(
        `SELECT ${CARD_FIELDS} FROM videos v LEFT JOIN categories c ON c.id = v.category_id
         WHERE v.status = 'published' AND v.is_slider = 1${hide.sql}
         ORDER BY v.updated_at DESC LIMIT 8`,
      )
      .all(...hide.params)
      .map(mapCard);

    // 一个都没标记时给「有资格」的兜底。门槛：源站给了 backdrop 宽幅图、代表行、非生活类、
    // 评分落在正常区间（排除源站模板默认的 10 分与未评分），且**绝不含成人内容**
    // （🔞 子树 + 福利 / 伦理片 / 擦边短剧）——轮播是门面，不能拿这类片当大图。
    if (!slider.length) {
      const adultIds = [
        ...new Set([
          ...database
            .prepare(
              `WITH RECURSIVE t(id) AS (
                 SELECT id FROM categories WHERE id IN (210, 233)
                 UNION ALL SELECT c.id FROM categories c JOIN t ON c.parent_id = t.id)
               SELECT id FROM t`,
            )
            .all()
            .map((r) => r.id),
          ...database
            .prepare("SELECT id FROM categories WHERE name IN ('福利','伦理片','擦边短剧','三级伦理')")
            .all()
            .map((r) => r.id),
        ]),
      ];
      const adultSql = adultIds.length
        ? ` AND v.category_id NOT IN (${adultIds.map(() => '?').join(',')})`
        : '';
      slider = database
        .prepare(
          `SELECT ${CARD_FIELDS} FROM videos v LEFT JOIN categories c ON c.id = v.category_id
           WHERE v.status = 'published' AND v.rep = 1
             AND IFNULL(v.backdrop,'') <> '' AND IFNULL(v.poster,'') <> ''
             AND v.rating > 0 AND v.rating < 9.95
             AND IFNULL(c.name,'') NOT IN ('生活')${adultSql}${hide.sql}
           ORDER BY v.rating DESC, v.updated_at DESC LIMIT 6`,
        )
        .all(...adultIds, ...hide.params)
        .map(mapCard);
    }

    let recommend = database
      .prepare(
        `${dedupSql("v.status = 'published' AND v.is_recommend = 1 AND IFNULL(c.name,'') NOT IN ('生活')" + hide.sql)}
         ORDER BY (IFNULL(v.poster,'') <> '') DESC, v.rating DESC, v.updated_at DESC LIMIT 18`,
      )
      .all(...hide.params)
      .map(mapCard);
    // 没有人工推荐位时退化为「有海报优先 + 高分优先」；并屏蔽生活类（多为无海报的杂项资源）
    if (!recommend.length) {
      recommend = database
        .prepare(
          `${dedupSql("v.status = 'published' AND v.rating > 0 AND IFNULL(c.name,'') NOT IN ('生活')" + hide.sql)}
           ORDER BY (IFNULL(v.poster,'') <> '') DESC, v.rating DESC, v.views DESC, v.updated_at DESC LIMIT 18`,
        )
        .all(...hide.params)
        .map(mapCard);
    }

    // 正在热播：近 30 天有更新的片子，「更新至第 N 集」的连载剧优先，再按更新时间倒序
    let nowPlaying = database
      .prepare(
        `${dedupSql("v.status = 'published' AND v.updated_at > datetime('now','localtime','-30 day')" + hide.sql)}
         ORDER BY (v.remarks LIKE '%更新%') DESC, v.updated_at DESC, v.rating DESC LIMIT 18`,
      )
      .all(...hide.params)
      .map(mapCard);
    if (!nowPlaying.length) nowPlaying = recommend.slice(0, 18);

    // 最热：按播放量排，播放量为 0 的绝大多数用评分兜底；同样屏蔽生活类杂项
    let hot = database
      .prepare(
        `${dedupSql("v.status = 'published' AND IFNULL(c.name,'') NOT IN ('生活')" + hide.sql)}
         ORDER BY v.views DESC, v.rating DESC, v.updated_at DESC LIMIT 18`,
      )
      .all(...hide.params)
      .map(mapCard);
    if (!hot.length) hot = recommend.slice(0, 18);

    // 最新：按更新时间倒序；同样屏蔽生活类（多为无海报的杂项资源，混在影视流里很脏）
    const latest = database
      .prepare(
        `${dedupSql("v.status = 'published' AND IFNULL(c.name,'') NOT IN ('生活')" + hide.sql)}
         ORDER BY v.updated_at DESC LIMIT 24`,
      )
      .all(...hide.params)
      .map(mapCard);

    const topCats = database
      .prepare(
        `SELECT id, name, slug FROM categories
         WHERE parent_id IS NULL AND show_on_home = 1 AND disabled = 0 ORDER BY sort ASC, id ASC LIMIT 8`,
      )
      .all();

    // 一次性算出每个分类的影片数（已发布、代表行），避免每个分区各跑一条 COUNT
    // （旧的逐分区 COUNT 要扫全表已发布代表行，8 个分区 × 8 次 = 冷首页 ~0.9s 的主因）
    const countByCat = database
      .prepare(
        `SELECT v.category_id AS cid, COUNT(*) AS n FROM videos v
         WHERE v.status = 'published' AND v.rep = 1${hide.sql}
         GROUP BY v.category_id`,
      )
      .all(...hide.params)
      .reduce((m, r) => { m[r.cid] = r.n; return m; }, {});

    const sections = topCats.map((cat) => {
      const childIds = database
        .prepare('SELECT id FROM categories WHERE parent_id = ?')
        .all(cat.id)
        .map((r) => r.id)
        .filter((id) => !hideSet.has(id));
      const ids = [cat.id, ...childIds].filter((id) => !hideSet.has(id));
      if (!ids.length) return { category: { ...cat, count: 0 }, items: [] };
      const placeholders = ids.map(() => '?').join(',');
      const items = database
        .prepare(
          `${dedupSql(`v.status = 'published' AND v.category_id IN (${placeholders})`)}
           ORDER BY v.updated_at DESC LIMIT 12`,
        )
        .all(...ids)
        .map(mapCard);
      const count = ids.reduce((sum, id) => sum + (countByCat[id] || 0), 0);
      return { category: { ...cat, count }, items };
    }).filter((s) => s.items.length > 0);

          return { slider, recommend, nowPlaying, hot, latest, sections };
        },
      ),
    ),
  );

  // ── 分类树 ─────────────────────────────────────────
  // 以前是「每个分类跑一次全表 COUNT(DISTINCT)」，40 多个分类要 1.5 秒，而这段数据只在
  // 采集/后台改分类时才变，所以改成两趟 GROUP BY 一次算完 + 5 分钟缓存（改分类时清）。
  app.get('/categories', async () =>
    ok(
      cached('categories:v1', Number(process.env.CAT_CACHE_MS || 300000), () => {
        const database = db();
        const hideSet = new Set(disabledCategoryIds(database));
        const hideList = [...hideSet];
        const hideSql = hideList.length
          ? ` AND v.category_id NOT IN (${hideList.map(() => '?').join(',')})`
          : '';
        const all = database
          .prepare(
            'SELECT id, name, slug, parent_id AS parentId, sort, icon FROM categories ORDER BY sort ASC, id ASC',
          )
          .all()
          // 被禁用的分类（含子孙）不给前台，分类入口里直接看不到
          .filter((c) => !hideSet.has(c.id));

        // 单分类去重片数（同一部片多个采集源只算一部）
        const byCat = new Map(
          database
            .prepare(
              `SELECT category_id AS cid, COUNT(*) AS n
                 FROM videos WHERE status = 'published' AND rep = 1 GROUP BY category_id`,
            )
            .all()
            .map((r) => [r.cid, r.n]),
        );

        // 顶级分类 = 自身 + 全部子分类，合并后仍要按标题去重（同片可能跨子类），用 root 归组算
        const byRoot = new Map(
          database
            .prepare(
              `SELECT COALESCE(c.parent_id, c.id) AS rid, COUNT(*) AS n
                 FROM videos v JOIN categories c ON c.id = v.category_id
                WHERE v.status = 'published' AND v.rep = 1${hideSql}
                GROUP BY rid`,
            )
            .all(...hideList)
            .map((r) => [r.rid, r.n]),
        );

        return all
          .filter((c) => c.parentId === null)
          .map((t) => {
            const children = all
              .filter((c) => c.parentId === t.id)
              .map((c) => ({ ...c, count: byCat.get(c.id) || 0 }));
            return { ...t, count: byRoot.get(t.id) || 0, children };
          });
      }),
    ),
  );

  // ── 榜单 ───────────────────────────────────────────
  // 同一部片在多个采集源里各有一条记录，先按标题归并，再按维度排序。
  // 两个坑：
  //  1) 库里的 rating 大量是源站模板默认值（很多片正好 10 分、9 分），
  //     直接按评分排会把烂片顶到榜首 → 只统计 9.95 分以下的版本，且要求至少两条评分。
  //  2) views 只有个位数（只有打开详情页才 +1），不能当热度用 →
  //     改用「收录源数」（多少个源同时有这部片），这是唯一没被模板污染的指标。
  const RANK_TTL = Number(process.env.RANK_CACHE_MS || 600000);
  const RANK_MAX_YEAR = new Date().getFullYear() + 1;
  const RANK_TYPES = ['hot', 'rating', 'new', 'update'];

  /** 全部标题分组的聚合结果（按标题归并后的源数 / 评分 / 年份 / 最近更新）。
   *  一次算完缓存 10 分钟，几个榜单和分类标签页都复用这一份。 */
  function rankGroups(database) {
    return cached('rank:groups:v2', RANK_TTL, () => {
      const hide = hideDisabledSql(disabledCategoryIds(database));
      return database
        .prepare(
          `SELECT COALESCE(v.title_key, v.title) AS k,
                  COUNT(DISTINCT v.source_id) AS srcs,
                  AVG(CASE WHEN v.rating > 0 AND v.rating < 9.95 THEN v.rating END) AS avg,
                  COUNT(CASE WHEN v.rating > 0 AND v.rating < 9.95 THEN 1 END) AS rated,
                  MAX(CASE WHEN v.year BETWEEN 1900 AND ${RANK_MAX_YEAR} THEN v.year END) AS maxYear,
                  MAX(v.updated_at) AS lastUpd,
                  MAX(COALESCE(c.parent_id, c.id)) AS rootId,
                  MAX(CASE WHEN v.remarks LIKE '%集%' THEN 1 ELSE 0 END) AS episodic
           FROM videos v LEFT JOIN categories c ON c.id = v.category_id
           WHERE v.status = 'published'${hide.sql}
           GROUP BY k`,
        )
        .all(...hide.params);
    });
  }

  app.get('/rank', async (request) => {
    const database = db();
    const type = RANK_TYPES.includes(request.query.type) ? request.query.type : 'hot';
    const limit = Math.min(50, Math.max(3, Number.parseInt(request.query.limit, 10) || 30));
    // 滚动加载口径：传了 page/size 才分页；不传时保持老口径（返回前 limit 条），
    // 兼容首页 /home 聚合、预热 warmRank 以及任何老客户端。
    const paged = request.query.page != null || request.query.size != null;
    const page = Math.max(1, Number.parseInt(request.query.page, 10) || 1);
    const size = Math.min(50, Math.max(3, Number.parseInt(request.query.size, 10) || limit));
    const need = paged ? page * size : limit;
    const cat = resolveCategory(database, request.query.cat);
    // resolveCategory 返回的是 SELECT * 的原始行，字段是 parent_id
    const rootId = cat ? (cat.parent_id == null ? cat.id : cat.parent_id) : 0;

    const desc = (a, b) => String(b || '').localeCompare(String(a || ''));

    const cmp = {
      // 热播：同时收录的源越多 = 越热门；同分看最近更新
      hot: (a, b) => b.srcs - a.srcs || desc(a.lastUpd, b.lastUpd),
      rating: (a, b) => b.avg - a.avg || b.srcs - a.srcs,
      new: (a, b) => b.maxYear - a.maxYear || desc(a.lastUpd, b.lastUpd) || b.srcs - a.srcs,
      update: (a, b) => desc(a.lastUpd, b.lastUpd) || b.srcs - a.srcs,
    }[type];

    // 分页时要能排到本页末尾：候选按本页需求放大（4 倍余量抵消「无代表行」的分组），
    // 上限 600 防止 IN 查询参数过多；老调用维持原来的 limit*4 / 200。
    const cap = paged ? Math.min(600, Math.max(200, need * 4)) : Math.min(limit * 4, 200);

    // 过滤 + 排序结果按 (类型, 分类根) 缓存 10 分钟：~1500 个分组用 localeCompare 排序
    // 每次请求要 30~60ms，而 rankGroups 本来就是 10 分钟缓存，排序结果同理可缓存。
    // 缓存的是「已排序全量」，每个请求自行 slice(0, cap)，候选口径与直接排序完全一致。
    const picked = cached(`rank:sorted:v1:${type}:${rootId}`, RANK_TTL, () => {
      let list = rankGroups(database).slice(); // slice：避免 sort 原地改到 rankGroups 的缓存数组
      if (rootId) list = list.filter((g) => g.rootId === rootId);
      if (type === 'rating') list = list.filter((g) => g.avg != null && g.rated >= 2);
      if (type === 'new') list = list.filter((g) => g.maxYear != null);
      // 追更榜只放连载剧（备注里有「第 N 集」的），电影类点进来就是空，属于正常
      if (type === 'update') list = list.filter((g) => g.episodic);
      return list.sort(cmp);
    }).slice(0, cap);
    if (!picked.length)
      return ok({ type, cat: rootId, items: [], page: paged ? page : 1,
        size: paged ? size : limit, total: 0, hasMore: false, pages: 1 });

    const hide = hideDisabledSql(disabledCategoryIds(database));
    // 取每个标题的代表行：优先有海报的，其次标题最短最干净的（「钢铁侠」而不是「钢铁侠国语」）。
    // 整批 title_key IN (…) 一次捞出全部候选代表行（走 idx_videos_titlekey），再在内存里按
    // （有海报 > 无海报、标题更短、更新更新）挑每组的代表行——比逐条 SELECT 快一个数量级
    // （原 200 次等值查询约 220ms/次请求，现单条 IN 查询约 5ms）。
    const keys = [...new Set(picked.map((g) => g.k))];
    const pickedRows = keys.length
      ? database
          .prepare(
            `SELECT v.title_key AS titleKey, ${CARD_FIELDS}, v.area AS area
             FROM videos v LEFT JOIN categories c ON c.id = v.category_id
             WHERE v.status = 'published' AND v.title_key IN (${keys.map(() => '?').join(',')})${hide.sql}`,
          )
          .all(...keys, ...hide.params)
      : [];
    const byKey = new Map();
    for (const row of pickedRows) {
      const arr = byKey.get(row.titleKey) || [];
      arr.push(row);
      byKey.set(row.titleKey, arr);
    }
    const best = new Map();
    for (const g of picked) {
      const arr = byKey.get(g.k);
      if (!arr || !arr.length) continue;
      arr.sort(
        (a, b) =>
          (b.poster !== '' ? 1 : 0) - (a.poster !== '' ? 1 : 0) ||
          a.title.length - b.title.length ||
          String(b.updated_at || '').localeCompare(String(a.updated_at || '')),
      );
      best.set(g.k, arr[0]);
    }

    // 一次生成完整排名（rank 即全局名次），再按页切片；
    // 不再在 limit 处 break，否则翻到第 2 页就没有候选了。
    const items = [];
    for (const g of picked) {
      const row = best.get(g.k);
      if (!row) continue;
      items.push({
        ...mapCard(row),
        rank: items.length + 1,
        sources: g.srcs,
        score: g.avg != null ? Math.round(g.avg * 10) / 10 : 0,
      });
    }
    const total = items.length;
    const offset = paged ? (page - 1) * size : 0;
    const slice = items.slice(offset, paged ? offset + size : limit);
    // 收口只看「本页切片之后还有没有条目」，越界空页自然 hasMore=false
    const hasMore = paged && offset + slice.length < total;
    const pages = total ? Math.ceil(total / size) : 1;
    return ok({ type, cat: rootId, items: slice,
      page: paged ? page : 1, size: paged ? size : limit,
      total, hasMore, pages });
  });

  // ── 影片列表 ───────────────────────────────────────
  // 缓存 30 秒：这个接口没有去重窗口函数，单次约 45ms，但每次翻页/切排序/筛选都现算，
  // 而且采集在后台持续写库，现算会平白增加 DB 压力。内容按采集节奏变化，30 秒延迟无感。
  app.get('/videos', async (request) =>
    cached(
      'videos:' + JSON.stringify(request.query),
      Number(process.env.VIDEOS_CACHE_MS || 30000),
      () => {
    const database = db();
    const { page, size, offset } = parsePaging(request.query, { defaultSize: 24 });
    const { category, sort = 'latest', year, area, keyword, tag, person } = request.query;

    const where = ["v.status = 'published'"];
    const params = [];

    // 被禁用的分类不出现在任何列表里（连它下面的子分类也一起隐藏）
    const hide = hideDisabledSql(disabledCategoryIds(database));
    if (hide.sql) {
      where.push(hide.sql.replace(/^\s*AND\s+/i, ''));
      params.push(...hide.params);
    }

    const cat = resolveCategory(database, category);
    if (category && !cat) return ok({ items: [], total: 0, page, size });
    if (cat) {
      where.push(`v.category_id IN (${cat.ids.map(() => '?').join(',')})`);
      params.push(...cat.ids);
    }
    if (year) {
      where.push('v.year = ?');
      params.push(Number.parseInt(year, 10));
    }
    // 地区走 video_areas 索引表：area 是自由文本（「英国,美国」「大陆」），
    // 这里先归一成主地区名再等值查，合拍片两边都能筛到
    if (area) {
      const region = normalizeRegion(area) || String(area).trim();
      where.push('v.id IN (SELECT video_id FROM video_areas WHERE area = ?)');
      params.push(region);
    }
    if (keyword) {
      // ≥3 字走 FTS5 全文索引（trigram 支持中文子串），短词退回 LIKE 全表扫
      const fts = ftsMatchParam(keyword);
      if (fts) {
        where.push('v.id IN (SELECT rowid FROM videos_fts WHERE videos_fts MATCH ?)');
        params.push(fts);
      } else {
        where.push('(v.title LIKE ? OR v.actors LIKE ? OR v.director LIKE ?)');
        const like = `%${keyword}%`;
        params.push(like, like, like);
      }
    }
    // 标签 / 影人走索引表：逗号串 LIKE 是全表扫描（5 万行 650ms，还会卡住事件循环）
    // 索引里的标签/人名是去掉空格存的（源站有「汤姆 汉克斯」这种），查询也要同样处理
    if (tag) {
      where.push('v.id IN (SELECT video_id FROM video_tags WHERE tag = ?)');
      params.push(String(tag).replace(/\s+/g, ''));
    }
    if (person) {
      where.push('v.id IN (SELECT video_id FROM video_people WHERE name = ?)');
      params.push(String(person).replace(/\s+/g, ''));
    }

    const orderBy =
      {
        hot: 'v.views DESC, v.updated_at DESC',
        rating: 'v.rating DESC, v.updated_at DESC',
        latest: 'v.updated_at DESC',
        year: 'v.year DESC, v.updated_at DESC',
      }[sort] || 'v.updated_at DESC';

    // 默认就按「同片」合并（一组只显示代表行）。以前要客户端显式带 dedupe=1，
    // 任何漏传参数的端（或以后新加的端）都会把 9 个源的同片各显示一张卡。
    // 只有显式 dedupe=0 / false 才退回「每条源记录一行」的原始列表。
    const dedupe = request.query.dedupe !== '0' && request.query.dedupe !== 'false';
    const whereSql = where.join(' AND ');

    // 按标题去重：多源采集的同一影片只展示一条；总数与分页基于去重后的标题数。
    // 去重靠物化的 videos.rep（代表行标记，见 lib/representative.js）：
    // 同一标题组只有一条 rep=1。查询就是普通索引扫描——电影分类 39,904 条记录
    // 从「窗口函数全扫 2 万个分组」的 1.95 秒降到 29 毫秒。
    if (dedupe) {
      const total = database
        .prepare(`SELECT COUNT(*) AS n FROM videos v WHERE ${whereSql} AND v.rep = 1`)
        .get(...params).n;
      const items = database
        .prepare(
          `SELECT ${CARD_FIELDS} FROM videos v LEFT JOIN categories c ON c.id = v.category_id
           WHERE ${whereSql} AND v.rep = 1 ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
        )
        .all(...params, size, offset)
        .map(mapCard);
      return ok({ items, total, page, size, pages: Math.ceil(total / size), dedupe: true });
    }

    const total = database
      .prepare(`SELECT COUNT(*) AS n FROM videos v WHERE ${whereSql}`)
      .get(...params).n;

    const items = database
      .prepare(
        `SELECT ${CARD_FIELDS} FROM videos v LEFT JOIN categories c ON c.id = v.category_id
         WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      )
      .all(...params, size, offset)
      .map(mapCard);

    // dedupe 恒有（原来只有 ?dedupe=1 分支才有，客户端字段集会随参数变化）
    return ok({ items, total, page, size, pages: Math.ceil(total / size), dedupe: false });
      },
    ),
  );

  // ── 筛选项：当前分类下真实存在的地区 / 年份 ─────────
  // 前端不再写死一份「中国/美国/韩国…」的列表——写死会出现选了没结果的空筛选，
  // 也会把「中国香港」误并进「中国」。这里按实际数据给出候选，并按数量排序。
  app.get('/facets', async (request) => {
    const database = db();
    const cat = resolveCategory(database, request.query.category);
    if (request.query.category && !cat) return ok({ areas: [], years: [] });
    const key = 'facets:' + (cat ? cat.ids.join(',') : 'all');
    return ok(
      cached(key, 300000, () => {
        const where = ["v.status = 'published'"];
        const params = [];
        const hide = hideDisabledSql(disabledCategoryIds(database));
        if (hide.sql) {
          where.push(hide.sql.replace(/^\s*AND\s+/i, ''));
          params.push(...hide.params);
        }
        if (cat) {
          where.push(`v.category_id IN (${cat.ids.map(() => '?').join(',')})`);
          params.push(...cat.ids);
        }
        const whereSql = where.join(' AND ');
        // 地区按固定顺序排（中国地区在前），不要按数量排 —— 数量会随采集变，
        // 筛选栏的顺序跟着跳体验很差。
        // 只返回已归类的大类：源站还有一些没归一的零碎值（语种名、说明文字），
        // 放进筛选栏只会让人无从下手。
        const orderCases = REGION_ORDER.map((r, i) => `WHEN '${r}' THEN ${i}`).join(' ');
        const inList = REGION_ORDER.map((r) => `'${r}'`).join(',');
        const areas = database
          .prepare(
            `SELECT a.area AS v, COUNT(DISTINCT a.video_id) AS n
             FROM video_areas a JOIN videos v ON v.id = a.video_id
             WHERE ${whereSql} AND a.area IN (${inList})
             GROUP BY a.area
             ORDER BY CASE a.area ${orderCases} ELSE 99 END, n DESC
             LIMIT 24`,
          )
          .all(...params);
        // 源站有 20218、2027 这种脏年份，夹到当前年
        const maxYear = new Date().getFullYear();
        const years = database
          .prepare(
            `SELECT v.year AS v, COUNT(*) AS n FROM videos v
             WHERE ${whereSql} AND v.year BETWEEN 1900 AND ${maxYear}
             GROUP BY v.year ORDER BY v.year DESC LIMIT 14`,
          )
          .all(...params);
        return { areas, years };
      }),
    );
  });

  // ── 搜索（标题 / 演员 / 导演）──────────────────────
  app.get('/search', async (request) => {
    const database = db();
    const q = String(request.query.q || '').trim();
    const { page, size, offset } = parsePaging(request.query, { defaultSize: 24 });
    // 空关键词也返回完整字段集（原来缺 dedupe/pinyin，客户端统一解析会拿到 undefined）
    if (!q) return ok({ items: [], total: 0, page, size, pages: 0, q, dedupe: true, pinyin: false });

    const hide = hideDisabledSql(disabledCategoryIds(database));

    // 拼音首字母（电视端字母键盘敲出来的 LLDQ 之类）：
    // 本地表没有拼音列，LIKE 查不到，只能转上游支持拼音的片源站，
    // 拿片名再反查回本站影片。
    let pinyinItems = [];
    if (looksLikePinyin(q)) {
      try {
        pinyinItems = localItemsByNames(database, await pinyinHits(q), hide);
      } catch {
        pinyinItems = [];
      }
    }

    // ≥3 字走 FTS5 全文索引，避免 LIKE '%kw%' 全表扫描卡事件循环；短词退回 LIKE
    const fts = ftsMatchParam(q);
    let where, params;
    if (fts) {
      where =
        "v.status = 'published' AND v.id IN (SELECT rowid FROM videos_fts WHERE videos_fts MATCH ?)" +
        hide.sql;
      params = [fts, ...hide.params];
    } else {
      const like = `%${q}%`;
      where =
        "v.status = 'published' AND (v.title LIKE ? OR v.sub_title LIKE ? OR v.actors LIKE ? OR v.director LIKE ?)" +
        hide.sql;
      params = [like, like, like, like, ...hide.params];
    }

    // 与 /videos 一致：默认按同片合并，显式 dedupe=0 才看全部源记录
    const dedupe = request.query.dedupe !== '0' && request.query.dedupe !== 'false';
    // 同 /videos：靠物化的 rep 标记去重，不再现算窗口函数
    const repClause = dedupe ? ' AND v.rep = 1' : '';

    const total = database
      .prepare(`SELECT COUNT(*) AS n FROM videos v WHERE ${where}${repClause}`)
      .get(...params).n;

    const likeItems = database
      .prepare(
        `SELECT ${CARD_FIELDS} FROM videos v LEFT JOIN categories c ON c.id = v.category_id
         WHERE ${where}${repClause}
         ORDER BY (CASE WHEN v.title LIKE ? THEN 0 ELSE 1 END), v.views DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, `${q}%`, size, offset)
      .map(mapCard);

    // 拼音结果排前面（用户就是冲它敲的），后面接 LIKE 命中
    const items = [...pinyinItems, ...likeItems].slice(0, size);
    const all = pinyinItems.length + total;
    return ok({
      items,
      total: all,
      page,
      size,
      pages: Math.ceil(all / size),
      q,
      dedupe,
      pinyin: pinyinItems.length > 0,
    });
  });

  // 跨采集源聚合：把同一部片在各采集源的线路收集成可切换列表。
  // 主源永远排在最前且线路完整；其余源按配音版本轮流取样（每条源限 2 条线路，最多 12 个源），
  // 既能「换源」又不至于把面板撑爆。被合规规则屏蔽的成人源不会出现。
  function collectVideoSources(database, id, primary) {
    const v = database
      .prepare(
        "SELECT title, title_key AS titleKey, source_id AS sourceId FROM videos WHERE id = ? AND status = 'published'",
      )
      .get(id);
    if (!v) return [];
    const primaryId = primary?.id || 0;
    const key = v.titleKey || normTitleKey(v.title);

    const loadLines = (vid) => {
      const lines = database
        .prepare('SELECT id, flag, name, sort FROM play_lines WHERE video_id = ? ORDER BY sort ASC, id ASC')
        .all(vid);
      const eps = database
        .prepare(
          `SELECT id, line_id AS lineId, name, url, sort
           FROM episodes WHERE line_id IN (SELECT id FROM play_lines WHERE video_id = ?)
           ORDER BY sort ASC, id ASC`,
        )
        .all(vid);
      return lines.map((l) => ({ ...l, episodes: eps.filter((e) => e.lineId === l.id) }));
    };
    const withVariant = (lines, title) => lines.map((l) => ({ ...l, variant: pickVariant(title) }));
    const srcInfo = (sid) => {
      if (!sid) return { name: '本站', latencyMs: -1, missing: false };
      const r = database.prepare('SELECT name, latency_ms AS latencyMs FROM sources WHERE id = ?').get(sid);
      // 采集源已被删除但影片还引用着它的 source_id（库里实测有 12 个孤儿），
      // 原来会显示成「源4」这种无意义名字；统一标成「本站收录」并给出 missing 标记。
      if (!r) return { name: '本站收录', latencyMs: -1, missing: true };
      return {
        name: r.name || '本站收录',
        latencyMs: Number.isFinite(r.latencyMs) ? r.latencyMs : -1,
        missing: false,
      };
    };
    const mk = (videoId, sid, lines, title) => {
      const info = srcInfo(sid);
      return {
        videoId,
        sourceId: sid || 0,
        sourceName: info.name,
        latencyMs: info.latencyMs,
        isPrimary: primaryId > 0 && sid === primaryId,
        sourceMissing: info.missing,
        playLines: withVariant(lines, title),
      };
    };

    const sources = [];
    const seen = new Set();
    const push = (s) => {
      const k = `${s.sourceId}:${s.videoId}`;
      if (seen.has(k)) return;
      seen.add(k);
      // 内容合规：成人站点不得出现在任何客户端的换源列表
      if (!blockedSource(s.sourceName)) sources.push(s);
    };

    // 1) 主源优先（线路完整，不被 2 条上限截断）
    if (primaryId) {
      const pv = database
        .prepare(
          `SELECT id FROM videos
           WHERE title_key = ? AND source_id = ? AND status = 'published'
           ORDER BY updated_at DESC, id ASC LIMIT 1`,
        )
        .get(key, primaryId);
      if (pv) push(mk(pv.id, primaryId, loadLines(pv.id), v.title));
    }
    // 2) 当前片自身来源
    if (v.sourceId) push(mk(id, v.sourceId, loadLines(id), v.title));
    // 3) 其它来源（限 2 条线路 / 源，最多 12 个源，按配音版本轮流取样）
    const PER_VARIANT = 3;
    const MAX_SOURCES = 12;
    const grouped = new Map();
    const others = database
      .prepare(
        `SELECT id, source_id, title FROM videos
         WHERE title_key = ? AND id <> ? AND status = 'published'
         ORDER BY updated_at DESC, LENGTH(title) ASC LIMIT 40`,
      )
      .all(key, id);
    for (const o of others) {
      // 单个源可能贡献好几条线路，选源栏会被撑爆：每个源最多留 2 条
      const lines = loadLines(o.id).slice(0, 2);
      if (!lines.length) continue;
      const variant = pickVariant(o.title);
      if (!grouped.has(variant)) grouped.set(variant, []);
      grouped.get(variant).push({ o, lines });
    }
    const lists = [...grouped.values()];
    const picked = [];
    // 第一轮按版本轮流取，保证「国语 / 原声 / 粤语」都能进切换栏
    for (let round = 0; round < PER_VARIANT; round += 1) {
      for (const arr of lists) {
        if (picked.length >= MAX_SOURCES) break;
        if (arr[round]) picked.push(arr[round]);
      }
    }
    // 剩余名额按顺序补满：绝大多数片只有一个版本，不补的话永远只用前 3 个源
    if (picked.length < MAX_SOURCES) {
      const chosen = new Set(picked.map((p) => p.o.id));
      for (const arr of lists) {
        for (const item of arr) {
          if (picked.length >= MAX_SOURCES) break;
          if (chosen.has(item.o.id)) continue;
          picked.push(item);
          chosen.add(item.o.id);
        }
      }
    }
    for (const { o, lines } of picked) push(mk(o.id, o.source_id, lines, o.title));

    // 主源永远排第一：打开视频直接播它，其余仅供人工切换（不再自动优选）
    sources.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
    return sources;
  }

  // ── 影片详情（含线路与集数）────────────────────────
  app.get('/videos/:id', async (request) => {
    const database = db();
    const id = Number.parseInt(request.params.id, 10);
    if (!Number.isFinite(id)) throw notFound('影片不存在');

    const v = database
      .prepare(
        `SELECT v.*, c.name AS categoryName, c.slug AS categorySlug
         FROM videos v LEFT JOIN categories c ON c.id = v.category_id
         WHERE v.id = ? AND v.status = 'published'`,
      )
      .get(id);
    if (!v) throw notFound('影片不存在或已下架');

    database.prepare('UPDATE videos SET views = views + 1 WHERE id = ?').run(id);

    // ── 跨采集源聚合：打开视频即加载全部可用源，不再逐条测速 / 自动切源 ──
    // 主源排在最前且线路完整，播放默认从主源第一条开始；其余源一并给出，点「换源」即可切。
    const primary = primarySource(database);
    const primaryId = primary?.id || 0;
    const sourcesAgg = collectVideoSources(database, id, primary);

    // 扁平化：每个源的线路都带上来源字段，客户端 setSiteLines 直接消费。
    const playLines = [];
    for (const s of sourcesAgg) {
      for (const l of s.playLines || []) {
        playLines.push({
          ...l,
          videoId: s.videoId,
          sourceId: s.sourceId,
          sourceName: s.sourceName,
          isPrimary: s.isPrimary,
          sourceMissing: s.sourceMissing,
          episodes: l.episodes || [],
        });
      }
    }
    const firstSrc = sourcesAgg[0];
    const playVideoId = firstSrc ? firstSrc.videoId : id;
    const lineSourceId = firstSrc ? firstSrc.sourceId : (v.source_id || 0);
    const lineSourceName = firstSrc ? firstSrc.sourceName : '本站收录';
    const lineIsPrimary = firstSrc ? firstSrc.isPrimary : false;
    const primaryVideoId = primaryId > 0 && firstSrc && firstSrc.isPrimary ? firstSrc.videoId : id;

    // 相关推荐：同分类 / 同演员 / 同标签 / 同年同地区 一起捞，再按重合度打分排序。
    // 只按「同分类最新」的话，一部 2026 的国产剧会推一堆不相关的新片；加权后能推出真正同类型的。
    const tags = splitList(v.tags);
    const actors = splitList(v.actors);
    const directors = splitList(v.director);
    const hide = hideDisabledSql(disabledCategoryIds(database));

    let related = [];
    try {
      // 候选池全部走索引：同分类热门 + 同标签 + 同演员，再在内存里按重合度打分。
      // 不用 LIKE 扫表——那是全表扫描，5 万行 650ms，会把播放代理一起拖卡。
      const ids = new Set();
      const add = (rows) => rows.forEach((r) => ids.add(r.id ?? r.video_id));
      add(
        database
          .prepare(
            `SELECT id FROM videos
             WHERE status = 'published' AND id <> ? AND category_id = ?
             ORDER BY views DESC LIMIT 150`,
          )
          .all(id, v.category_id),
      );
      const tagStmt = database.prepare('SELECT video_id FROM video_tags WHERE tag = ? LIMIT 60');
      for (const t of tags.slice(0, 3)) add(tagStmt.all(t));
      const personStmt = database.prepare(
        'SELECT video_id FROM video_people WHERE name = ? LIMIT 40',
      );
      for (const p of actors.slice(0, 2).concat(directors.slice(0, 1))) add(personStmt.all(p));

      const idList = [...ids].slice(0, 500);
      const cands = idList.length
        ? database
            .prepare(
              `SELECT ${CARD_FIELDS}, v.actors AS pActors, v.tags AS pTags, v.area AS pArea
               FROM videos v LEFT JOIN categories c ON c.id = v.category_id
               WHERE v.id IN (${idList.map(() => '?').join(',')}) AND v.status = 'published'${hide.sql}`,
            )
            .all(...idList, ...hide.params)
        : [];

      const tagSet = new Set(tags);
      const actorSet = new Set(actors);
      const seenTitle = new Set();
      related = cands
        .map((row) => {
          const ct = splitList(row.pTags);
          const ca = splitList(row.pActors);
          let score = 0;
          for (const t of ct) if (tagSet.has(t)) score += 6;
          for (const a of ca) if (actorSet.has(a)) score += 5;
          if (row.categoryId === v.category_id) score += 3;
          if (v.year && row.year && Math.abs(row.year - v.year) <= 1) score += 1;
          if (v.area && row.pArea === v.area) score += 1;
          return { row, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || (b.row.views || 0) - (a.row.views || 0))
        // 多源采集的同名片只留一条，否则 12 个位置可能被同一部剧的不同版本占满
        .filter((x) => {
          // 源站标题里常混零宽空格（\u200b），不剥掉会把同一部片算成两部
          const k = normTitleKey(String(x.row.title || '').replace(/[\u200b-\u200f\ufeff]/g, ''));
          if (!k || seenTitle.has(k)) return false;
          seenTitle.add(k);
          return true;
        })
        .slice(0, 12)
        .map((x) => mapCard(x.row));
    } catch {
      related = [];
    }

    return ok({
      video: {
        ...v,
        tags,
        actors,
        director: directors,
        views: v.views + 1,
        // 详情页的地区标签展示归一后的标准国名，避免把源站脏值直接印给用户
        area: regionText(v.area),
        poster: proxied(v.poster, v.title, v.year),
        backdrop: proxied(v.backdrop || v.poster, v.title, v.year),
      },
      playLines,
      related,
      // 恒字段集：没有主源时也要给全，避免 App 端 optXXX 拿不到字段
      primarySource: {
        sourceId: primaryId,
        name: primary?.name || '',
        latencyMs: primary?.latencyMs ?? -1,
        fixed: !!primary?.fixed,
      },
      primaryVideoId: primaryVideoId,
      playSource: {
        sourceId: lineSourceId,
        name: lineSourceName,
        isPrimary: lineIsPrimary,
        videoId: playVideoId,
      },
    });
  });

  // ── 跨采集源聚合：用户点「换源」时调用；打开视频已由 /videos/:id 一次性给全 ──
  app.get('/videos/:id/sources', async (request) => {
    const database = db();
    const id = Number.parseInt(request.params.id, 10);
    const v = database
      .prepare(
        "SELECT title, title_key AS titleKey, source_id AS sourceId FROM videos WHERE id = ? AND status = 'published'",
      )
      .get(id);
    if (!v) throw notFound('影片不存在');

    const primary = primarySource(database);
    const primaryId = primary?.id || 0;
    // 与 /videos/:id 共用同一套聚合逻辑，保证「打开即全量、换源不遗漏」
    const sources = collectVideoSources(database, id, primary);
    return ok({
      title: v.title,
      primarySourceId: primaryId,
      primarySource: {
        sourceId: primaryId,
        name: primary?.name || '',
        latencyMs: primary?.latencyMs ?? -1,
        fixed: !!primary?.fixed,
      },
      sources,
    });
  });
}
