import { getDb, getSetting, getSettings, setSetting, transaction } from '../db/index.js';
import { syncTaxonomy } from '../lib/taxonomy.js';
import { syncAreas, regionsOf } from '../lib/regions.js';
import { syncRep, syncRepsFor, repKeysByWhere, repKeysOf } from '../lib/representative.js';
import { ok, badRequest, notFound, parsePaging, toSlug } from '../lib/http.js';
import { requireAdmin } from '../lib/auth.js';
import { config } from '../config.js';
import { clearLiveCache } from './live.js';
import { trimCollectLogs } from './maintenance.js';
import { normTitleKey, recomputeTitleKeys } from '../lib/titlekey.js';
import { categorySubtreeIds } from '../lib/catstate.js';
import { serializeSourceIds } from '../lib/livefeed.js';
import { clearCache } from '../lib/cache.js';
import { proxied } from '../lib/image.js';
import { localIso } from '../lib/timezone.js';
import { fixPosters, isBadPoster, pickGroupPoster, posterAutoStats, queuePosterFix } from '../lib/posterfix.js';
import { failedPosterUrls, isPosterCached } from './img.js';
import { measureSource, ensureLatencyColumn, linkLabel, SLOW_MS, FAST_MS, runSpeedTest } from '../lib/speedtest.js';
import {
  publicPrimary,
  setPrimarySource,
  clearPrimarySource,
  pickFastestPrimary,
} from '../lib/primary.js';

/** 影片可写字段（白名单，避免脏字段落库） */
const VIDEO_FIELDS = [
  'category_id', 'title', 'sub_title', 'year', 'area', 'lang', 'remarks',
  'poster', 'backdrop', 'description', 'actors', 'director', 'duration',
  'rating', 'tags', 'status', 'is_recommend', 'is_slider',
];

const SETTING_KEYS = [
  'site_name', 'site_subtitle', 'site_keywords', 'site_description',
  'site_icp', 'site_announcement', 'player_notice', 'iptv',
  'primary_source_id',
];

const MAX_COLLECT_PAGES = 40;
/** 单次「补历史」最多往后翻多少页（源站常有 5000+ 页，一轮翻太多会拖垮源站） */
const MAX_DEEP_PAGES = 60;

/** 细分类型（子分类）规则：命中后自动创建“动作片 / 恐怖片”等子分类，挂在对应大类下 */
/**
 * 短剧识别。源站很少老老实实写「短剧」，常见写法是
 * 「AI漫剧 / 反转爽剧 / 都市微剧 / 竖屏剧 / 小程序剧」，
 * 这些名字几乎都带「剧」字，必须单独最先识别，否则会被「剧 → 电视剧」规则吃掉。
 * (?<!动) 排除真正的「动漫剧」。
 */
const SHORT_DRAMA_RE = /短剧|微剧|爽剧|竖屏|小程序剧|小剧场|(?<!动)漫剧/;

/**
 * 动态漫画 / 漫剧：源站常把这类“漫画剧”归类到「中国动漫 / 国漫」，
 * 但它们的播放形态是分集短剧，不该进动漫主类。名字里往往不带「短剧」，
 * 而是藏在标题里（如「暴富系统…动态漫画」「XX漫剧」），所以单独按标题匹配。
 * 必须在动漫规则之前判定，否则会被 ANIME_RE 吃掉。
 */
// 漫画剧（动态漫画 / 动态漫 简写 / 漫剧）：按标题识别，排在动漫之前 → 短剧
const COMIC_DRAMA_RE = /漫剧|动态漫/;

/** 时长上限（秒）：≤ 4 分钟的短片直接判定为短剧（用户要求）。 */
const SHORT_MAX_SEC = 240;

/**
 * 短剧站的子分类名（精确匹配，不用正则）。
 * 这些源站把短剧按题材细分，名字里既没有「短剧」也不带「剧」，
 * 例如「现代都市 / 女频恋爱 / 古装仙侠 / 年代穿越 / 言情总裁 / 脑洞悬疑」，
 * 结果全都匹配不上规则，落到「未分类」。
 * 用精确匹配而非正则：这些词在别的源里也可能是正经电视剧/电影的分类名，
 * 只有整段完全相等时才判定为短剧。需要增删条目直接改这个集合。
 *
 * 这批名字既认栏目名也认标签：实测它们作为 vod_class 标签出现的 684 条记录
 * 100% 落在短剧树，零误伤。
 */
const SHORT_SUBCATS = new Set([
  '现代都市',
  '女频恋爱',
  '男频玄幻',
  '古装仙侠',
  '年代穿越',
  '穿越年代',
  '言情总裁',
  '脑洞悬疑',
]);

/**
 * 短剧栏目的名字：只认「栏目名(type_name)」，不认「标签(vod_class)」。
 *
 * 为什么和上面那批分开：源站把短剧栏目起成题材名（现代言情 / 悬疑烧脑 …），
 * 整栏都会漏进电影侧，被电影题材规则吃成「爱情片 / 悬疑片」——
 * 实测电影分类第一页 30 条全是短剧（「双生替罪」「契约到期:我的限定男友」…）。
 * 栏目名是源站给整栏起的名字，一栏要么全是短剧、要么全是电影，判定可靠。
 *
 * 但同一个词当「标签」用就不可靠：「悬疑烧脑」被部分源站当题材标签打在电影上
 * （怪屋2026 / 空门迷影 / 四重心影 / 千门八将之群龙夺宝 共 23 条记录，
 *  在 17 个源站里都排在恐怖片/悬疑片/剧情片/爱情片栏目、时长 62~107 分钟单集），
 *  标签匹配会把这些电影误搬进短剧。所以这里只对栏目名生效。
 */
const SHORT_COLUMN_NAMES = new Set([
  '现代言情',   // 暴风资源（源 40 栏目 61）：207 条竖屏短剧，集数 24~108，remarks 全是「完结」
  '悬疑烧脑',   // 豆瓣资源（源 11）/ 茅台资源（源 41 栏目 49）：97 条，同栏目另有 74 条已正确进短剧
  '穿越现代',   // 茅台资源（源 41）：10 条，同源的姊妹栏目「穿越年代」本来就进短剧
  '都市脑洞',
  '成长逆袭',
  '闪婚离婚',
  '女恋总裁',
  '重生民国',
  '短剧大全',
  '爽文',
  '反转爽文',
]);

/**
 * 短剧栏目的强特征词：只作用在「源站栏目名」上，不作用在标签上。
 *
 * 为什么单独一套：栏目名是源站给整栏内容起的名字，一栏要么全是短剧、要么全是电影，
 * 判错一栏就是整栏几千条搬错，所以只用「电影题材绝不会这么叫」的词。
 * 实测 26 个源站共 140 个栏目名，这组词只出现在短剧栏目上，零碰撞。
 * 特意排除了两个危险词：
 *   - 「古装」——电影栏目里有「古装片」
 *   - 「悬疑」——电影栏目里有「悬疑片」（只能匹配「烧脑」这种组合词）
 */
const SHORT_COL_RE =
  /短剧|微剧|爽剧|爽文|竖屏|小程序剧|小剧场|漫剧|动态漫|女频|男频|逆袭|甜宠|萌宝|神豪|替罪|赘婿|闪婚|脑洞|烧脑|穿越|年代|仙侠|言情|总裁|都市|重生/;

/** 源站栏目名是不是短剧栏目（只看栏目名，不看标签，避免把正经电影标签误伤） */
function isShortColumn(typeName) {
  const n = String(typeName || '').trim();
  if (!n) return false;
  return SHORT_SUBCATS.has(n) || SHORT_COLUMN_NAMES.has(n) || SHORT_COL_RE.test(n);
}

/**
 * 强制归入短剧的标题（精确相等）。用于源站把漫画剧 / 真人短剧标成「中国动漫」、
 * 标题里又不含「漫剧 / 动态漫画」、也没有时长数据的个例（如「璇镖振乱世」「超级兵王2026」）。
 * 这类主要来自「豪华资源」源：它把真人和动画混在同一「中国动漫」分类里，且没有时长字段，
 * 4 分钟规则和时长都救不了，只能靠标题精确兜底。不在这里兜底就会又溜回动漫。
 * 遇到新的类似标题直接往这里加。
 */
const SHORT_FORCE_TITLES = new Set(['璇镖振乱世', '超级兵王2026', '真假千金2026']);

/** type_name 或 vod_class 的任一段精确命中短剧子分类 → 短剧 */
function isShortSubcat(typeName, cls) {
  const parts = [typeName, ...String(cls || '').split(/[,，/]/)]
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  return parts.some((p) => SHORT_SUBCATS.has(p));
}

/**
 * 动漫识别。源站写作「国产动漫 / 日韩动漫 / 中国动漫 / 日本动漫 / 欧美动漫 / 动漫电影」，
 * 或标签里带「动画 / 国漫 / 日漫」。
 * 必须排在细分类型（动作/喜剧/科幻…）之前：动漫的标签几乎必然带「动作」「喜剧」，
 * 晚一步判就会被拆进「电影 / 动作片」这类子分类，前台动漫里就找不到它了。
 * 排在短剧之后：「AI漫剧」不含动漫/动画字样，不会冲突；而「动漫剧」带「动漫」，
 * SHORT_DRAMA_RE 已用 (?<!动) 排除，两者互不误伤。
 */
const ANIME_RE = /动漫|动画|国漫|日漫|美漫|欧漫/;

/**
 * 动画电影识别。源站把动画长片按「动画片 / 动漫电影 / 动画电影 / 剧场版 / 3D」立栏目或打标签，
 * 这类是单部电影，归「电影 / 动画片」；连载动画（更新至第 30 集）仍旧归「动漫」。
 * 判定靠动画字样 + 集数 + 单集时长三重收口，避免把泡面番、连载国漫搬进电影。
 */
const ANIME_MOVIE_RE = /动漫电影|动画电影|电影动画|动画片|动画长片|剧场版|CG电影|(?:^|[^A-Za-z0-9])3D(?![A-Za-z0-9])/i;
/** 「更新至HD」不是连载，必须是「更新至第 12 集 / 更新12集 / 第 5 话」这种才排除 */
const ANIME_SERIAL_RE = /更新至?\s*第?\s*\d+|连载|第\s*\d+\s*[集话話季]|全\s*\d+\s*[集话話]|共\s*\d+\s*[集话話]/;
/** 单集短于这个时长、又只有一两集的，算动画短片/泡面番，留在动漫里 */
const ANIME_MOVIE_MIN_SEC = 40 * 60;
/** 单集超过这个时长且只有一两集 —— 一定是剧场版长片，栏目名叫「日韩动漫」也照收 */
const ANIME_MOVIE_LONG_SEC = 100 * 60;
/** 电影下的动画子分类名。与源站栏目名「动画片」重名，精确同名匹配处要特判 */
const ANIME_MOVIE_CATEGORY = '动画片';

/**
 * 这一条是不是「动画电影」。
 * 集数 ≥5、备注写「更新至第 N 集」、或单集不到 40 分钟的一律不算；
 * 反过来，单集 100 分钟以上、又只有一两集的，不管源站栏目叫什么（实测「日韩动漫」
 * 里混着 2 小时 18 分的鬼灭合集），都按动画电影处理。
 * 源站栏目直接叫「动画片 / 动漫电影 / 剧场版」的，即便没给时长也认。
 */
function isAnimeMovie(item) {
  if (!item) return false;
  const typeName = str(item.type_name) || '';
  const cls = str(item.vod_class) || '';
  const tag = str(item.vod_tag) || '';
  const title = str(item.vod_name) || '';
  const text = [typeName, cls, tag, title].join(',');
  // 必须跟「动画 / 动漫」沾边：否则真人片标签里的「3D」也会把它送进动画片
  if (!ANIME_RE.test(text)) return false;
  if (ANIME_SERIAL_RE.test(typeName)) return false;
  if (ANIME_SERIAL_RE.test(str(item.vod_remarks) || '')) return false;
  const eps = itemEpisodeCount(item);
  if (eps >= 5) return false;
  const dur = durationSeconds(item.vod_duration);
  if (dur >= ANIME_MOVIE_LONG_SEC && eps <= 2) return true;
  if (!ANIME_MOVIE_RE.test(text)) return false;
  if (dur > 0 && dur < ANIME_MOVIE_MIN_SEC) return false;
  return true;
}

/**
 * 取（或按需新建）「电影 / 动画片」分类。
 * 不能用 localCategoryIdByName —— 站里另有「动漫」树下的同名分类时会被抢走。
 */
function animeMovieCategoryId(database, allowCreate) {
  const movieId = localCategoryIdByName(database, '电影');
  if (!movieId) return null;
  const hit = database
    .prepare('SELECT id FROM categories WHERE parent_id = ? AND name = ?')
    .get(movieId, ANIME_MOVIE_CATEGORY);
  if (hit) return hit.id;
  if (!allowCreate) return null;
  return ensureCat(database, ANIME_MOVIE_CATEGORY, movieId, 0);
}

/**
 * 电视剧识别。源站把国产/港台/日韩/欧美剧常写作「内地剧 / 国产剧 / 韩剧 / 美剧」等，
 * 这些名字本身带「剧」字但属于电视剧分支，必须在细分类型（动作片/喜剧片…）之前判定，
 * 否则会被「喜剧/科幻/爱情」等题材标签拆进电影子分类
 * （实测「豪华资源」的 内地剧 落到了 喜剧片/爱情片/科幻片/犯罪片/战争片）。
 * 注意：不要只匹配裸「剧」——「剧情片」是电影子类，不能误判。
 */
