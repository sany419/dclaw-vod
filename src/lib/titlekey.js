/**
 * 标题归一化：把「钢铁侠」「钢铁侠国语」「钢铁侠（原声版）」算成同一部影片。
 *
 * 原则：只剥掉「版本 / 语言 / 画质 / 数字写法」这类修饰，凡是可能影响作品本身的差异都保留：
 * - 季数、续作：钢铁侠2 / 第2季 / II —— 保留（第一季 ≠ 第二季）
 * - 内容形态：影视解说 / 盘点 / 混剪 / 预告 / 花絮 —— 保留（它们是另一部片子）
 * - 年份：钢铁侠（2008） —— 保留（同名重拍是不同电影）
 *
 * v3：统一「第一季 / 第1季 / 第01季 / 第Ⅰ季」这类序数写法，让不同采集源
 *     对同一季的片名归到同一个 key；季数本身仍编码在 key 里，不会把第 1、2 季并成一部。
 */

import { rebuildReps } from './representative.js';

/** 剥掉这些不影响作品的修饰词 */
const NOISE = [
  // 语言 / 字幕
  '国语', '普通话', '粤语', '原声', '中字', '双语', '国粤', '英语', '英文', '日语', '韩语',
  '泰语', '台配', '国配', '配音', '中文', '中英', '字幕', '外挂字幕', '内嵌字幕',
  '日版', '韩版', '美版', '港版', '台版', '泰版', '英版', '国版', '粤版',
  // 画质 / 封装格式
  'hd', 'bd', '蓝光', '1080p', '720p', '480p', '2160p', '4k', '2k', '8k',
  '高清', '超清', '标清', 'tc', 'ts', 'dvdrip', 'hdrip', 'web-dl', 'bluray', 'remux',
  'hdtv', 'dvd', 'mp4', 'm3u8', 'web', 'sd', 'hdr',
  // 版本 / 来源
  '版', '抢先', '加长', '未删减', '完整', '修复', '特别', '导演剪辑', '终极', '收藏',
  '重制', '卫视', 'tv', '网络', '免费', '在线', '正片', '全集', '完结', '最新',
  '更新中', '流畅', '极速', '标准', '抢先版', '高清版',
];

/** 命中这些词说明是另一部片子，绝不能合并 */
const KEEP = /解说|盘点|混剪|预告|花絮|幕后|彩蛋|特辑|采访|二创|吐槽|速看|reaction|番外|外传|续集|前传|第二部|上部|下部|纯享|剧情介绍|cut|精华|合集/i;

// ── 序数归一：第<数字><量词> ────────────────────────────────────────────
// 采集源对同一季的写法五花八门：第一季 / 第1季 / 第01季 / 第Ⅰ季 / 第 1 季。
// 统一成「第N季」即可合并；N 不同则仍是两部片（不可把整段序数删掉）。
const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const ROMAN_DIGIT = {
  Ⅰ: 1, Ⅱ: 2, Ⅲ: 3, Ⅳ: 4, Ⅴ: 5, Ⅵ: 6, Ⅶ: 7, Ⅷ: 8, Ⅸ: 9, Ⅹ: 10,
  ⅰ: 1, ⅱ: 2, ⅲ: 3, ⅳ: 4, ⅴ: 5, ⅵ: 6, ⅶ: 7, ⅷ: 8, ⅸ: 9, ⅹ: 10,
};
const ORD_NUM = '0-9零〇一二两三四五六七八九十百ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅰⅱⅲⅳⅴⅵⅶⅷⅸⅹ';
const ORD_UNIT = '季|部|集|期|篇|章|回|卷|辑|话|弹|幕';
const ORD_RE = new RegExp(`第\\s*([${ORD_NUM}]{1,4})\\s*(${ORD_UNIT})`, 'g');

/** 「十四 → 14」「二十一 → 21」「01 → 1」「Ⅲ → 3」，认不出返回 null */
function ordinalNumber(text) {
  const t = String(text || '');
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number(t); // 前导零在这里一起去掉
  if (t.length === 1 && ROMAN_DIGIT[t] !== undefined) return ROMAN_DIGIT[t];
  const digit = (ch) => (CN_DIGIT[ch] !== undefined ? CN_DIGIT[ch] : ROMAN_DIGIT[ch]);
  const hundred = t.indexOf('百');
  if (hundred >= 0) {
    const head = t.slice(0, hundred);
    const tail = t.slice(hundred + 1);
    const h = head ? digit(head) : 1;
    const rest = tail ? ordinalNumber(tail) : 0;
    if (Number.isFinite(h) && Number.isFinite(rest)) return h * 100 + rest;
    return null;
  }
  const ten = t.indexOf('十');
  if (ten >= 0) {
    const head = t.slice(0, ten);
    const tail = t.slice(ten + 1);
    const h = head ? digit(head) : 1;
    const o = tail ? digit(tail) : 0;
    if (Number.isFinite(h) && Number.isFinite(o)) return h * 10 + o;
    return null;
  }
  if (t.length === 1 && CN_DIGIT[t] !== undefined) return CN_DIGIT[t];
  return null;
}

/** 只改「第X季/部/集…」里的数字写法，别的一个字都不动 */
function normalizeOrdinals(text) {
  return String(text || '').replace(ORD_RE, (all, num, unit) => {
    const n = ordinalNumber(num);
    return Number.isFinite(n) ? `第${n}${unit}` : all;
  });
}

/** 反复剥掉首尾的修饰词，剥空了说明整段都是修饰（调用方会兜底） */
function stripNoise(text) {
  let s = String(text || '').toLowerCase().replace(/[\s·・、,，\-_—~|]/g, '');
  let prev;
  do {
    prev = s;
    for (const w of NOISE) {
      if (s.length >= w.length && s.endsWith(w)) s = s.slice(0, -w.length);
      if (s.length >= w.length && s.startsWith(w)) s = s.slice(w.length);
    }
  } while (s !== prev && s);
  return s;
}

