import { getDb } from '../db/index.js';
import { normTitleKey } from '../lib/titlekey.js';
import { regionText } from '../lib/regions.js';
import { playSig } from '../lib/playsig.js';

/**
 * TVBox / 影视TV 订阅接口（苹果CMS V10 兼容的 type=3 源）
 *
 *   GET /api/tvbox?ac=list                       分类列表
 *   GET /api/tvbox?ac=videolist&t=<分类>&pg=<页>  分类影片（按标题去重）
 *   GET /api/tvbox?ac=detail&ids=<id,id>         详情（含全部线路播放地址）
 *   GET /api/tvbox?ac=videolist&wd=<关键词>       搜索
 *   GET /api/tvbox/config.json                   订阅配置（TVBox 里填这个地址）
 *
 * 播放地址统一改写成本机 /api/play 代理：源站普遍有 Referer 防盗链，
 * 电视端直连会 403，走代理后由 NAS 带正确请求头去拉，并递归重写 m3u8 分片。
 */

const SIZE_DEFAULT = 20;
const SIZE_MAX = 50;

const VOD_FIELDS = `v.id, v.title, v.poster, v.remarks, v.year, v.area, v.lang,
  v.actors, v.director, v.description, v.rating, v.updated_at, v.category_id,
  c.name AS categoryName`;

