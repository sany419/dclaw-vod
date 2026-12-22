/**
 * /feed 的关键词补采 —— 从 feed.js 拆出，纯搬不改行为。
 * 映射栏目翻到底后才按分类名/同义词跨源搜索，游标与冷却存 settings。
 */
import { getSetting, setSetting } from '../db/index.js';
import { keywordPlan, pullKeywordBatch, keywordVerdict, fetchTypeNames } from '../lib/livefeed.js';
import { TIMING } from '../lib/timing.js';

export const { KW_PAUSE_MS, KW_ZERO_LIMIT } = TIMING;
const { KW_CURSOR_PREFIX, KW_PAUSE_PREFIX, KW_BUDGET_MS, KW_RESET_MS } = TIMING;

/** 补采冷却状态：zero = 连续空手轮数，until = 冷却到什么时候（毫秒时间戳） */
export function kwPauseState(database, catId) {
  try {
    const v = JSON.parse(getSetting(KW_PAUSE_PREFIX + catId, '{}') || '{}');
    return { zero: Number(v.zero) || 0, until: Number(v.until) || 0 };
  } catch {
    return { zero: 0, until: 0 };
  }
}
export function kwPauseWrite(database, catId, state) {
  try {
    setSetting(KW_PAUSE_PREFIX + catId, JSON.stringify(state));
  } catch {
    /* 记账失败不影响本次返回 */
  }
}
export async function keywordFill(database, cat, size, pick) {
  const plan = keywordPlan(database, cat);
  if (!plan) return null;
  const cursorKey = KW_CURSOR_PREFIX + cat.id;
  let cursor = {};
  try {
    cursor = JSON.parse(getSetting(cursorKey, '{}') || '{}') || {};
  } catch {
    cursor = {};
  }
  // 全部翻完后冷却 6 小时再重扫：源站上新片/上架老片时，补采还能再捞一轮，
  // 不至于一个分类补到头就永久停摆。冷却期内保持 done，让列表干脆收口。
  const doneAt = Number(cursor.__doneAt || 0);
  if (doneAt && Date.now() - doneAt > KW_RESET_MS) cursor = {};
  const t0 = Date.now();
  // 栏目树（ac=list）与搜索并发跑：首次要抓 30 分钟缓存，之后是内存命中
  const typesP = Promise.all(
    plan.sources.map(async (s) => {
      try {
        return [Number(s.id), await fetchTypeNames(s)];
      } catch {
        return [Number(s.id), new Map()];
      }
    }),
  ).then((pairs) => new Map(pairs));

  // 搜索与栏目树并行；到点还没完就先交给调用方（游标已推进的源不会重复拉）
  const pair = await Promise.race([
    Promise.all([pullKeywordBatch(plan, cursor, size), typesP]),
    new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), KW_BUDGET_MS);
      if (typeof t.unref === 'function') t.unref();
    }),
  ]);
  if (!pair) return { timeout: true, picked: [], words: plan.words, ms: Date.now() - t0, done: false };

  const [pulled, types] = pair;
  if (pulled.cursorChanged) {
    try {
      const next = { ...pulled.cursor };
      if (pulled.done) next.__doneAt = Date.now();
      setSetting(cursorKey, JSON.stringify(next));
    } catch {
      /* 游标写失败不影响本次返回，下轮重来即可 */
    }
  }
  const discard = {};
  const passed = [];
  for (const r of pulled.rows) {
    const why = keywordVerdict(r, plan.words, types.get(Number(r.source.id)) || new Map());
    if (why) {
      discard[why] = (discard[why] || 0) + 1;
      continue;
    }
    passed.push(r);
  }
  return {
    picked: pick(passed),
    words: plan.words,
    scanned: pulled.rows.length,
    discard,
    failures: pulled.failures,
    ms: Date.now() - t0,
    done: !!pulled.done,
  };
}