const TV_DRAMA_RE =
  /电视剧|连续剧|剧集|内地剧|国产剧|大陆剧|港剧|香港剧|台剧|台湾剧|韩剧|韩国剧|日剧|日本剧|泰剧|泰国剧|美剧|美国剧|欧美剧|海外剧|马泰剧|网剧|合拍剧/;

/** 电视剧子分类（parent=电视剧）的细分规则：命中则归入对应子分类，否则回退到电视剧大类 */
const DRAMA_SUBGENRE = [
  { re: /国产剧|大陆剧|内地剧/, name: '国产剧' },
  { re: /香港剧|港剧/, name: '香港剧' },
  { re: /台湾剧|台剧/, name: '台湾剧' },
  { re: /韩国剧|韩剧/, name: '韩国剧' },
  { re: /日本剧|日剧/, name: '日本剧' },
  { re: /泰国剧|泰剧/, name: '泰国剧' },
  { re: /美国剧|美剧/, name: '美国剧' },
  { re: /欧美剧/, name: '欧美剧' },
  { re: /马泰剧|马来剧/, name: '马泰剧' },
];

const SUBGENRE = [
  { re: /动作/, parent: '电影', name: '动作片' },
  { re: /武侠|功夫|武打/, parent: '电影', name: '武侠片' },
  { re: /科幻/, parent: '电影', name: '科幻片' },
  { re: /恐怖|惊悚/, parent: '电影', name: '恐怖片' },
  { re: /喜剧|搞笑/, parent: '电影', name: '喜剧片' },
  { re: /爱情|言情/, parent: '电影', name: '爱情片' },
  { re: /剧情/, parent: '电影', name: '剧情片' },
  { re: /战争/, parent: '电影', name: '战争片' },
  { re: /犯罪|警匪|刑侦/, parent: '电影', name: '犯罪片' },
  { re: /悬疑|推理/, parent: '电影', name: '悬疑片' },
  { re: /奇幻|魔幻/, parent: '电影', name: '奇幻片' },
  { re: /国产剧|大陆剧|内地剧/, parent: '电视剧', name: '国产剧' },
  { re: /香港剧|港剧/, parent: '电视剧', name: '香港剧' },
  { re: /台湾剧|台剧/, parent: '电视剧', name: '台湾剧' },
  { re: /韩国剧|韩剧/, parent: '电视剧', name: '韩国剧' },
  { re: /日本剧|日剧/, parent: '电视剧', name: '日本剧' },
  { re: /泰国剧|泰剧/, parent: '电视剧', name: '泰国剧' },
  { re: /美国剧|美剧/, parent: '电视剧', name: '美国剧' },
  { re: /欧美剧/, parent: '电视剧', name: '欧美剧' },
  { re: /马泰剧|马来剧/, parent: '电视剧', name: '马泰剧' },
];

/** 大类兜底规则：电影 / 电视剧 / 动漫 / 综艺 / 纪录片 / 短剧 */
const GENRE = [
  { re: /短剧/, name: '短剧' },
  { re: /动漫|动画/, name: '动漫' },
  { re: /综艺|真人秀/, name: '综艺' },
  { re: /纪录|纪实/, name: '纪录片' },
  { re: /解说/, name: '解说' },
  { re: /连续剧|电视剧|剧集|剧/, name: '电视剧' },
  { re: /电影|影院|影视/, name: '电影' },
];

/**
 * 影视解说：明确是解说类的影片（影视解说 / 电影解说），必须进「解说」主分类，
 * 否则会被「喜剧/科幻/剧情」等题材标签拆进电影子分类
 * （实测 13 部电影解说落到了 喜剧片/科幻片/剧情片/恐怖片）。
 */
const JIE_RE = /影视解说|电影解说/;

/**
 * 综艺 / 纪录片识别。必须排在细分类型（喜剧/爱情/真人秀…）之前，
 * 否则综艺会因为标签里有「喜剧/音乐/爱情」被塞进电影子分类。
 */
const VARIETY_RE = /综艺|真人秀|脱口秀|访谈|选秀|晚会/;
const DOC_RE = /纪录|纪实/;

/**
 * 体育 / 预告片：用户要求“停用与排除只能手动，系统不得自动判定”，故这两类永不入库。
 * 体育按 type_name 命中（足球/篮球/体育…）；预告片按 type_name=预告片 或 标题/标签含 预告片。
 */
const SPORTS_RE =
  /体育|足球|篮球|网球|排球|乒乓|羽毛球|田径|游泳|滑雪|滑冰|格斗|拳击|摔跤|赛车|马拉松|健身|瑜伽|桌球|台球|高尔夫|橄榄球|棒球|冰球|电竞|奥运|世界杯|亚冠|英超|西甲|德甲|意甲|法甲|中超|NBA|CBA|F1|运动/;
const TRAILER_RE = /预告片/;