function originOf(request) {
  const proto = String(request.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host =
    String(request.headers['x-forwarded-host'] || request.headers.host || 'localhost:8080')
      .split(',')[0]
      .trim();
  return `${proto}://${host}`;
}

/** 清理 TVBox 分隔符：线路名和集数名里出现 $ 或 # 会把播放列表切错 */
function clean(s) {
  return String(s || '').replace(/[$#\n\r]/g, ' ').trim();
}

function proxyPlayUrl(base, raw) {
  // 带签名：TVBox 跑在外网时同样过 Basic 门禁，而播放器不会替我们带鉴权头
  const u = String(raw);
  return `${base}/api/play?url=${encodeURIComponent(u)}&s=${playSig(u)}`;
}

/** 分类（两级都给出，子分类名前缀父分类，方便电视上辨认） */
function listClasses(database) {
  const rows = database
    .prepare('SELECT id, name, parent_id, sort FROM categories ORDER BY sort ASC, id ASC')
    .all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  return rows.map((r) => {
    const parent = r.parent_id ? byId.get(r.parent_id) : null;
    return {
      type_id: r.id,
      type_name: parent ? `${parent.name}·${r.name}` : r.name,
      type_pid: r.parent_id || 0,
    };
  });
}

/** 顶级分类要带上它的子分类一起查 */
function categoryIds(database, id) {
  const kids = database
    .prepare('SELECT id FROM categories WHERE parent_id = ?')
    .all(id)
    .map((r) => r.id);
  return [id, ...kids];
}

function toVod(v, base, extra = {}) {
  return {
    vod_id: v.id,
    vod_name: v.title,
    vod_pic: v.poster || '',
    vod_remarks: v.remarks || '',
    vod_year: v.year ? String(v.year) : '',
    vod_area: regionText(v.area),
    vod_lang: v.lang || '',
    vod_actor: v.actors || '',
    vod_director: v.director || '',
    vod_content: v.description || '',
    vod_score: v.rating != null ? String(v.rating) : '',
    vod_time: v.updated_at || '',
    type_id: v.category_id || 0,
    type_name: v.categoryName || '',
    ...extra,
  };
}

/** 列表：按标题去重（同源/跨源同名片只出一条，代表行取最近更新） */
function queryList(database, { catId, keyword, page, size }) {
  const where = ["v.status = 'published'"];
  const params = [];
  if (catId) {
    const ids = categoryIds(database, catId);
    where.push(`v.category_id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (keyword) {
    where.push('(v.title LIKE ? OR v.actors LIKE ? OR v.director LIKE ?)');
    const like = `%${keyword}%`;
    params.push(like, like, like);
  }
  const whereSql = where.join(' AND ');

  const total = database
    .prepare(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM videos v WHERE ${whereSql} GROUP BY COALESCE(v.title_key, v.title))`,
    )
    .get(...params).n;

  const rows = database
    .prepare(
      `WITH dedup AS (
         SELECT v.id AS id,
                ROW_NUMBER() OVER (
                  PARTITION BY COALESCE(v.title_key, v.title)
                  ORDER BY LENGTH(v.title) ASC, v.updated_at DESC, v.id DESC
                ) AS rn
         FROM videos v WHERE ${whereSql}
       )
       SELECT ${VOD_FIELDS}
       FROM videos v JOIN dedup d ON d.id = v.id
       LEFT JOIN categories c ON c.id = v.category_id
       WHERE d.rn = 1
       ORDER BY v.updated_at DESC, v.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, size, (page - 1) * size);

  return { total, rows };
}

/** 判断是否是播放器能直接拉的媒体地址；苹果CMS 的 /play/xxx 是网页，TVBox 播不了 */
function isDirectMedia(url) {
  const u = String(url || '');
  if (/\.(m3u8|mp4|flv|mkv|ts)(\?|#|$)/i.test(u)) return true;
  if (/\/(play|vodplay|vod|share)\//i.test(u)) return false;
  return true;
}

/** 详情：把同名影片在所有采集源里的线路合并成「源名·线路名」 */
function queryDetail(database, id, base) {
  const v = database
    .prepare(
      `SELECT ${VOD_FIELDS}, v.title_key AS titleKey
       FROM videos v LEFT JOIN categories c ON c.id = v.category_id
       WHERE v.id = ? AND v.status = 'published'`,
    )
    .get(id);
  if (!v) return null;

  // 同名影片可能被十几个源采到，全展开线路会多到没法选：只取最近更新的 6 个源
  // 同名判定用归一化标题：钢铁侠 / 钢铁侠国语 / 钢铁侠（原声版）算同一部的不同线路
  const sameTitle = database
    .prepare(
      `SELECT id, source_id FROM videos
       WHERE COALESCE(title_key, title) = ? AND status = 'published'
       ORDER BY LENGTH(title) ASC, updated_at DESC LIMIT 6`,
    )
    .all(v.titleKey || normTitleKey(v.title));

  const collected = [];
  const seen = new Set();
  const sourceNameStmt = database.prepare('SELECT name FROM sources WHERE id = ?');
  const lineStmt = database.prepare('SELECT id, name FROM play_lines WHERE video_id = ? ORDER BY sort ASC, id ASC');
  const epStmt = database.prepare('SELECT name, url FROM episodes WHERE line_id = ? ORDER BY sort ASC, id ASC');

  for (const item of sameTitle) {
    const sname = item.source_id
      ? (sourceNameStmt.get(item.source_id) || {}).name || `源${item.source_id}`
      : '本站';
    for (const line of lineStmt.all(item.id)) {
      const eps = epStmt.all(line.id).filter((e) => e.url);
      if (!eps.length) continue;
      const flag = clean(`${sname}·${line.name || '线路'}`);
      if (seen.has(flag)) continue;
      seen.add(flag);
      // 线路整体走直链判定：首集是网页地址就认为这条线路播不了
      const direct = eps.filter((e) => isDirectMedia(e.url));
      if (!direct.length) continue;
      collected.push({ flag, eps: direct, direct: true });
    }
  }

  // 直链多的排前面（集数全的优先），最多 10 条，避免电视上翻半天
  collected.sort((a, b) => b.eps.length - a.eps.length);
  const picked = collected.slice(0, 10);

  const from = picked.map((c) => c.flag);
  const urls = picked.map((c) =>
    c.eps
      .map((e, i) => `${clean(e.name) || `第${i + 1}集`}$${proxyPlayUrl(base, e.url)}`)
      .join('#'),
  );

  return toVod(v, base, {
    vod_play_from: from.join('$$$'),
    vod_play_url: urls.join('$$$'),
    vod_pubdate: v.updated_at || '',
  });
}

function pageMeta(total, page, size) {
  return {
    code: 1,
    msg: '数据列表',
    page,
    pagecount: Math.max(1, Math.ceil(total / size)),
    limit: String(size),
    total,
  };
}

export default async function tvboxRoutes(app) {
  // 苹果CMS 兼容入口
  const handler = async (request) => {
    const database = getDb();
    const base = originOf(request);
    const q = request.query || {};
    const ac = String(q.ac || 'videolist').toLowerCase();
    const page = Math.max(1, Number.parseInt(q.pg, 10) || 1);
    const size = Math.min(SIZE_MAX, Math.max(1, Number.parseInt(q.pagesize, 10) || SIZE_DEFAULT));
    const keyword = String(q.wd || q.keyword || '').trim();

    if (ac === 'list' && !keyword) {
      return { ...pageMeta(0, 1, size), class: listClasses(database), list: [] };
    }

    if (ac === 'detail') {
      const ids = String(q.ids || q.id || '')
        .split(',')
        .map((x) => Number.parseInt(x, 10))
        .filter(Number.isFinite);
      const list = ids.map((id) => queryDetail(database, id, base)).filter(Boolean);
      return { ...pageMeta(list.length, 1, size), list };
    }

    // ac=videolist / 空 / 带 wd：分类列表或搜索
    const catId = Number.parseInt(q.t, 10);
    const { total, rows } = queryList(database, {
      catId: Number.isFinite(catId) && catId > 0 ? catId : null,
      keyword,
      page,
      size,
    });
    return { ...pageMeta(total, page, size), list: rows.map((v) => toVod(v, base)) };
  };

  app.get('/', handler);
  app.get('/vod', handler);
  app.get('/api.php/provide/vod', handler);

  // 订阅配置：TVBox 里添加「配置地址」填这个
  app.get('/config.json', async (request) => {
    const base = originOf(request);
    return {
      sites: [
        {
          key: 'dclaw',
          name: 'DClaw影库',
          type: 3,
          api: `${base}/api/tvbox`,
          searchable: 1,
          quickSearch: 1,
          filterable: 0,
        },
      ],
      lives: [],
      parses: [],
      flags: ['youku', 'qq', 'iqiyi', 'qiyi', 'letv', 'sohu', 'tudou', 'pptv', 'mgtv', 'wasu', 'bilibili'],
      ijk: [
        { group: '软解码', options: [{ category: 4, name: '开启软解', value: 1 }] },
      ],
      // 兼容 TVBox 各分支的字段
      spider: '',
      wallpaper: '',
      ads: [],
    };
  });

  // 版本探测，方便排查电视端连不上的问题
  app.get('/ping', async (request) => ({
    ok: true,
    site: 'DClaw影库',
    base: originOf(request),
    videos: getDb().prepare("SELECT COUNT(*) AS n FROM videos WHERE status='published'").get().n,
  }));
}
