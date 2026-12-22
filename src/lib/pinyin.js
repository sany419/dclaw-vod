/**
 * 拼音首字母检索。
 *
 * 背景：电视端按参考图做了一套「左侧字母键盘 + 右侧结果」的搜索页，
 * 用户会直接敲 LLDQ 这种首字母。本地 videos 表只存中文片名，
 * 用 LIKE 是查不到「流浪地球」的 —— 本地表里没有拼音列。
 *
 * 但上游片源站里有一家（量子资源站）的搜索接口支持首字母，
 * 实测 wd=LLDQ 能返回「流浪地球」并排在第一位。
 *
 * 所以这里的做法是：
 *   1. 把首字母查询转发给支持拼音的上游站，拿它排好序的片名；
 *   2. 再用片名反查本地 videos（title_key 有索引 idx_videos_titlekey），
 *      换成本站影片 id —— 点进去仍然是本站的详情 / 播放流程。
 *
 * 只在「纯字母」查询上触发；中文查询走原来的 LIKE，行为完全不变。
 */

/** 支持拼音首字母的上游片源站（实测只有这家 LLDQ 能命中） */
const PYNYIN_SOURCES = [
  'https://cj.lziapi.com/api.php/provide/vod/',
];

/** 单次上游请求超时（毫秒）——超了就退回本地 LIKE，不能把搜索卡死 */
const TIMEOUT_MS = 5000;

/**
 * 结果缓存。
 * 首字母很短命（敲两三个字母就换一个），但连着敲会连打好几次上游，
 * 缓存一分钟足够省压力。
 */
const CACHE = new Map();
const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 100;

/** 是不是「像首字母」的查询：纯 ASCII 字母（可夹数字），长度 1~20 */
export function looksLikePinyin(q) {
  return /^[a-z0-9]{1,20}$/i.test(String(q || '').trim());
}

function cacheGet(key) {
  const hit = CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t > CACHE_TTL_MS) {
    CACHE.delete(key);
    return null;
  }
  return hit.v;
}

function cacheSet(key, value) {
  if (CACHE.size >= CACHE_MAX) {
    // 顺手清掉过期的，缓存不大，不用做 LRU
    const now = Date.now();
    for (const [k, v] of CACHE) {
      if (now - v.t > CACHE_TTL_MS) CACHE.delete(k);
    }
  }
  CACHE.set(key, { t: Date.now(), v: value });
}

/**
 * 查上游的拼音结果。
 *
 * @param {string} q 首字母，如 "LLDQ"
 * @returns {Promise<Array<{name:string, year:string, pic:string, remarks:string}>>}
 */
export async function pinyinHits(q) {
  const key = String(q || '').trim().toLowerCase();
  if (!key) return [];

  const cachedHit = cacheGet(key);
  if (cachedHit) return cachedHit;

  const out = [];
  for (const base of PYNYIN_SOURCES) {
    try {
      const url = `${base}?ac=videolist&wd=${encodeURIComponent(key)}`;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
      let j;
      try {
        const res = await fetch(url, {
          signal: ctl.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) SanyiMovie/1.0' },
        });
        j = await res.json();
      } finally {
        clearTimeout(timer);
      }
      const list = Array.isArray(j?.list) ? j.list : [];
      for (const x of list) {
        const name = String(x?.vod_name || '').trim();
        if (!name) continue;
        out.push({
          name,
          year: String(x?.vod_year || ''),
          pic: String(x?.vod_pic || ''),
          remarks: String(x?.vod_remarks || ''),
        });
      }
      if (out.length) break; // 一家够用了，别把好几家都打一遍
    } catch {
      // 上游挂了就算了，静默退回本地 LIKE
    }
  }

  cacheSet(key, out);
  return out;
}