function db() {
  return getDb();
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function intOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

function str(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/** 源站时间 → SQLite 的 'YYYY-MM-DD HH:MM:SS'；认不出就返回 null */
function srcTime(raw) {
  const s = str(raw);
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const p = (n, d = '00') => String(n ?? d).padStart(2, '0');
  return `${m[1]}-${p(m[2])}-${p(m[3])} ${p(m[4] || 0)}:${p(m[5] || 0)}:${p(m[6] || 0)}`;
}

/**
 * 源站 vod_duration 格式很杂：「67分钟」「06:57」「1小时20分」「50」（纯数字=分钟）。
 * 统一换算成秒，供「≤4 分钟算短剧」的判断使用。
 * 纯数字必须按分钟算：港台/韩综常写 45 / 90 / 120，过去按秒算，
 * 结果整档综艺被判成「短剧」（实测 女人我最大 / 娱乐百分百 / 超人回来了 全中招）。
 */
function durationSeconds(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 0;
  const clock = s.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
  if (clock) {
    const a = Number(clock[1]);
    const b = Number(clock[2]);
    const c = clock[3] == null ? null : Number(clock[3]);
    return c == null ? a * 60 + b : a * 3600 + b * 60 + c;
  }
  const hour = s.match(/(\d+(?:\.\d+)?)\s*(?:小时|小時|时|h)/i);
  const min = s.match(/(\d+(?:\.\d+)?)\s*(?:分钟|分鐘|分|min|m)/i);
  const sec = s.match(/(\d+(?:\.\d+)?)\s*(?:秒|s)/i);
  let total = 0;
  if (hour) total += Number(hour[1]) * 3600;
  if (min) total += Number(min[1]) * 60;
  if (sec) total += Number(sec[1]);
  if (total > 0) return Math.round(total);
  const bare = s.match(/^(\d+(?:\.\d+)?)$/);
  if (bare) return Math.round(Number(bare[1]) * 60);
  return 0;
}

/** 把请求体里的影片字段整理成可直接落库的对象 */
function readVideoBody(body) {
  const out = {};
  for (const f of VIDEO_FIELDS) {
    if (!(f in body)) continue;
    const v = body[f];
    if (f === 'category_id' || f === 'year' || f === 'duration') out[f] = intOrNull(v);
    else if (f === 'rating') out[f] = v === '' || v === null ? null : num(v);
    else if (f === 'is_recommend' || f === 'is_slider') out[f] = v ? 1 : 0;
    else if (f === 'status') out[f] = ['published', 'draft', 'hidden'].includes(v) ? v : 'published';
    else out[f] = str(v);
  }
  // 手工新增 / 改标题时同步维护归一标题键，否则同名不同版本不会归并
  if ('title' in out) out.title_key = normTitleKey(out.title);
  return out;
}

/** 整体替换某部影片的线路与集数 */
function replaceLines(videoId, lines) {
  const database = db();
  database.prepare('DELETE FROM play_lines WHERE video_id = ?').run(videoId);
  let sort = 0;
  for (const line of lines || []) {
    const name = str(line.name) || `线路${sort + 1}`;
    const flag = str(line.flag) || 'm3u8';
    const res = database
      .prepare('INSERT INTO play_lines (video_id, flag, name, sort) VALUES (?, ?, ?, ?)')
      .run(videoId, flag, name, sort);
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

function loadLines(videoId) {
  const database = db();
  const lines = database
    .prepare('SELECT id, flag, name, sort FROM play_lines WHERE video_id = ? ORDER BY sort ASC, id ASC')
    .all(videoId);
  const eps = database
    .prepare(
      `SELECT e.id, e.line_id AS lineId, e.name, e.url, e.sort
       FROM episodes e JOIN play_lines l ON l.id = e.line_id
       WHERE l.video_id = ? ORDER BY e.sort ASC, e.id ASC`,
    )
    .all(videoId);
  return lines.map((l) => ({ ...l, episodes: eps.filter((e) => e.lineId === l.id) }));
}

// ── 影片筛选条件构造（列表 / 批量删除共用）──────────────────

function buildVideoFilter(body, prefix = '') {
  const p = (f) => (prefix ? `${prefix}.` : '') + f;
  const where = ['1 = 1'];
  const params = [];
  if (body.keyword) {
    where.push(`(${p('title')} LIKE ? OR ${p('actors')} LIKE ? OR ${p('source_key')} = ?)`);
    const like = `%${body.keyword}%`;
    params.push(like, like, String(body.keyword));
  }
  if (['published', 'draft', 'hidden'].includes(body.status)) {
    where.push(`${p('status')} = ?`);
    params.push(body.status);
  }
  const catId = intOrNull(body.category);
  if (catId) {
    // ⚠️ 必须展开子孙分类：影片只挂在最末级分类上（如「电影/动作片」），
    //    顶级分类「电影」自身是 0 条。早先这里写死 `category_id = ?`，
    //    导致后台「影片列表筛选 / 统计数量 / 按条件清理」选顶级分类一律 0 条，
    //    用户只能往里点一层选「动作片」才清得掉。
    const catIds = categorySubtreeIds(db(), catId);
    if (catIds.length) {
      where.push(`${p('category_id')} IN (${catIds.map(() => '?').join(', ')})`);
      params.push(...catIds);
    } else {
      // 分类表里查不到（脏参数）→ 保持旧语义，让结果自然为空
      where.push(`${p('category_id')} = ?`);
      params.push(catId);
    }
  }
  const srcId = intOrNull(body.source);
  if (srcId) {
    where.push(`${p('source_id')} = ?`);
    params.push(srcId);
  }
  const days = num(body.beforeDays, 0);
  if (days > 0) {
    where.push(`${p('updated_at')} < datetime('now','localtime', ?)`);
    params.push(`-${Math.floor(days)} days`);
  }
  return { where, params };
}

// ── 采集：苹果CMS v10 JSON 接口 ─────────────────────────────

function stripHtml(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitList(value, sep) {
  return String(value || '')
    .split(sep)
    .map((s) => s.trim());
}

/**
 * 能直接喂给播放器的地址（HLS / MP4）。
 * 源站常把「云播解析页」（如 xxxyun 线路、http://jx.xx/?url=…）和直链混在一起，
 * 解析页在网页端要二次跳转、电视端直接播不了，所以采集时一律丢弃。
 */
const DIRECT_URL_RE = /\.(m3u8|mp4)(?=$|[?#&])/i;

/** 解析 vod_play_from / vod_play_url 成 [{flag,name,episodes}]，只保留含直链的线路 */
function parsePlay(playFrom, playUrl) {
  const froms = splitList(playFrom, '$$$');
  const groups = splitList(playUrl, '$$$');
  const lines = [];
  groups.forEach((group, i) => {
    if (!group) return;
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
    // 整条线路没有一条 m3u8/mp4 → 这是云播解析线路，入库只会让播放变慢，直接丢弃
    if (!episodes.some((e) => DIRECT_URL_RE.test(e.url))) return;
    const flag = (froms[i] || 'line').trim();
    lines.push({ flag, name: flag, episodes });
  });
  return lines;
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json,text/plain,*/*' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('接口返回的不是合法 JSON');
  }
}

function parseSourceConfig(source) {
  try {
    const cfg = source.config ? JSON.parse(source.config) : null;
    return cfg && typeof cfg === 'object' ? cfg : {};
  } catch {
    return {};
  }
}

/**
 * 源站栏目名 → 本站统一短名。
 * 源站有的叫「日本剧」有的叫「日剧」，不归一的话同一类目会被建成两个分类。
 */
const CATEGORY_ALIAS = {
  日本剧: '日剧',
  韩国剧: '韩剧',
  香港剧: '港剧',
  台湾剧: '台剧',
  泰国剧: '泰剧',
  马泰剧: '泰剧',
  马来西亚剧: '泰剧',
  美国剧: '美剧',
  欧美剧: '美剧',
  国产剧: '国剧',
  大陆剧: '国剧',
  内地剧: '国剧',
  记录片: '纪录片',
};

/** 分类名归一：命中别名表的换成短名，其余原样返回 */
function canonCatName(name) {
  const raw = str(name).trim();
  if (!raw) return raw;
  return CATEGORY_ALIAS[raw] || raw;
}

function localCategoryIdByName(database, name) {
  const key = canonCatName(name);
  if (!key) return null;
  const row = database.prepare('SELECT id FROM categories WHERE name = ? LIMIT 1').get(key);
  return row ? row.id : null;
}

function createCategoryAuto(database, name) {
  const slug = `cat-${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;
  const res = database
    .prepare('INSERT INTO categories (name, slug, sort, show_on_home) VALUES (?, ?, 99, 1)')
    .run(canonCatName(name), slug);
  return Number(res.lastInsertRowid);
}

function findCat(database, name, parentId) {
  const rows = database.prepare('SELECT id, parent_id FROM categories WHERE name = ?').all(canonCatName(name));
  for (const r of rows) {
    const rp = r.parent_id == null ? null : r.parent_id;
    if (rp === parentId) return r.id;
  }
  return null;
}

/** 确保分类存在：同名同父则复用，否则新建；parentId 为 null 表示顶级 */
function ensureCat(database, name, parentId, showHome) {
  const key = canonCatName(name);
  const existing = parentId == null
    ? database.prepare('SELECT id FROM categories WHERE name = ? AND parent_id IS NULL').get(key)
    : findCat(database, key, parentId);
  if (existing) return existing.id;
  const slug = `cat-${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;
  const res = database
    .prepare('INSERT INTO categories (name, slug, parent_id, sort, show_on_home) VALUES (?, ?, ?, 99, ?)')
    .run(key, slug, parentId, showHome ? 1 : 0);
  return Number(res.lastInsertRowid);
}

/** 分类是否存在 */
function catExists(database, id) {
  if (id == null) return false;
  return !!database.prepare('SELECT id FROM categories WHERE id = ?').get(id);
}

/** 判断 catId 是否等于 rootId，或位于 rootId 的子树内（最多向上找 8 层，防脏数据成环） */
function isUnderCat(database, catId, rootId) {
  let cur = catId;
  for (let i = 0; i < 8 && cur != null; i += 1) {
    if (cur === rootId) return true;
    const row = database.prepare('SELECT parent_id FROM categories WHERE id = ?').get(cur);
    if (!row) return false;
    cur = row.parent_id == null ? null : row.parent_id;
  }
  return false;
}

/**
 * 把命中电视剧识别的项归入电视剧分支：
 * 优先匹配地区子分类（国产剧/韩剧/港剧…），否则回退到电视剧大类。
 * 已有分类直接复用；allowCreate 为真时才允许新建（与 SUBGENRE 行为一致）。
 */
function resolveDramaCategory(database, candidates, allowCreate) {
  for (const hint of DRAMA_SUBGENRE) {
    if (!hint.re.test(candidates)) continue;
    const id = localCategoryIdByName(database, hint.name);
    if (id) return id;
    if (allowCreate) {
      const parentId =
        localCategoryIdByName(database, '电视剧') || ensureCat(database, '电视剧', null, 1);
      return ensureCat(database, hint.name, parentId, 0);
    }
  }
  const mainId = localCategoryIdByName(database, '电视剧');
  if (mainId) return mainId;
  if (allowCreate) return ensureCat(database, '电视剧', null, 1);
  return null;
}

/**
 * 解析采集项应归属的本站分类。
 * 分两种模式：
 * 1) 未设置“指定主分类”：映射表 → 精确同名 → 标签拆分 → 细分类型建子分类 → 大类兜底 → 自动建类
 * 2) 设置了“指定主分类”：结果必须落在该分类的子树内（否则前台点该分类看不到影片）
 */
function resolveCategoryBase(database, source, item, { allowCreate = true } = {}) {
  const cfg = parseSourceConfig(source);
  const targetId = intOrNull(cfg.targetCategoryId);
  const targetParent = catExists(database, targetId) ? targetId : null;
  const targetName = targetParent
    ? database.prepare('SELECT name FROM categories WHERE id = ?').get(targetParent)?.name || ''
    : '';

  let map = null;
  try {
    map = source.category_map ? JSON.parse(source.category_map) : null;
  } catch {
    map = null;
  }
  // 用户手工配的分类映射优先级最高，两种模式都尊重
  if (map && typeof map === 'object') {
    const hit = map[item.type_id] ?? map[String(item.type_name || '').trim()] ?? map[item.type_name];
    const id = intOrNull(hit);
    if (id && database.prepare('SELECT id FROM categories WHERE id = ?').get(id)) return id;
  }

  const typeName = str(item.type_name);
  const cls = str(item.vod_class);
  const clsFirst = cls ? cls.split(/[,，/]/)[0].trim() : '';
  const candidates = [typeName, cls].filter(Boolean).join(',');
  const title = str(item.vod_name);
  const dur = durationSeconds(item.vod_duration);

  // ── 模式二：指定了主分类 ─────────────────────────────
  if (targetParent) {
    // 命中本站分类、且该分类在主分类子树内 → 直接用（保留细分，例如指定“电影”时的“动作片”）
    if (typeName) {
      const id = localCategoryIdByName(database, typeName);
      if (id && typeName !== ANIME_MOVIE_CATEGORY && isUnderCat(database, id, targetParent)) return id;
    }
    if (cls) {
      for (const part of cls.split(/[,，/]/)) {
        // 同上：标签里写「动画片」的也要过一遍动画电影判定
        if (part.trim() === ANIME_MOVIE_CATEGORY) continue;
        const id = localCategoryIdByName(database, part.trim());
        if (id && isUnderCat(database, id, targetParent)) return id;
      }
    }
    if (candidates) {
      // 体育 / 预告片：系统永不自动判定，直接跳过（不入库）
      if (SPORTS_RE.test(typeName) || /体育|赛事|联赛/.test(cls)) return null;
      if (TRAILER_RE.test(typeName) || TRAILER_RE.test(cls) || TRAILER_RE.test(str(item.vod_name))) return null;
      // 影视解说优先：明确是解说类 → 解说主分类
      if (JIE_RE.test(typeName) || JIE_RE.test(candidates)) {
        const jid = localCategoryIdByName(database, '解说');
        if (jid) return jid;
        if (allowCreate) return ensureCat(database, '解说', null, 1);
      }
      // 短剧优先：即便指定了主分类，短剧也不该被塞进电视剧
      if (
        SHORT_DRAMA_RE.test(candidates) ||
        isShortSubcat(typeName, cls) ||
        isShortColumn(typeName) ||
        COMIC_DRAMA_RE.test(title) ||
        SHORT_FORCE_TITLES.has(title) ||
        (dur > 0 && dur <= SHORT_MAX_SEC && !ANIME_RE.test(candidates))
      ) {
        const sid = localCategoryIdByName(database, '短剧');
        if (sid) return sid;
      }
      // 动画电影：动画长片（剧场版 / 动画片 / 3D / 动漫电影）归「电影 / 动画片」。
      // 指定主分类本身就在「动漫」树下的源不抢，交给用户的选择。
      if (isAnimeMovie(item)) {
        const animeRoot = localCategoryIdByName(database, '动漫');
        if (!animeRoot || !isUnderCat(database, targetParent, animeRoot)) {
          const mid = animeMovieCategoryId(database, allowCreate);
          if (mid) return mid;
        }
      }
      // 动漫其次：否则会被「喜剧/动作/科幻」等细分标签拆进电影子分类。
      // 与短剧同样强制优先于「指定主分类」——否则指定了主分类的源会把动漫全塞进主分类，
      // 前台动漫分类里就看不到它们了（实测新采的鬼灭之刃有 5 部落到了「纪录片」）。
      if (ANIME_RE.test(candidates)) {
        const aid = localCategoryIdByName(database, '动漫');
        if (aid) return aid;
      }
      // 电视剧优先：带明确剧种标签（内地剧/国产剧/韩剧…）先归电视剧分支，
      // 否则会被「喜剧/动作/科幻」等题材标签拆进电影子分类。
      if (TV_DRAMA_RE.test(candidates)) {
        const did = resolveDramaCategory(database, candidates, allowCreate);
        if (did) return did;
      }
      for (const hint of SUBGENRE) {
        if (!hint.re.test(candidates)) continue;
        const id = localCategoryIdByName(database, hint.name);
        if (id && isUnderCat(database, id, targetParent)) return id;
      }
      for (const hint of GENRE) {
        if (!hint.re.test(candidates)) continue;
        const id = localCategoryIdByName(database, hint.name);
        if (id && isUnderCat(database, id, targetParent)) return id;
      }
    }
    // 都不在主分类子树内 → 统一归入主分类本身，保证前台点这个分类能看到
    return targetParent;
  }

  // ── 模式一：未指定主分类 ──────────────────────────────
  if (typeName) {
    const id = localCategoryIdByName(database, typeName);
    // 「动画片」既是源站栏目名，也是「电影 / 动画片」子分类名；
    // 直接精确命中会把连载动画、几秒短片也收进电影，这里交给下面的动画电影判定。
    if (id && typeName !== ANIME_MOVIE_CATEGORY) return id;
  }
  // 注：标签（vod_class）的精确同名匹配已移到下方「类型关键词」之后。
  // 否则源站把动漫/综艺塞进「喜剧片 / 剧情片 / 生活」这类标签时会先命中标签，
  // 整部片就被拆进电影子分类（实测 系统送我避难所 国产动漫 → 电影/喜剧片）。
  // 关键词规则：细分类型（动作片/恐怖片/韩剧…）自动创建子分类，挂在大类下
  if (candidates) {
    // 体育 / 预告片：系统永不自动判定，直接跳过（不入库）
    if (SPORTS_RE.test(typeName) || /体育|赛事|联赛/.test(cls)) return null;
    if (TRAILER_RE.test(typeName) || TRAILER_RE.test(cls) || TRAILER_RE.test(str(item.vod_name))) return null;
    // 影视解说优先：明确是解说类 → 解说主分类
    if (JIE_RE.test(typeName) || JIE_RE.test(candidates)) {
      const jid = localCategoryIdByName(database, '解说');
      if (jid) return jid;
      if (allowCreate) return ensureCat(database, '解说', null, 1);
    }
    // 短剧最先判定：源站常写成「AI漫剧 / 反转爽剧 / 都市微剧 / 竖屏剧」，
    // 这些名字几乎都带「剧」字，晚一步判就会被下面的「剧 → 电视剧」吃掉，
    // 结果是前台电视剧分类里混进一堆短剧。
    // (?<!动) 用来排除真正的「动漫剧」——那是动画，不是短剧。
    if (
      SHORT_DRAMA_RE.test(candidates) ||
      isShortSubcat(typeName, cls) ||
      isShortColumn(typeName) ||
      COMIC_DRAMA_RE.test(title) ||
      SHORT_FORCE_TITLES.has(title) ||
      (dur > 0 && dur <= SHORT_MAX_SEC && !ANIME_RE.test(candidates))
    ) {
      const sid = localCategoryIdByName(database, '短剧');
      if (sid) return sid;
      if (allowCreate) return ensureCat(database, '短剧', null, 1);
    }
    // 动画电影优先于动漫：源站把「动画片 / 动漫电影 / 剧场版 / 3D」和连载动漫
    // 混在一个栏目里，这里把单部动画长片挑出来归「电影 / 动画片」。
    if (isAnimeMovie(item)) {
      const mid = animeMovieCategoryId(database, allowCreate);
      if (mid) return mid;
    }
    // 动漫其次：否则会被「喜剧/动作/科幻」等细分标签拆进电影子分类
    if (ANIME_RE.test(candidates)) {
      const aid = localCategoryIdByName(database, '动漫');
      if (aid) return aid;
      if (allowCreate) return ensureCat(database, '动漫', null, 1);
    }
    // 综艺 / 纪录片其次：它们的标签几乎都带「喜剧 / 音乐 / 爱情 / 真人秀」，
    // 必须排在细分类型之前，否则会被抓进「电影 / 喜剧片」
    // （实测 黄金渔场之明星电台 145 集、爱之乡第三季 全落进了电影子分类）。
    if (VARIETY_RE.test(candidates)) {
      const vid = localCategoryIdByName(database, '综艺');
      if (vid) return vid;
      if (allowCreate) return ensureCat(database, '综艺', null, 1);
    }
    if (DOC_RE.test(candidates)) {
      const docId = localCategoryIdByName(database, '纪录片');
      if (docId) return docId;
      if (allowCreate) return ensureCat(database, '纪录片', null, 1);
    }
    // 电视剧其次：带明确剧种标签（内地剧/国产剧/韩剧/海外剧…）先归电视剧分支，
    // 否则会被「喜剧/动作/科幻」等题材标签拆进电影子分类
    // （实测「豪华资源」的 内地剧 落到了 喜剧片/爱情片/科幻片/犯罪片/战争片）。
    if (TV_DRAMA_RE.test(candidates)) {
      const did = resolveDramaCategory(database, candidates, allowCreate);
      if (did) return did;
    }
    // 标签与本站分类同名（伦理片 / 动作片 / 港剧…）→ 直接用
    if (cls) {
      for (const part of cls.split(/[,，/]/)) {
        // 标签写「动画片」的同样交给上面的动画电影判定，别让短片/连载直接进电影
        if (part.trim() === ANIME_MOVIE_CATEGORY) continue;
        const id = localCategoryIdByName(database, part.trim());
        if (id) return id;
      }
    }
    for (const hint of SUBGENRE) {
      if (!hint.re.test(candidates)) continue;
      const parentId =
        localCategoryIdByName(database, hint.parent) ||
        (allowCreate ? ensureCat(database, hint.parent, null, 1) : null);
      if (!parentId) continue;
      const id = localCategoryIdByName(database, hint.name);
      if (id) return id;
      if (allowCreate) return ensureCat(database, hint.name, parentId, 0);
    }
    // 大类兜底：电影 / 电视剧 / 动漫 / 综艺 / 纪录片 / 短剧
    for (const hint of GENRE) {
      if (!hint.re.test(candidates)) continue;
      const id = localCategoryIdByName(database, hint.name);
      if (id) return id;
      if (allowCreate) return ensureCat(database, hint.name, null, 1);
    }
  }
  // 允许且开启“自动创建分类”时：按源分类名建本站顶级分类
  if (allowCreate && typeName && cfg.autoCreateCategory) {
    return ensureCat(database, typeName, null, 1);
  }
  return null;
}

/**
 * 短剧题材子分类。短剧片量最大、源站给的题材标签也最明显，
 * 所以和「电影」下的动作片/爱情片一样，在短剧下面拆一层题材。
 * 数组顺序即优先级：先命中的先归，「古装仙侠」归古装而不是玄幻。
 * 名单是白名单，采集时命中才建，不会因为源站乱标就长出脏分类。
 */
const SHORT_GENRES = [
  // 名字直接用采集源自己的短剧栏目名（古装仙侠 / 现代都市 / 穿越年代 …），前台菜单和源站一致
  { slug: 'guzhuang-xianxia', name: '古装仙侠', re: /古装|仙侠|修仙|玄幻|宫廷|宫斗|王爷|王妃|皇上|将军|奇幻|神话|修真/ },
  { slug: 'xiandai-dushi', name: '现代都市', re: /现代都市|都市|职场|商战|豪门|萌宝|神豪/ },
  { slug: 'chongsheng-minguo', name: '重生民国', re: /重生民国|民国/ },
  { slug: 'chuanyue-niandai', name: '穿越年代', re: /穿越|重生|转生|年代|知青|七零|八零|九零|系统流|末世|末日/ },
  { slug: 'yanqing-zongcai', name: '言情总裁', re: /言情|总裁|恋爱|爱情|甜宠|虐恋|女频|情感|心动/ },
  { slug: 'fanzhuan-shuangju', name: '反转爽剧', re: /爽文|爽剧|反转|逆袭|打脸|虐渣|复仇|战神|赘婿|马甲/ },
  { slug: 'naodong-xuanyi', name: '脑洞悬疑', re: /悬疑|烧脑|推理|惊悚|犯罪|谍战|脑洞/ },
  { slug: 'cabian-duanju', name: '擦边短剧', re: /擦边/ },
  { slug: 'ai-manju', name: 'AI漫剧', re: /漫剧|动漫|动画/ },
];

/** 短剧主分类行 */
function shortRootRow(database) {
  return database.prepare("SELECT id FROM categories WHERE parent_id IS NULL AND name = '短剧'").get();
}

/** 取（或按需新建）某个题材子分类的 id */
function shortGenreCategoryId(database, rootId, genre, allowCreate) {
  const hit = database
    .prepare('SELECT id FROM categories WHERE parent_id = ? AND name = ?')
    .get(rootId, genre.name);
  if (hit) return hit.id;
  if (!allowCreate) return null;
  // 排序按题材表里的先后（古装仙侠 → 现代都市 → …），和源站菜单顺序一致
  const idx = Math.max(0, SHORT_GENRES.indexOf(genre));
  const res = database
    .prepare(
      'INSERT INTO categories (name, slug, parent_id, sort, show_on_home) VALUES (?, ?, ?, ?, 0)',
    )
    .run(genre.name, `duanju-${genre.slug}`, rootId, 200 + idx + 1);
  return Number(res.lastInsertRowid);
}

/** 从源站的类型 / 标签里认出题材 */
function matchShortGenre(item) {
  const text = [
    item && item.type_name,
    item && item.vod_class,
    item && item.vod_tag,
    '',
  ]
    .filter(Boolean)
    .join(',');
  if (!text) return null;
  for (const g of SHORT_GENRES) if (g.re.test(text)) return g;
  return null;
}

/**
 * 分类解析入口：关键词规则 → 多集兜底 → 短剧题材细分。
 * 结果落在「短剧」主分类时，再按题材换到对应子分类（没命中就留在主分类）。
 */
function resolveCategory(database, source, item, opts) {
  const allowCreate = !opts || opts.allowCreate !== false;
  let id = resolveCategoryBase(database, source, item, { allowCreate });
  id = applySeriesGuard(database, id, item);
  if (id == null) return id;
  const root = shortRootRow(database);
  if (!root || root.id !== id) return id;
  const genre = matchShortGenre(item);
  if (!genre) return id;
  // 题材是固定白名单，采集时也允许建（最多 12 个，不会污染分类树）
  return shortGenreCategoryId(database, root.id, genre, true) || id;
}

/**
 * 把「源站栏目是短剧栏目、却落在别的大类里」的影片搬回短剧。
 *
 * 背景：短剧识别原先只认标题/标签里的「短剧」二字和几个固定栏目名，
 * 源站把短剧栏目起成「现代言情 / 悬疑烧脑」这种题材名时整栏都会被电影侧题材规则
 * （SUBGENRE 的 /爱情|言情/、/悬疑|推理/）吃成「爱情片 / 悬疑片」——
 * 实测电影分类第一页 30 条全是短剧（「双生替罪」「契约到期:我的限定男友」…）。
 * 规则修好后，历史入库的片子还留在旧分类里，需要一次性搬回来。
 *
 * 幂等：只搬「当前不在短剧子树下」的影片，重复执行不会动第二次。
 * 不改 updated_at，避免整批挤上首页「最新」。
 */
export function sweepShortColumns(database, { dryRun = true } = {}) {
  const root = shortRootRow(database);
  if (!root) return { moved: 0, groups: [], scanned: 0, dryRun: true };

  // 短剧子树（主分类 + 题材子分类）下的全部分类 id
  const inShortTree = new Set([root.id]);
  let frontier = [root.id];
  while (frontier.length) {
    const rows = database
      .prepare(`SELECT id FROM categories WHERE parent_id IN (${frontier.map(() => '?').join(',')})`)
      .all(...frontier);
    frontier = rows.map((r) => r.id);
    for (const id of frontier) inShortTree.add(id);
  }

  const rows = database.prepare('SELECT id, title, extra, category_id FROM videos').all();
  const upd = database.prepare('UPDATE videos SET category_id = ? WHERE id = ?');
  const counts = new Map();
  const byColumn = new Map();
  const samples = [];
  let moved = 0;
  let scanned = 0;

  database.exec('BEGIN');
  try {
    for (const r of rows) {
      if (inShortTree.has(r.category_id)) continue;
      let item = null;
      try {
        item = JSON.parse(r.extra || '{}');
      } catch {
        continue;
      }
      const typeName = str(item.type_name);
      const cls = str(item.vod_class);
      if (!isShortColumn(typeName) && !isShortSubcat(typeName, cls)) continue;
      scanned += 1;
      const genre = matchShortGenre(item);
      const catId = genre ? shortGenreCategoryId(database, root.id, genre, true) : root.id;
      if (!catId) continue;
      if (!dryRun) {
        moved += Number(upd.run(catId, r.id).changes) || 0;
      } else {
        moved += 1;
      }
      counts.set(genre ? genre.name : '短剧', (counts.get(genre ? genre.name : '短剧') || 0) + 1);
      const colKey = `${typeName || '(无栏目)'}`;
      byColumn.set(colKey, (byColumn.get(colKey) || 0) + 1);
      if (samples.length < 25) {
        samples.push({ id: r.id, title: r.title, column: typeName, to: genre ? genre.name : '短剧' });
      }
    }
    if (dryRun) database.exec('ROLLBACK');
    else database.exec('COMMIT');
  } catch (err) {
    try {
      database.exec('ROLLBACK');
    } catch {}
    throw err;
  }

  return {
    dryRun,
    scanned,
    moved,
    groups: [...counts.entries()].map(([name, n]) => ({ name, moved: n })).sort((a, b) => b.moved - a.moved),
    columns: [...byColumn.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n),
    samples,
  };
}

/** 集数达到这个数、还被判成电影的，按剧集处理 */
const SERIES_MIN_EPISODES = 8;
/** 单集 ≤ 15 分钟的多集片算短剧，超过算电视剧 */
const SERIES_SHORT_SEC = 900;

/** 从 vod_play_url 估算集数（取分段最多的一条线路） */
function itemEpisodeCount(item) {
  const raw = String((item && item.vod_play_url) || '');
  if (!raw) return 0;
  let max = 0;
  for (const group of raw.split('$$$')) {
    let n = 0;
    for (const seg of group.split('#')) {
      if (DIRECT_URL_RE.test(seg)) n += 1;
    }
    if (n > max) max = n;
  }
  return max;
}

/**
 * 电影分支的「多集兜底」。
 * 源站（豆瓣资源尤其）常把剧集标成剧情片 / 喜剧片，于是一部 20 集的电视剧
 * 就挂进了电影分类。集数 ≥ 8 时按单集时长改判：
 * ≤15 分钟 → 短剧，否则 → 电视剧。只在结果落在电影分支内时生效。
 */
function applySeriesGuard(database, categoryId, item) {
  const id = intOrNull(categoryId);
  if (!id) return categoryId;
  const movieRoot = localCategoryIdByName(database, '电影');
  if (!movieRoot || !isUnderCat(database, id, movieRoot)) return id;
  if (itemEpisodeCount(item) < SERIES_MIN_EPISODES) return id;
  // 纪录片栏目剧（人物·故事 / 创新进行时…）标签里带 纪录/纪实 的，别被拆成电视剧
  const all = `${(item && item.type_name) || ''},${(item && item.vod_class) || ''}`;
  if (/纪录|纪实/.test(all)) {
    const doc = localCategoryIdByName(database, '纪录片');
    if (doc) return doc;
  }
  const dur = durationSeconds(item && item.vod_duration);
  const name = dur > 0 && dur <= SERIES_SHORT_SEC ? '短剧' : '电视剧';
  return localCategoryIdByName(database, name) || id;
}


/**
 * 分类是否已停用采集。
 * 禁用分类等于整枝停采：分类自身或任一祖先 disabled=1 都算停用。
 * （collect_off 是旧的「停用采集」开关，后台已不再提供；读到仍按停用处理，兼容历史数据）
 * 分类最多三四十个、层级一般两层，这里按需向上走，不做缓存（缓存会被后台开关打脸）。
 */
export function categoryCollectOff(database, categoryId) {
  return !!categoryBlockReason(database, categoryId);
}

/**
 * 分类为什么不该再采集（用于日志区分原因）：
 *   'collect_off' —— 该分类（或上级）手动点了「停用采集」；
 *   'disabled'    —— 该分类（或上级）被禁用了，禁用本身就包含停止采集。
 * 返回空串表示正常可采。
 */
export function categoryBlockReason(database, categoryId) {
  let cur = intOrNull(categoryId);
  let reason = '';
  for (let depth = 0; cur && depth < 10; depth += 1) {
    const row = database
      .prepare('SELECT parent_id, collect_off, disabled FROM categories WHERE id = ?')
      .get(cur);
    if (!row) return reason;
    if (row.disabled) reason = reason || 'disabled';
    else if (row.collect_off) reason = reason || 'collect_off';
    cur = row.parent_id;
  }
  return reason;
}

/**
 * 采集分类白名单：采集源 config.collectRootIds（顶级分类 id 数组）。
 * 空数组 = 不限制，全部分类都采。
 */
export function collectRootIdsOf(source) {
  const cfg = parseSourceConfig(source);
  const arr = Array.isArray(cfg.collectRootIds) ? cfg.collectRootIds : [];
  const ids = arr.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
  return ids;
}

/** 顺着 parent 往上找到顶级分类 id（分类本身是顶级时返回自己） */
function rootCategoryId(database, categoryId) {
  let cur = intOrNull(categoryId);
  for (let depth = 0; cur && depth < 10; depth += 1) {
    const row = database.prepare('SELECT id, parent_id FROM categories WHERE id = ?').get(cur);
    if (!row) return null;
    if (row.parent_id == null) return row.id;
    cur = row.parent_id;
  }
  return null;
}

/** 把采集源返回的一条数据落库（新增 / 更新 + 重建线路）。搜索补采集也复用它 */
export function upsertCollected(database, source, item, opts = {}) {
  const key = String(item.vod_id ?? '').trim();
  if (!key) return 'failed';

  // 先取出标题：下面算 title_key 要用，不能引用还没初始化完的 fields
  const title = str(item.vod_name);

  // 实时取数（/api/feed）已经通过「手动分类映射」算出了目标分类，显式传进来，
  // 不再走 resolveCategory 的名称猜测；老采集路径不传，行为完全不变。
  const forcedCat = intOrNull(opts.categoryId);
  const fields = {
    category_id: forcedCat ?? resolveCategory(database, source, item, { allowCreate: false }),
    title,
    sub_title: str(item.vod_sub),
    year: intOrNull(item.vod_year),
    area: str(item.vod_area),
    lang: str(item.vod_lang),
    remarks: str(item.vod_remarks),
    poster: str(item.vod_pic),
    backdrop: str(item.vod_pic_slide),
    description: stripHtml(item.vod_content || item.vod_blurb),
    actors: str(item.vod_actor),
    director: str(item.vod_director),
    duration: intOrNull(item.vod_duration),
    rating: item.vod_score === '' || item.vod_score === undefined ? null : num(item.vod_score),
    tags: str(item.vod_class),
    status: 'published',
    source_id: source.id,
    source_key: key,
    // 归一标题键：让「钢铁侠 / 钢铁侠国语 / 钢铁侠（原声版）」在前台合成一部
    title_key: normTitleKey(title),
  };
  if (!title) return 'failed';
  // 分类无法归入任何已有分类的影片不入库，也不自动建类（避免脏分类污染主分类）
  if (fields.category_id == null) return 'skipped';

  // 该分类（或它的上级主分类）被停用采集 / 被禁用 → 整枝不采集，已入库的影片保持原样
  const blocked = categoryBlockReason(database, fields.category_id);
  if (blocked === 'disabled') return 'cat_disabled';
  // 「停用采集」与「只采集某些主分类」是给定时/手动采集用的开关；
  // 实时取数由分类行「指定采集源 + 分类映射」控制，不受这两个旧开关影响。
  if (blocked && !opts.live) return 'cat_off';
  if (!opts.live) {
    const allowedRoots = collectRootIdsOf(source);
    if (allowedRoots.length) {
      const rootId = rootCategoryId(database, fields.category_id);
      if (!rootId || !allowedRoots.includes(rootId)) return 'root_off';
    }
  }

  // 全是云播解析页、连一条直链都没有的片子直接不入库：进了站也播不了
  const lines = parsePlay(item.vod_play_from, item.vod_play_url);
  if (!lines.length) return 'no_direct';

  // 防御：源站返回的字段类型不可控，undefined / NaN 会让 node:sqlite 直接报
  // “Provided value cannot be bound to SQLite parameter”，导致整批采集回滚
  for (const k of Object.keys(fields)) {
    const v = fields[k];
    if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) fields[k] = null;
  }

  const existing = database
    .prepare('SELECT id FROM videos WHERE source_id = ? AND source_key = ?')
    .get(source.id, key);

  // 关键词补采只「补缺」：这条片已经在库里（可能已经归到别的分类）时一律不动，
  // 否则会用关键词补采的分类覆盖掉原本正确的分类归属。
  if (existing && opts.onlyNew) return 'exists';

  // 海报保护：源站这次没给图、或给的是已知挂掉的图床时，
  // ① 已有记录 → 别用空值覆盖掉库里原来能用的海报；
  // ② 新记录 → 先复用同一部片在其它源上的海报（零网络请求）；
  // ③ 仍然缺图 → 排队后台自愈，稍后由其它采集源按片名补一张真图。
  let posterOk = !isBadPoster(fields.poster);
  if (!posterOk) {
    if (existing) {
      const old = database.prepare('SELECT poster FROM videos WHERE id = ?').get(existing.id)?.poster;
      if (!isBadPoster(old)) {
        delete fields.poster; // 保留库里原来能用的海报
        posterOk = true;
      }
    } else {
      const good = pickGroupPoster(database, fields.title_key, title);
      if (good) {
        fields.poster = good;
        posterOk = true;
      }
    }
  }
  if (!posterOk) queuePosterFix(title);

  // 补历史（深采）时不能把老片的时间刷成现在，否则首页「最新」会被十年前的片占满
  const keepTime = !!opts.keepTime;
  let videoId;
  let action;
  if (existing) {
    const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
    database
      .prepare(
        keepTime
          ? `UPDATE videos SET ${sets}, extra = ? WHERE id = ?`
          : `UPDATE videos SET ${sets}, extra = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
      )
      .run(...Object.values(fields), JSON.stringify(item), existing.id);
    videoId = existing.id;
    action = 'updated';
  } else {
    const cols = Object.keys(fields);
    const sql = `INSERT INTO videos (${cols.join(', ')}, extra) VALUES (${cols.map(() => '?').join(', ')}, ?)`;
    const res = database.prepare(sql).run(...Object.values(fields), JSON.stringify(item));
    videoId = Number(res.lastInsertRowid);
    action = 'created';
    if (keepTime) {
      const t = srcTime(item.vod_time || item.vod_time_add);
      if (t) {
        database.prepare('UPDATE videos SET created_at = ?, updated_at = ? WHERE id = ?').run(t, t, videoId);
      }
    }
  }

  replaceLines(videoId, lines);
  // 标签 / 影人索引跟着影片一起更新（详情页标签、主演点进去靠它，LIKE 全表扫描太慢）
  syncTaxonomy(database, videoId, fields.tags, fields.actors, fields.director);
  // 地区筛选索引：源站 area 是自由文本（「大陆」「英国,美国」），
  // 归一后写进 video_areas，分类页的「地区」筛选栏才有候选、才筛得准。
  // 之前漏了这一步，影片库重新采集后索引一直是空的。
  syncAreas(database, videoId, fields.area);
  // 代表行：新记录入库后该标题组的最优行可能换人（标题更短 / 更新更近），重选一次
  syncRep(database, fields.title_key, fields.title);
  return action;
}

/**
 * 执行一次采集（手动 / 定时共用）。失败会抛错，并已写好状态与日志
 *
 * opts.pages    头部增量页数（从第 1 页开始，可带 hours 只取最近更新）
 * opts.deepPages 追加的「补历史」页数：从 opts.cursor 往后翻，跳过最新几页，
 *                专门捞源站历史库存。源站动辄 5000+ 页，只采前 20 页永远是同一批新片。
 * opts.cursor   深采起始页（一般传 sources.collect_cursor）
 * opts.keepTime 深采入库时不刷新 updated_at，避免老片顶到首页「最新」
 */
async function runCollect(source, opts = {}) {
  const headPages = Math.min(MAX_COLLECT_PAGES, Math.max(0, intOrNull(opts.pages) ?? 1));
  const deepPages = Math.min(MAX_DEEP_PAGES, Math.max(0, intOrNull(opts.deepPages) ?? 0));
  const stats = {
    fetched: 0, created: 0, updated: 0, failed: 0, skipped: 0,
    noDirect: 0, catOff: 0, catDisabled: 0, rootOff: 0, deep: 0, lastPage: 0, nextCursor: null,
  };
  const database = db();

  const startCursor = Math.max(1, intOrNull(opts.cursor) ?? 1);
  const plan = [];
  for (let pg = 1; pg <= headPages; pg += 1) plan.push({ pg, hours: opts.hours, deep: false });
  for (let i = 0; i < deepPages; i += 1) plan.push({ pg: startCursor + i, hours: 0, deep: true });
  let nextCursor = startCursor + deepPages;
  let reachedEnd = false;
  const startedAt = Date.now();

  for (const step of plan) {
    // 单次补库限时：某个源站抽风时不能把整个批次拖死，剩下的页留给下一轮
    if (opts.budgetMs && Date.now() - startedAt > opts.budgetMs) {
      nextCursor = step.pg;
      break;
    }
    const pg = step.pg;
    const url = new URL(source.api_url);
    url.searchParams.set('ac', 'videolist');
    url.searchParams.set('pg', String(pg));
    if (!url.searchParams.get('pagesize')) url.searchParams.set('pagesize', '20');
    // 按源站栏目定向采集（苹果CMS 的 t 参数）：父栏目常常是空壳，子栏目（动作片/喜剧片）才有货
    if (opts.typeId) url.searchParams.set('t', String(opts.typeId));
    // 定时采集：只拉最近 N 小时更新的（h 是苹果CMS标准参数，不支持的源会忽略）
    if (step.hours && step.hours > 0) url.searchParams.set('h', String(Math.floor(step.hours)));

    let payload;
    try {
      // 源站翻到几百页后会明显变慢，补历史用独立的、更宽松的超时。
      // 以前这里封顶 20s，导致「解码型」源（多多这类要先解出直链的）深采页
      // 必然超时 → 游标永远停在同一页，日志里反复出现「深采失败页 N」。
      payload = await fetchJson(url.toString(), step.deep ? config.collectDeepTimeoutMs : config.collectTimeoutMs);
    } catch (err) {
      const msg = `第 ${pg} 页请求失败：${err.message}`;
      // 补历史的老页时常超时，不能因为一页挂掉就把整轮扔了；连续 3 页失败才放弃
      // （之前这里写的是 >= 2，与注释不符，慢源经常翻两页就整轮放弃）
      if (step.deep) {
        stats.deepFailed = (stats.deepFailed || 0) + 1;
        // 只记「第一页失败的位置」作为下轮起点：从这里重翻能把后面所有页都覆盖到。
        // 若记最后一页，前面失败那页的内容就永远补不回来了。
        if (stats.deepFailed === 1) nextCursor = pg;
        if (stats.deepFailed >= 3) {
          reachedEnd = false;
          break;
        }
        continue;
      }
      database
        .prepare("UPDATE sources SET last_run_at = datetime('now','localtime'), last_status = 'failed', last_message = ? WHERE id = ?")
        .run(msg, source.id);
      database
        // 线上老库的 collect_logs 默认值还是 datetime('now')（UTC），
        // 必须显式写本地时间，否则后台日志会比北京时间早 8 小时。
        .prepare("INSERT INTO collect_logs (source_id, level, message, stats, created_at) VALUES (?, ?, ?, ?, datetime('now','localtime'))")
        .run(source.id, 'error', msg, JSON.stringify(stats));
      throw badRequest(msg);
    }

    const list = Array.isArray(payload?.list) ? payload.list : [];
    stats.lastPage = pg;
    if (!list.length) {
      if (step.deep) reachedEnd = true;
      break;
    }

    transaction((d) => {
      for (const item of list) {
        stats.fetched += 1;
        if (step.deep) stats.deep += 1;
        try {
          const action = upsertCollected(d, source, item, { keepTime: step.deep });
          if (action === 'created') stats.created += 1;
          else if (action === 'updated') stats.updated += 1;
          else if (action === 'skipped') stats.skipped += 1;
          else if (action === 'no_direct') stats.noDirect += 1;
          else if (action === 'cat_off') stats.catOff += 1;
          else if (action === 'cat_disabled') stats.catDisabled += 1;
          else if (action === 'root_off') stats.rootOff += 1;
          else stats.failed += 1;
        } catch {
          stats.failed += 1;
        }
      }
    });

    // 翻到源站最后一页 → 下一轮从第 1 页重新开始（源站头部一直在变）
    const totalPages = Number(payload.pagecount) || 0;
    if (totalPages && Number(payload.page) >= totalPages) reachedEnd = true;
    if (step.deep && totalPages && pg >= totalPages) reachedEnd = true;
  }

  // 游标落到末尾就回卷，让补库能够循环覆盖整个片库
  if (deepPages > 0 && !opts.noCursor) {
    stats.nextCursor = reachedEnd ? 1 : nextCursor;
    database.prepare('UPDATE sources SET collect_cursor = ? WHERE id = ?').run(stats.nextCursor, source.id);
  } else if (deepPages > 0) {
    stats.nextCursor = reachedEnd ? 1 : nextCursor;
  }

  const message =
    `采集完成：拉取 ${stats.fetched}，新增 ${stats.created}，更新 ${stats.updated}` +
    (stats.deep ? `（其中补历史 ${stats.deep}）` : '') +
    (stats.skipped ? `，跳过(无匹配分类) ${stats.skipped}` : '') +
    (stats.noDirect ? `，跳过(仅云播解析) ${stats.noDirect}` : '') +
    (stats.catOff ? `，跳过(分类已停用) ${stats.catOff}` : '') +
    (stats.catDisabled ? `，跳过(分类已禁用) ${stats.catDisabled}` : '') +
    (stats.rootOff ? `，跳过(未勾选的分类) ${stats.rootOff}` : '') +
    (stats.failed ? `，失败 ${stats.failed}` : '') +
    (stats.deepFailed ? `，深采失败页 ${stats.deepFailed}` : '') +
    (stats.nextCursor != null ? `，下轮从第 ${stats.nextCursor} 页续采` : '');
  database
    .prepare("UPDATE sources SET last_run_at = datetime('now','localtime'), last_status = ?, last_message = ? WHERE id = ?")
    .run(stats.failed ? 'partial' : 'success', message, source.id);
  database
    // 显式写北京时间：表默认值是 UTC（老库遗留），不写会差 8 小时
    .prepare("INSERT INTO collect_logs (source_id, level, message, stats, created_at) VALUES (?, ?, ?, ?, datetime('now','localtime'))")
    .run(source.id, stats.failed ? 'warn' : 'info', message, JSON.stringify(stats));

  // 日志只保留最近 N 条（默认 3000），避免长期定时采集把库撑大
  trimCollectLogs();

  return stats;
}

/**
 * 按主分类补历史。
 *
 * 苹果CMS 的栏目树是个坑：父栏目「电影」下面往往一条都不挂（total=0），
 * 真正有货的是它的子栏目（动作片 5000+、喜剧片 7548、恐怖片 4631…）。
 * 混排翻页时又按更新时间倒序，短剧把前几百页全占了，电影永远排不上来。
 * 所以这里按 t=栏目ID 逐个栏目定向采，每个栏目记自己的页码游标。
 */
export async function backfillByRoot(source, rootName, pagesPerCat) {
  const database = db();
  const root = database
    .prepare('SELECT id, name FROM categories WHERE name = ? AND parent_id IS NULL')
    .get(rootName);
  if (!root) throw badRequest(`本站没有「${rootName}」这个主分类`);

  const url = new URL(source.api_url);
  url.searchParams.set('ac', 'list');
  let payload;
  try {
    payload = await fetchJson(url.toString(), config.collectTimeoutMs);
  } catch (err) {
    throw badRequest(`读取源站栏目失败：${err.message}`);
  }
  const classes = Array.isArray(payload?.class) ? payload.class : [];
  if (!classes.length) throw badRequest('该源不返回栏目表，只能用「补历史」按全量分页补');

  // 用采集时同一套归类逻辑判断栏目归属：栏目名 → 本站分类 → 是否在该主分类子树下
  const targets = [];
  for (const c of classes) {
    const name = str(c.type_name);
    const typeId = intOrNull(c.type_id);
    if (!name || !typeId) continue;
    let catId = null;
    try {
      catId = resolveCategory(database, source, { vod_name: '栏目探测', type_name: name }, { allowCreate: false });
    } catch {
      catId = null;
    }
    if (catId && isUnderCat(database, catId, root.id)) targets.push({ typeId, name });
  }
  if (!targets.length) {
    return { root: rootName, targets: 0, fetched: 0, created: 0, cats: [] };
  }

  const cfg = parseSourceConfig(source);
  const cur = cfg.catCursor && typeof cfg.catCursor === 'object' ? cfg.catCursor : {};
  const cats = [];
  let fetched = 0;
  let created = 0;
  for (const t of targets) {
    const start = Math.max(1, intOrNull(cur[t.typeId]) ?? 1);
    let stats;
    try {
      stats = await runCollect(source, {
        pages: 0,
        deepPages: pagesPerCat,
        cursor: start,
        keepTime: true,
        typeId: t.typeId,
        noCursor: true,
        budgetMs: 60_000,
      });
    } catch (err) {
      cats.push({ name: t.name, typeId: t.typeId, error: err.message });
      continue;
    }
    cur[t.typeId] = stats.nextCursor ?? start + pagesPerCat;
    fetched += stats.fetched;
    created += stats.created;
    cats.push({ name: t.name, typeId: t.typeId, fetched: stats.fetched, created: stats.created, next: cur[t.typeId] });
  }
  cfg.catCursor = cur;
  database.prepare('UPDATE sources SET config = ? WHERE id = ?').run(JSON.stringify(cfg), source.id);
  return { root: rootName, targets: targets.length, fetched, created, cats };
}

export default async function adminRoutes(app) {
  // 所有 /api/admin/** 都需要登录
  app.addHook('preHandler', requireAdmin);

  // ── 概览统计 ────────────────────────────────────────
  app.get('/stats', async () => {
    const database = db();
    const one = (sql, ...args) => database.prepare(sql).get(...args)?.n ?? 0;
    const recent = database
      .prepare(
        `SELECT v.id, v.title, v.status, v.updated_at, v.source_id, c.name AS categoryName
         FROM videos v LEFT JOIN categories c ON c.id = v.category_id
         ORDER BY v.updated_at DESC LIMIT 20`,
      )
      .all();
    return ok({
      videos: one('SELECT COUNT(*) AS n FROM videos'),
      published: one("SELECT COUNT(*) AS n FROM videos WHERE status = 'published'"),
      drafts: one("SELECT COUNT(*) AS n FROM videos WHERE status <> 'published'"),
      categories: one('SELECT COUNT(*) AS n FROM categories'),
      sources: one('SELECT COUNT(*) AS n FROM sources'),
      episodes: one('SELECT COUNT(*) AS n FROM episodes'),
      favorites: one('SELECT COUNT(*) AS n FROM favorites'),
      history: one('SELECT COUNT(*) AS n FROM watch_history'),
      viewTotal: one('SELECT COALESCE(SUM(views), 0) AS n FROM videos'),
      recent,
    });
  });

  // ── 影片列表 ────────────────────────────────────────
  app.get('/videos', async (request) => {
    const database = db();
    const { page, size, offset } = parsePaging(request.query, { defaultSize: 20, maxSize: 200 });
    const { where, params } = buildVideoFilter(request.query, 'v');

    // 「同片合并」视图：title_key 相同的一组只显示代表行，并在每行标出这组有几个源。
    // 按来源筛选时自动关掉合并——代表行可能属于别的源，否则该源的片子会凭空消失。
    const dedupe = request.query.dedupe === '1' && !request.query.source;
    const baseWhere = where.join(' AND ');
    if (dedupe) where.push('v.rep = 1');
    const whereSql = where.join(' AND ');
    const total = database
      .prepare(`SELECT COUNT(*) AS n FROM videos v WHERE ${whereSql}`)
      .get(...params).n;
    const totalAll = dedupe
      ? database.prepare(`SELECT COUNT(*) AS n FROM videos v WHERE ${baseWhere}`).get(...params).n
      : null;

    const items = database
      .prepare(
        `SELECT v.id, v.title, v.year, v.status, v.poster, v.rating, v.views,
                v.is_recommend AS isRecommend, v.is_slider AS isSlider,
                v.updated_at AS updatedAt, v.source_id AS sourceId,
                c.id AS categoryId, c.name AS categoryName,
                (SELECT COUNT(*) FROM videos x
                  WHERE x.title_key IS NOT NULL AND x.title_key <> '' AND x.title_key = v.title_key) AS sourceCount,
                (SELECT COUNT(*) FROM play_lines l WHERE l.video_id = v.id) AS lineCount,
                (SELECT COUNT(*) FROM episodes e JOIN play_lines l ON l.id = e.line_id
                  WHERE l.video_id = v.id) AS episodeCount
         FROM videos v LEFT JOIN categories c ON c.id = v.category_id
         WHERE ${whereSql}
         ORDER BY v.updated_at DESC, v.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, size, offset);

    // 后台表格以前直接把源站外链塞给浏览器，youkupic 这类图床直连必裂，
    // 看起来就像「没采集到图片」。统一改走本站代理（含豆瓣兜底）。
    const cards = items.map((v) => ({ ...v, poster: proxied(v.poster, v.title, v.year) }));
    return ok({ items: cards, total, totalAll, dedupe, page, size, pages: Math.ceil(total / size) });
  });

  // ── 影片详情（编辑用）───────────────────────────────
  app.get('/videos/:id', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('影片不存在');
    const v = db().prepare('SELECT * FROM videos WHERE id = ?').get(id);
    if (!v) throw notFound('影片不存在');
    return ok({ video: v, playLines: loadLines(id) });
  });

  // ── 新增影片 ────────────────────────────────────────
  app.post('/videos', async (request) => {
    const body = request.body || {};
    const fields = readVideoBody(body);
    if (!fields.title) throw badRequest('标题不能为空');

    const id = transaction((database) => {
      const cols = Object.keys(fields);
      const sql = `INSERT INTO videos (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
      const res = database.prepare(sql).run(...Object.values(fields));
      const newId = Number(res.lastInsertRowid);
      if (Array.isArray(body.playLines)) replaceLines(newId, body.playLines);
      syncAreas(database, newId, fields.area);
      return newId;
    });

    return ok({ id });
  });

  // ── 批量删除（按 ids 或按筛选条件）──────────────────
  app.post('/videos/batch-delete', async (request) => {
    const body = request.body || {};
    let whereSql;
    let params;
    if (Array.isArray(body.ids)) {
      const ids = body.ids.map(intOrNull).filter(Boolean);
      if (!ids.length) throw badRequest('没有选中任何影片');
      whereSql = `id IN (${ids.map(() => '?').join(', ')})`;
      params = ids;
    } else {
      // 按条件清理：必须显式 confirm，且至少一个条件
      if (!body.confirm) throw badRequest('批量清理需要明确确认');
      const hasCondition = body.keyword || body.status || body.category || body.source || num(body.beforeDays, 0) > 0;
      if (!hasCondition) throw badRequest('请至少设置一个清理条件');
      const f = buildVideoFilter(body, '');
      whereSql = f.where.join(' AND ');
      params = f.params;
    }
    // 删前记下涉及的标题组：删掉的若正好是代表行，整组会从列表里消失，删完要重选
    const repKeys = repKeysByWhere(db(), whereSql, params);
    const res = db().prepare(`DELETE FROM videos WHERE ${whereSql}`).run(...params);
    // 顺手清掉标签 / 影人索引里的孤儿行（外键级联默认不生效，靠这里兜底）
    db().exec('DELETE FROM video_tags WHERE video_id NOT IN (SELECT id FROM videos)');
    db().exec('DELETE FROM video_people WHERE video_id NOT IN (SELECT id FROM videos)');
    syncRepsFor(db(), repKeys);
    return ok({ deleted: Number(res.changes) });
  });

  // ── 批量设置分类 ────────────────────────────────────
  app.post('/videos/batch-category', async (request) => {
    const body = request.body || {};
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(intOrNull).filter(Boolean);
    if (!ids.length) throw badRequest('没有选中任何影片');
    const catId = intOrNull(body.categoryId);
    if (catId && !db().prepare('SELECT id FROM categories WHERE id = ?').get(catId)) {
      throw badRequest('分类不存在');
    }
    const res = db()
      .prepare(
        `UPDATE videos SET category_id = ? WHERE id IN (${ids.map(() => '?').join(', ')})`,
      )
      .run(catId, ...ids);
    return ok({ updated: Number(res.changes) });
  });

  // ── 修改影片 ────────────────────────────────────────
  app.put('/videos/:id', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('影片不存在');
    const exists = db().prepare('SELECT id FROM videos WHERE id = ?').get(id);
    if (!exists) throw notFound('影片不存在');

    const body = request.body || {};
    const fields = readVideoBody(body);
    if ('title' in body && !fields.title) throw badRequest('标题不能为空');

    // 改标题会换 title_key：旧组少了一条、新组多了一条，两边的代表行都要重选
    const prev = db().prepare('SELECT title_key, title FROM videos WHERE id = ?').get(id);

    transaction((database) => {
      if (Object.keys(fields).length) {
        const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
        database
          .prepare(`UPDATE videos SET ${sets}, updated_at = datetime('now','localtime') WHERE id = ?`)
          .run(...Object.values(fields), id);
      } else {
        database.prepare("UPDATE videos SET updated_at = datetime('now','localtime') WHERE id = ?").run(id);
      }
      if (Array.isArray(body.playLines)) replaceLines(id, body.playLines);
      if (prev) syncRep(database, prev.title_key, prev.title);
      if (fields.title_key || fields.title) {
        syncRep(database, fields.title_key || prev?.title_key, fields.title || prev?.title);
      }
    });

    return ok({ id });
  });

  // ── 删除影片 ────────────────────────────────────────
  app.delete('/videos/:id', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('影片不存在');
    const repKeys = repKeysOf(db(), [id]);
    const res = db().prepare('DELETE FROM videos WHERE id = ?').run(id);
    if (!res.changes) throw notFound('影片不存在');
    db().prepare('DELETE FROM video_tags WHERE video_id = ?').run(id);
    db().prepare('DELETE FROM video_people WHERE video_id = ?').run(id);
    syncRepsFor(db(), repKeys);
    return ok({ deleted: Number(res.changes) });
  });

  // ── 线路与集数 ──────────────────────────────────────
  app.post('/videos/:id/lines', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('影片不存在');
    const body = request.body || {};
    const name = str(body.name) || '新线路';
    const flag = str(body.flag) || 'm3u8';
    const max = db().prepare('SELECT COALESCE(MAX(sort), -1) AS s FROM play_lines WHERE video_id = ?').get(id).s;
    const res = db()
      .prepare('INSERT INTO play_lines (video_id, flag, name, sort) VALUES (?, ?, ?, ?)')
      .run(id, flag, name, Number(max) + 1);
    return ok({ id: Number(res.lastInsertRowid) });
  });

  app.delete('/lines/:id', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('线路不存在');
    const res = db().prepare('DELETE FROM play_lines WHERE id = ?').run(id);
    if (!res.changes) throw notFound('线路不存在');
    return ok({ deleted: Number(res.changes) });
  });

  app.delete('/episodes/:id', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('集数不存在');
    const res = db().prepare('DELETE FROM episodes WHERE id = ?').run(id);
    if (!res.changes) throw notFound('集数不存在');
    return ok({ deleted: Number(res.changes) });
  });

  // ── 分类 ────────────────────────────────────────────
  app.get('/categories', async () => {
    const database = db();
    const rows = database
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM videos v WHERE v.category_id = c.id) AS videoCount
         FROM categories c ORDER BY c.sort ASC, c.id ASC`,
      )
      .all();
    return ok({ items: rows });
  });

  app.post('/categories', async (request) => {
    const body = request.body || {};
    const name = str(body.name);
    if (!name) throw badRequest('分类名称不能为空');
    // 自动补建子分类专用（网页版「添加采集源」勾选后调用）：
    // 「已存在」按【全站】判定 —— 任意主分类下、由任意采集源创建、含停用/停采的同名分类
    // 都算已存在，直接复用、不再插入第二行，从根上杜绝「相同子分类」。
    // 归一化口径与前端一致：NFKC（全角转半角）+ 去所有空白 + 英文小写。
    // 手动新增分类不带 uniqueName，仍允许在不同主分类下建同名，行为不变。
    if (body.uniqueName === true) {
      const norm = (v) => String(v || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
      const key = norm(name);
      const hit = db()
        .prepare('SELECT id, slug, name FROM categories')
        .all()
        .find((r) => norm(r.name) === key);
      if (hit) return ok({ id: hit.id, slug: hit.slug, existed: true });
    }
    let slug = str(body.slug) || toSlug(name);
    const dup = db().prepare('SELECT id FROM categories WHERE slug = ?').get(slug);
    if (dup) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
    const res = db()
      .prepare(
        `INSERT INTO categories (name, slug, parent_id, sort, icon, description, show_on_home, source_ids, feed_keywords, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        name,
        slug,
        intOrNull(body.parentId ?? body.parent_id),
        intOrNull(body.sort) ?? 0,
        str(body.icon),
        str(body.description),
        body.showOnHome === false || body.show_on_home === 0 ? 0 : 1,
        serializeSourceIds(body.sourceIds ?? body.source_ids),
        str(body.feedKeywords ?? body.feed_keywords) || '',
        'video',
      );
    return ok({ id: Number(res.lastInsertRowid), slug });
  });

  /**
   * 短剧按采集源建立子分类，并把已入库的短剧影片搬进对应子分类。
   * 幂等：反复点只会新增缺失的子分类、搬走还留在主分类上的影片。
   */

  app.put('/categories/:id', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('分类不存在');
    const body = request.body || {};
    const sets = [];
    const params = [];
    if ('name' in body) {
      const name = str(body.name);
      if (!name) throw badRequest('分类名称不能为空');
      sets.push('name = ?');
      params.push(name);
    }
    if ('slug' in body && str(body.slug)) {
      sets.push('slug = ?');
      params.push(str(body.slug));
    }
    if ('parentId' in body || 'parent_id' in body) {
      const pid = intOrNull(body.parentId ?? body.parent_id);
      if (pid === id) throw badRequest('不能把自己设为父分类');
      sets.push('parent_id = ?');
      params.push(pid);
    }
    if ('sort' in body) {
      sets.push('sort = ?');
      params.push(intOrNull(body.sort) ?? 0);
    }
    if ('icon' in body) {
      sets.push('icon = ?');
      params.push(str(body.icon));
    }
    if ('description' in body) {
      sets.push('description = ?');
      params.push(str(body.description));
    }
    // 「指定采集源」：所有分类（主/子、内置/自定义）一样可编辑
    let newSourceIds = null;
    if ('sourceIds' in body || 'source_ids' in body) {
      newSourceIds = serializeSourceIds(body.sourceIds ?? body.source_ids);
      sets.push('source_ids = ?');
      params.push(newSourceIds);
    }
    if ('showOnHome' in body || 'show_on_home' in body) {
      const v = body.showOnHome ?? body.show_on_home;
      sets.push('show_on_home = ?');
      params.push(v ? 1 : 0);
    }
    // 关键词补采词表：空 = 按分类名自动推导，'-' = 关闭，其它 = 逗号分隔的自定义词
    if ('feedKeywords' in body || 'feed_keywords' in body) {
      sets.push('feed_keywords = ?');
      params.push(str(body.feedKeywords ?? body.feed_keywords) || '');
    }
    // 禁用分类 = 前台下架 + 停止该分类（含子分类）的采集（没有单独的「停用采集」了）。
    // 只允许禁主分类：子分类跟着上级整枝禁用/启用，不给单独开关。
    if ('disabled' in body || 'disable' in body) {
      const v = body.disabled ?? body.disable;
      if (v) {
        const c = db().prepare('SELECT parent_id AS parentId FROM categories WHERE id = ?').get(id);
        if (c && c.parentId != null) throw badRequest('只能禁用主分类，子分类会随上级一起禁用');
      }
      sets.push('disabled = ?');
      params.push(v ? 1 : 0);
    }
    // 主分类改了「指定采集源」且勾选同步时，把它整棵子树（所有子分类）的 source_ids
    // 一并设成同款——用户规则：主分类指定了采集源，下面的子分类也要用一样的。
    // 递归 CTE 一次性把所有后代刷成父级同款，多层级也覆盖。
    const cascade = (body.cascadeSources === true) && newSourceIds !== null;
    if (!sets.length && !cascade) return ok({ id });
    let cascaded = 0;
    if (cascade) {
      const r = db()
        .prepare(
          `WITH RECURSIVE sub(id) AS (
             SELECT id FROM categories WHERE parent_id = ?
             UNION ALL
             SELECT c.id FROM categories c JOIN sub ON c.parent_id = sub.id
           )
           UPDATE categories SET source_ids = ? WHERE id IN (SELECT id FROM sub)`,
        )
        .run(id, newSourceIds);
      cascaded = r.changes;
    }
    if (sets.length) {
      params.push(id);
      const res = db().prepare(`UPDATE categories SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      if (!res.changes && cascaded === 0) throw notFound('分类不存在');
    }
    // 首页聚合有 5 分钟缓存，分类一改（停采集/禁用/改名）立即失效，免得后台点了前台没反应
    clearCache('home');
    clearCache('rank'); // 榜单的标题分组也是缓存的，分类一改要一起失效
    clearCache('categories'); // 分类计数缓存同样要立即失效
    clearCache('facets'); // 筛选候选（地区/年份）也是缓存的，分类一改要一起失效
    return ok({ id, cascaded });
  });

  /**
   * 禁用 / 启用主分类（对外接口）：
   *   POST /api/admin/categories/:id/disable
   *   POST /api/admin/categories/:id/enable
   * 禁用 = 前台下架（分类入口/列表/首页/搜索都不出现）+ 停止该分类整枝的采集。
   * 数据与播放地址都保留，随时可启用回来。
   */
  async function setCategoryDisabled(id, disabled) {
    const database = db();
    const c = database
      .prepare('SELECT id, name, parent_id AS parentId, disabled FROM categories WHERE id = ?')
      .get(id);
    if (!c) throw notFound('分类不存在');
    if (c.parentId != null) throw badRequest('只能禁用主分类，子分类随上级一起禁用/启用');
    database.prepare('UPDATE categories SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, id);
    clearCache('home');
    clearCache('rank'); // 榜单的标题分组也是缓存的，分类一改要一起失效
    clearCache('categories'); // 分类计数缓存同样要立即失效
    clearCache('facets'); // 筛选候选（地区/年份）也是缓存的，分类一改要一起失效
    return ok({ id: c.id, name: c.name, disabled: !!disabled, collectBlocked: !!disabled });
  }

  app.post('/categories/:id/disable', async (request) =>
    setCategoryDisabled(intOrNull(request.params.id), true),
  );
  app.post('/categories/:id/enable', async (request) =>
    setCategoryDisabled(intOrNull(request.params.id), false),
  );

  app.delete('/categories/:id', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('分类不存在');
    // 影片只挂最末级分类，所以主分类自身计数恒为 0；必须连子孙一起算，
    // 否则删「电影」时守卫放行 → 级联删掉全部子分类、影片全变未分类（数据不可恢复）。
    const subtree = categorySubtreeIds(db(), id);
    const ids = subtree.length ? subtree : [id];
    const used = db()
      .prepare(`SELECT COUNT(*) AS n FROM videos WHERE category_id IN (${ids.map(() => '?').join(',')})`)
      .get(...ids).n;
    if (used > 0) throw badRequest(`该分类下还有 ${used} 部影片，请先移动或删除`);
    const res = db().prepare('DELETE FROM categories WHERE id = ?').run(id);
    if (!res.changes) throw notFound('分类不存在');
    clearCache('home');
    clearCache('rank');
    clearCache('categories');
    clearCache('facets'); // 删分类后首页/榜单/分类树/筛选候选都要立即失效
    return ok({ deleted: Number(res.changes) });
  });

  // ── 站点设置 ────────────────────────────────────────
  app.get('/settings', async () => ok(getSettings(SETTING_KEYS)));

  app.put('/settings', async (request) => {
    const body = request.body || {};
    let liveTouched = false;
    for (const key of SETTING_KEYS) {
      if (key in body) {
        setSetting(key, String(body[key] ?? ''));
        if (key === 'iptv') liveTouched = true;
      }
    }
    // 直播源/EPG 配置一变就清缓存，否则删掉的频道还会被旧缓存吐给前台
    if (liveTouched) clearLiveCache();
    return ok(getSettings(SETTING_KEYS));
  });

  // ── 采集源 ──────────────────────────────────────────
  app.get('/sources', async () => {
    const rows = db()
      .prepare(
        `SELECT s.*,
                (SELECT COUNT(*) FROM videos v WHERE v.source_id = s.id) AS videoCount
         FROM sources s ORDER BY s.id ASC`,
      )
      .all();
    return ok({ items: rows.map((r) => ({ ...r, isPrimary: Number(r.id) === Number(publicPrimary(db()).sourceId) })) });
  });

  // ── 固定主采集源 ────────────────────────────────────────────────
  // 规则：测速只在管理员显式点「测速并固定主源」时跑一次，结果写进 settings
  // 长期固定；播放链路只读主源，绝不测速、绝不自动换源。
  // 静态路由必须放在 /sources/:id 之前，避免被参数路由吞掉。
  app.get('/sources/primary', async () => {
    const rows = db()
      .prepare(
        `SELECT id, name, enabled, latency_ms AS latencyMs,
                line_direct AS lineDirect, line_total AS lineTotal
         FROM sources ORDER BY id ASC`,
      )
      .all();
    return ok({
      primary: publicPrimary(db()),
      candidates: rows.map((r) => ({
        id: r.id,
        name: r.name,
        enabled: !!r.enabled,
        ms: Number.isFinite(r.latencyMs) ? r.latencyMs : -1,
        directLines: Number.isFinite(r.lineDirect) ? r.lineDirect : -1,
        lines: Number.isFinite(r.lineTotal) ? r.lineTotal : 0,
      })),
    });
  });

  /** 一次性测速 → 挑最快且能直连的源 → 固定为主源 */
  app.post('/sources/pick-primary', async () => {
    ensureLatencyColumn(db());
    const result = await pickFastestPrimary(db(), runSpeedTest);
    return ok({ ...result, primary: result.primary || publicPrimary(db()) });
  });

  /** 手动指定主源（不测速） */
  app.post('/sources/:id/set-primary', async (request) => {
    const id = Number.parseInt(request.params.id, 10);
    const row = db().prepare('SELECT id, name FROM sources WHERE id = ?').get(id);
    if (!row) throw notFound('采集源不存在');
    setPrimarySource(id);
    return ok(publicPrimary(db()));
  });

  /** 取消固定，退回「按已测速延迟自动挑最快」 */
  app.post('/sources/primary/clear', async () => {
    clearPrimarySource();
    return ok(publicPrimary(db()));
  });

  // ── 批量导出采集源（仅导出可配置字段，不含内部运行态）─────────────
  app.get('/sources/export', async () => {
    const rows = db()
      .prepare(
        `SELECT name, type, api_url, category_map, config, enabled, auto_collect, interval_minutes
         FROM sources ORDER BY id ASC`,
      )
      .all();
    const items = rows.map((s) => {
      let map = null;
      if (s.category_map) {
        try { map = JSON.parse(s.category_map); } catch { map = s.category_map; }
      }
      return {
        name: s.name,
        type: s.type || 'apple_cms',
        api_url: s.api_url,
        category_map: map,
        config: s.config || null,
        enabled: s.enabled === 1,
        auto_collect: s.auto_collect === 1,
        interval_minutes: s.interval_minutes,
      };
    });
    return ok({ items, count: items.length, exportedAt: localIso() });
  });

  // ── 批量导入采集源（按 name+api_url 去重，已存在的跳过）─────────────
  app.post('/sources/import', async (request) => {
    const body = request.body || {};
    const list = Array.isArray(body) ? body : body.items || body.sources;
    if (!Array.isArray(list)) throw badRequest('请提供采集源数组（JSON）');
    let imported = 0;
    let skipped = 0;
    for (const src of list) {
      const name = str(src.name);
      const apiUrl = str(src.apiUrl ?? src.api_url);
      if (!name || !apiUrl) continue;
      const exists = db()
        .prepare('SELECT id FROM sources WHERE name = ? AND api_url = ?')
        .get(name, apiUrl);
      if (exists) { skipped++; continue; }
      const cm = src.category_map;
      const cmStr = cm == null ? null : (typeof cm === 'object' ? JSON.stringify(cm) : String(cm));
      const cfg = src.config;
      const cfgStr = cfg == null ? null : (typeof cfg === 'object' || typeof cfg === 'array' ? JSON.stringify(cfg) : String(cfg));
      db()
        .prepare(
          `INSERT INTO sources (name, type, api_url, category_map, config, enabled, auto_collect, interval_minutes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          name,
          str(src.type) || 'apple_cms',
          apiUrl,
          cmStr,
          cfgStr,
          src.enabled === false ? 0 : 1,
          src.auto_collect ? 1 : 0,
          intOrNull(src.interval_minutes) ?? 360,
        );
      imported++;
    }
    return ok({ imported, skipped, total: imported + skipped });
  });

  app.post('/sources', async (request) => {
    const body = request.body || {};
    const name = str(body.name);
    const apiUrl = str(body.apiUrl ?? body.api_url);
    if (!name || !apiUrl) throw badRequest('名称和接口地址必填');
    const res = db()
      .prepare(
        `INSERT INTO sources (name, type, api_url, art_api, category_map, config, enabled, auto_collect, interval_minutes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        name,
        str(body.type) || 'apple_cms',
        apiUrl,
        // 文章/图库/小说接口；留空则由 api_url 自动推导（provide/vod → provide/art）
        str(body.artApi ?? body.art_api) || null,
        body.categoryMap ? JSON.stringify(body.categoryMap) : str(body.category_map),
        body.config ? String(body.config) : str(body.config),
        body.enabled === false ? 0 : 1,
        body.autoCollect ? 1 : 0,
        intOrNull(body.intervalMinutes ?? body.interval_minutes) ?? 360,
      );
    return ok({ id: Number(res.lastInsertRowid) });
  });

  app.put('/sources/:id', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('采集源不存在');
    const body = request.body || {};
    const sets = [];
    const params = [];
    if ('name' in body) {
      sets.push('name = ?');
      params.push(str(body.name));
    }
    if ('apiUrl' in body || 'api_url' in body) {
      sets.push('api_url = ?');
      params.push(str(body.apiUrl ?? body.api_url));
    }
    if ('artApi' in body || 'art_api' in body) {
      sets.push('art_api = ?');
      params.push(str(body.artApi ?? body.art_api) || null);
    }
    if ('categoryMap' in body) {
      sets.push('category_map = ?');
      params.push(body.categoryMap ? JSON.stringify(body.categoryMap) : null);
    } else if ('category_map' in body) {
      sets.push('category_map = ?');
      params.push(str(body.category_map));
    }
    if ('config' in body) {
      sets.push('config = ?');
      params.push(body.config ? String(body.config) : null);
    }
    if ('enabled' in body) {
      sets.push('enabled = ?');
      params.push(body.enabled ? 1 : 0);
    }
    if ('autoCollect' in body || 'auto_collect' in body) {
      sets.push('auto_collect = ?');
      params.push(body.autoCollect || body.auto_collect ? 1 : 0);
    }
    if ('intervalMinutes' in body || 'interval_minutes' in body) {
      sets.push('interval_minutes = ?');
      params.push(intOrNull(body.intervalMinutes ?? body.interval_minutes) ?? 360);
    }
    if (!sets.length) return ok({ id });
    params.push(id);
    const res = db().prepare(`UPDATE sources SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    if (!res.changes) throw notFound('采集源不存在');
    return ok({ id });
  });

  app.delete('/sources/:id', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('采集源不存在');
    const res = db().prepare('DELETE FROM sources WHERE id = ?').run(id);
    if (!res.changes) throw notFound('采集源不存在');
    return ok({ deleted: Number(res.changes) });
  });

  // ── 单源测速：只测这一个，把延迟写回 sources.latency_ms ──
  app.post('/sources/:id/speedtest', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('采集源不存在');
    const database = db();
    const source = database.prepare('SELECT id, name, api_url AS apiUrl FROM sources WHERE id = ?').get(id);
    if (!source) throw notFound('采集源不存在');
    const r = await measureSource(source, { rounds: 2 });
    ensureLatencyColumn(database);
    database
      .prepare(
        'UPDATE sources SET latency_ms = ?, direct_count = ?, link_total = ?, line_direct = ?, line_total = ? WHERE id = ?',
      )
      .run(
        r.ok ? r.ms : -1,
        r.ok ? r.direct : -1,
        r.ok ? r.links : 0,
        r.ok ? r.directLines ?? 0 : -1,
        r.ok ? r.lines ?? 0 : 0,
        id,
      );
    return ok({
      id,
      name: source.name,
      ms: r.ms,
      ok: r.ok,
      error: r.error || '',
      slow: !r.ok || r.ms > SLOW_MS,
      thresholdMs: SLOW_MS,
      fast: r.ok && r.ms < FAST_MS,
      fastMs: FAST_MS,
      direct: r.direct,
      links: r.links,
      parser: r.parser,
      directLines: r.directLines || 0,
      lines: r.lines || 0,
      sampled: r.sampled || 0,
      linkText: linkLabel(r.directLines || 0, r.lines || 0, r.parser).text,
    });
  });

  // ── 执行采集（手动）─────────────────────────────────
  app.post('/sources/:id/collect', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('采集源不存在');
    const source = db().prepare('SELECT * FROM sources WHERE id = ?').get(id);
    if (!source) throw notFound('采集源不存在');
    if (source.type !== 'apple_cms') throw badRequest('目前只支持苹果CMS v10 JSON 接口');
    const stats = await runCollect(source, { pages: request.body?.pages });
    return ok(stats);
  });

  /**
   * 补历史：从游标页往后翻 N 页，把源站的老片库存捞进来。
   * 这是「站里只有 100 多部电影」的解法——源站有 5000+ 页，只采前 20 页永远是同一批新片。
   */
  app.post('/sources/:id/backfill', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('采集源不存在');
    const source = db().prepare('SELECT * FROM sources WHERE id = ?').get(id);
    if (!source) throw notFound('采集源不存在');
    if (source.type !== 'apple_cms') throw badRequest('目前只支持苹果CMS v10 JSON 接口');
    const pages = Math.min(MAX_DEEP_PAGES, Math.max(1, intOrNull(request.body?.pages) ?? 60));
    const cursor = Math.max(1, intOrNull(request.body?.cursor) ?? (Number(source.collect_cursor) || 1));
    const stats = await runCollect(source, { pages: 0, deepPages: pages, cursor, keepTime: true });
    return ok(stats);
  });

  /** 全部启用源一起补历史（串行，避免同时打 20 多个源站） */
  app.post('/sources/backfill-all', async (request) => {
    const pages = Math.min(MAX_DEEP_PAGES, Math.max(1, intOrNull(request.body?.pages) ?? 40));
    const sources = db().prepare('SELECT * FROM sources WHERE enabled = 1 AND type = ? ORDER BY id').all('apple_cms');
    const results = [];
    for (const source of sources) {
      try {
        const stats = await runCollect(source, {
          pages: 0,
          deepPages: pages,
          cursor: Math.max(1, Number(source.collect_cursor) || 1),
          keepTime: true,
        });
        results.push({ id: source.id, name: source.name, ok: true, ...stats });
      } catch (err) {
        results.push({ id: source.id, name: source.name, ok: false, error: err.message });
      }
    }
    const created = results.reduce((n, r) => n + (r.created || 0), 0);
    const fetched = results.reduce((n, r) => n + (r.fetched || 0), 0);
    return ok({ sources: results.length, fetched, created, results });
  });

  /** 按主分类补库：只补某个主分类（电影/电视剧/动漫…）下的源站栏目，每栏目往后翻 N 页 */
  app.post('/sources/:id/backfill-cats', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('采集源不存在');
    const source = db().prepare('SELECT * FROM sources WHERE id = ?').get(id);
    if (!source) throw notFound('采集源不存在');
    if (source.type !== 'apple_cms') throw badRequest('目前只支持苹果CMS v10 JSON 接口');
    const root = str(request.body?.root) || '电影';
    const pages = Math.min(MAX_DEEP_PAGES, Math.max(1, intOrNull(request.body?.pages) ?? 20));
    return ok(await backfillByRoot(source, root, pages));
  });

  /** 全部启用源按主分类补库（串行） */
  app.post('/sources/backfill-cats-all', async (request) => {
    const root = str(request.body?.root) || '电影';
    const pages = Math.min(MAX_DEEP_PAGES, Math.max(1, intOrNull(request.body?.pages) ?? 20));
    const sources = db().prepare('SELECT * FROM sources WHERE enabled = 1 AND type = ? ORDER BY id').all('apple_cms');
    const results = [];
    for (const source of sources) {
      try {
        const r = await backfillByRoot(source, root, pages);
        results.push({ id: source.id, name: source.name, ok: true, ...r });
      } catch (err) {
        results.push({ id: source.id, name: source.name, ok: false, error: err.message });
      }
    }
    return ok({
      root,
      sources: results.length,
      fetched: results.reduce((n, r) => n + (r.fetched || 0), 0),
      created: results.reduce((n, r) => n + (r.created || 0), 0),
      results,
    });
  });

  // ── 重新归类：把该源已采集影片按最新映射重新分一次类 ──
  // ── 短剧归位：把落在电影/电视剧等大类里的短剧搬回短剧 ──────
  // 规则补全后，历史入库的短剧还留在旧分类里，需要一次性搬回来。
  // 默认只预览（dryRun），必须显式传 dryRun:false 才真的写库。
  // ── 重建地区筛选索引 ──────────────────────────────────────
  // 老数据 / 备份恢复 / 早期版本采集的影片没有 video_areas 记录，
  // 分类页的「地区」筛选栏会因候选为空而整行消失。这里全量重建一次。
  // 之后新采集的影片由 syncAreas 自动写索引，一般不需要再点。
  app.post('/maintenance/rebuild-areas', async () => {
    const database = db();
    const rows = database
      .prepare("SELECT id, area FROM videos WHERE area IS NOT NULL AND TRIM(area) <> ''")
      .all();
    let indexed = 0;
    transaction((d) => {
      d.exec('DELETE FROM video_areas');
      const ins = d.prepare('INSERT OR IGNORE INTO video_areas (video_id, area) VALUES (?, ?)');
      for (const r of rows) {
        for (const a of regionsOf(r.area)) {
          ins.run(r.id, a);
          indexed += 1;
        }
      }
    });
    const stat = database
      .prepare('SELECT COUNT(*) c, COUNT(DISTINCT area) d FROM video_areas')
      .get();
    clearCache('facets'); // 筛选候选缓存 5 分钟，重建后要立刻生效
    return ok({ videos: rows.length, indexed, rows: stat.c, areas: stat.d });
  });

  // ── 重建同片归并：归一标题键 + 代表行 ──────────────────────────
  // 规则升级、手改片名、新增采集源后，一键让全库按最新规则重新归组。
  // 不删任何影片记录：多源各留一条是「换源」的基础，只是列表一组只显示一张卡，
  // 详情页 /sources 会把同组所有源的线路一起列出来。
  app.post('/maintenance/rebuild-title-keys', async () => {
    const r = recomputeTitleKeys(db(), { force: true });
    clearCache(); // 首页 / 榜单 / 列表 / 分类计数都缓存了旧分组
    return ok({
      ...r,
      merged: Math.max(0, r.groupsBefore - r.groupsAfter),
    });
  });

  // ── 自动补采海报状态：浏览到缺图片后队列会自动回源补真地址，这里给后台看进度 ──
  app.get('/maintenance/poster-auto-stats', async () => {
    const s = posterAutoStats();
    try {
      s.badRows = db()
        .prepare(
          `SELECT COUNT(*) AS n FROM videos
            WHERE poster IS NULL OR TRIM(poster) = '' OR poster LIKE '%youkupic%'`,
        )
        .get()?.n ?? 0;
    } catch {
      s.badRows = 0;
    }
    return ok(s);
  });

  // ── 修复缺失海报：把空图 / 已知挂掉图床 / 实测下载失败的图换成能打开的真图 ──
  // 只改 poster、backdrop，不动线路和分类；修完同片组内所有坏行一起换。
  // root 可传 'all'、主分类名称（如「电影」）或分类 id；probe=true 会额外
  // 实测「看起来正常但本站没缓存」的海报，找出隐性裂图。
  app.post('/maintenance/fix-posters', async (request) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const r = await fixPosters(db(), {
      root: str(body.root) || 'all',
      limit: Math.min(40, Math.max(1, intOrNull(body.limit) ?? 10)),
      probe: body.probe === true,
      ignoreCooldown: body.ignoreCooldown === true,
      extraBadUrls: failedPosterUrls(),
      isHealthy: isPosterCached,
    });
    clearCache(); // 卡片里带 poster，缓存里的旧地址要一起失效
    return ok(r);
  });

  app.post('/maintenance/sweep-short-dramas', async (request) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const dryRun = body.dryRun !== false;
    return ok(sweepShortColumns(db(), { dryRun }));
  });

  app.post('/sources/:id/recategorize', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('采集源不存在');
    const source = db().prepare('SELECT * FROM sources WHERE id = ?').get(id);
    if (!source) throw notFound('采集源不存在');
    const rows = db().prepare('SELECT id, extra FROM videos WHERE source_id = ?').all(id);    let changed = 0;
    let uncategorized = 0;
    transaction((database) => {
      for (const row of rows) {
        let item;
        try {
          item = JSON.parse(row.extra);
        } catch {
          uncategorized += 1;
          continue;
        }
        const catId = resolveCategory(database, source, item);
        if (catId) {
          database.prepare('UPDATE videos SET category_id = ? WHERE id = ?').run(catId, row.id);
          changed += 1;
        } else {
          uncategorized += 1;
        }
      }
    });
    return ok({ total: rows.length, changed, uncategorized });
  });

  // ── 采集日志 ────────────────────────────────────────
  app.get('/collect-logs', async (request) => {
    const { size } = parsePaging(request.query, { defaultSize: 30, maxSize: 100 });
    const rows = db()
      .prepare(
        `SELECT l.id, l.source_id AS sourceId, l.level, l.message, l.stats, l.created_at AS createdAt,
                s.name AS sourceName
         FROM collect_logs l LEFT JOIN sources s ON s.id = l.source_id
         ORDER BY l.id DESC LIMIT ?`,
      )
      .all(size);
    return ok({ items: rows });
  });

  // 删日志：带 id 删单条，不带 id 清空。只动 collect_logs，不碰影片 / 采集源配置。
  app.delete('/collect-logs', async (request) => {
    const id = intOrNull(request.query.id);
    const res = id
      ? db().prepare('DELETE FROM collect_logs WHERE id = ?').run(id)
      : db().prepare('DELETE FROM collect_logs').run();
    return ok({ deleted: Number(res.changes), scope: id ? 'one' : 'all' });
  });

  // ── 采集源分类映射候选（源分类 → 本站分类）────────────
  app.get('/sources/:id/categories', async (request) => {
    const id = intOrNull(request.params.id);
    if (!id) throw notFound('采集源不存在');
    const source = db().prepare('SELECT * FROM sources WHERE id = ?').get(id);
    if (!source) throw notFound('采集源不存在');
    const url = new URL(source.api_url);
    url.searchParams.set('ac', 'list');
    try {
      const payload = await fetchJson(url.toString(), config.collectTimeoutMs);
        const classes = (payload?.class || []).map((c) => ({
        id: c.type_id,
        name: c.type_name,
        pid: c.type_pid,
      }));
      return ok({ classes, local: db().prepare('SELECT id, name FROM categories ORDER BY sort').all() });
    } catch (err) {
      throw badRequest(`获取源分类失败：${err.message}`);
    }
  });

  // 兜底提示：未实现的 /api/admin/** 走 404
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ ok: false, error: '接口不存在', code: 'NOT_FOUND' }),
  );
}

// 供测试与定时任务复用
export { parsePlay, stripHtml, runCollect, resolveCategory };