/** 括号里全是修饰词（原声版 / 国语中字）就整块丢掉，否则保留 */
function isNoiseInner(text) {
  const x = String(text || '').toLowerCase().replace(/[\s·・、,，\-_—~|]/g, '');
  if (!x) return true;
  if (KEEP.test(x)) return false;
  if (/^\d{1,4}$/.test(x)) return false; // （2008）这类年份是作品差异，不能丢
  return stripNoise(x) === '';
}

export function normTitleKey(title) {
  let s = String(title || '').trim();
  if (!s) return '';

  // 全角字母数字转半角，统一大小写
  s = s.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).toLowerCase();
  // 空格归一
  s = s.replace(/\s+/g, ' ').trim();
  // 序数写法归一：第一季 / 第1季 / 第01季 → 第1季（季数不同仍不同 key）
  s = normalizeOrdinals(s);
  // 丢掉纯修饰性括号
  s = s.replace(/[（(\[【][^）)\]】]{0,16}[）)\]】]/g, (m) => (isNoiseInner(m.slice(1, -1)) ? '' : m));
  // 丢掉尾部/头部的修饰词
  s = stripNoise(s);
  // 去掉残留标点与空格
  s = s.replace(/[\s·・、,，.。:：!！?？\-_—~'"“”‘’()（）\[\]【】{}]/g, '');

  return s || String(title || '').trim().toLowerCase();
}

/** 版本识别：从原始标题里认出「国语 / 原声 / 粤语」这类配音版本，供播放器切换 */
const VARIANTS = [
  ['粤语', /粤语|粤语版|广东话/i],
  ['国语', /国语|普通话|国配|中文版|汉语/i],
  ['原声', /原声|英语|英文|英文版|原版/i],
  ['日语', /日语|日版|日配/i],
  ['韩语', /韩语|韩版|韩配/i],
  ['中字', /中字|双语|中英/i],
];

/** 返回「国语 / 原声 / 粤语…」，识别不出返回空串（即默认版本） */
export function pickVariant(title) {
  const t = String(title || '');
  for (const [name, re] of VARIANTS) {
    if (re.test(t)) return name;
  }
  return '';
}

/** 两部片是否算同一部（标题归一化后一致） */
/** 归一化规则版本：改了词表就 +1，启动时会自动全量重算并重建代表行 */
export const RULE_VER = '3';
const VER_KEY = 'title_key_ver';

/** 当前库里有多少个标题组（重复片合并后就是「部数」） */
export function titleGroupCount(database) {
  return database.prepare('SELECT COUNT(DISTINCT COALESCE(title_key, title)) AS n FROM videos').get().n;
}

/**
 * 重算 title_key 并同步重建代表行。
 *
 * 关键：title_key 规则升级后，原来分属两个 key 的记录会并成一个组，
 * 但 rep（代表行标记）还停在旧分组上——一组会出现两条 rep=1，前台照样显示重复。
 * 所以只要重算了 key，就必须 rebuildReps() 全量重选代表行。
 *
 * force=true 时不看版本号，强制全量重算（后台「重建同片归并」按钮用）。
 */
export function recomputeTitleKeys(database, { force = false } = {}) {
  const t0 = Date.now();
  const cols = database.prepare('PRAGMA table_info(videos)').all();
  if (!cols.some((c) => c.name === 'title_key')) {
    database.exec('ALTER TABLE videos ADD COLUMN title_key TEXT');
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_videos_titlekey ON videos(title_key)');

  let cur = null;
  try {
    cur = database.prepare('SELECT value FROM settings WHERE key = ?').get(VER_KEY)?.value ?? null;
  } catch {
    cur = null;
  }
  const ruleChanged = cur !== RULE_VER;
  const full = force || ruleChanged;
  const groupsBefore = titleGroupCount(database);

  const pending = full
    ? database.prepare('SELECT id, title FROM videos').all()
    : database.prepare("SELECT id, title FROM videos WHERE title_key IS NULL OR title_key = ''").all();

  if (pending.length) {
    const upd = database.prepare('UPDATE videos SET title_key = ? WHERE id = ?');
    database.exec('BEGIN');
    try {
      for (const row of pending) upd.run(normTitleKey(row.title), row.id);
      database.exec('COMMIT');
    } catch (err) {
      database.exec('ROLLBACK');
      throw err;
    }
  }
  if (ruleChanged || force) saveVer(database);

  // 只要动过 key 就重选代表行，否则合并后的组会有多个 rep=1 / 一个都没有
  let rep = null;
  if (full || pending.length) {
    try {
      rep = rebuildReps(database);
    } catch (err) {
      // rep 列尚未建好（全新库）时不能让启动挂掉，交给 db migrate 补建
      console.warn('[title-key] 代表行重建失败：', err && err.message);
    }
  }
  return {
    updated: pending.length,
    ruleChanged,
    force,
    version: RULE_VER,
    groupsBefore,
    groupsAfter: titleGroupCount(database),
    reps: rep ? rep.reps : null,
    ms: Date.now() - t0,
  };
}

/** 启动时调用：只在规则版本变化 / 有空 key 时重算 */
export function ensureTitleKey(database) {
  return recomputeTitleKeys(database);
}

function saveVer(database) {
  try {
    database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now','localtime'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now','localtime')`,
      )
      .run(VER_KEY, RULE_VER);
  } catch {
    /* 设置表不可用时忽略，最多是下次重启再算一遍 */
  }
}
