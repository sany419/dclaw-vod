/**
 * /feed 的探测收口状态 —— 从 feed.js 拆出，纯搬不改行为。
 * 连续空页闸、跨源去重器、「映射栏目已到底」记忆。
 */
import { TIMING } from '../lib/timing.js';
import { normTitleKey } from '../lib/titlekey.js';

export const { EMPTY_STOP, MAPPED_DEAD_TTL_MS } = TIMING;
const EMPTY_RUN = new Map();
const MAPPED_DEAD = new Map();

export function emptyGuardKey(cat, { year, area, keyword, sort }) {
  return `${cat ? cat.id : 0}|${year}|${area}|${keyword}|${sort}`;
}
export function bumpEmpty(key, page, gotItems) {
  const prev = EMPTY_RUN.get(key);
  let run;
  if (gotItems) run = 0;
  else if (page === 1 || !prev || prev.lastPage !== page - 1) run = 1;
  else run = prev.run + 1;
  EMPTY_RUN.set(key, { lastPage: page, run });
  if (EMPTY_RUN.size > 500) EMPTY_RUN.clear(); // 防内存无界增长
  return run;
}
/** 供清缓存 / 切环境时调用，全清空页闸 */
export function clearEmptyGuard() {
  EMPTY_RUN.clear();
}
/**
 * 跨源去重器：同 (源, vod_id) 只留一条；跨源同片按归一标题留一条。
 * 映射取数和关键词补采共用同一套去重集合，保证两边不会互相喂重复片。
 */
export function makePicker(seenSrc, seenTitle, dedupe) {
  return (rows) => {
    const out = [];
    for (const r of rows) {
      const key = String(r.item.vod_id ?? '').trim();
      const title = String(r.item.vod_name ?? '').trim();
      if (!key || !title) continue;
      const sk = `${r.source.id}:${key}`;
      if (seenSrc.has(sk)) continue;
      seenSrc.add(sk);
      const tk = normTitleKey(title);
      if (dedupe && tk && seenTitle.has(tk)) continue;
      if (tk) seenTitle.add(tk);
      out.push(r);
      // 不按 size 截断：本页每个 (源,栏目) 组合的数据都可能用到，截断后远端下一页是
      // remotePage+1（不是「本页没取完的部分」），被丢的片永远翻不到。
    }
    return out;
  };
}

/** 这个分类是否刚确认过「映射栏目翻不动」（TTL 内直接跳过探测，省一次源站往返） */
export function isMappedDead(catId) {
  const at = MAPPED_DEAD.get(Number(catId)) || 0;
  return at && Date.now() - at < MAPPED_DEAD_TTL_MS ? at : 0;
}
export function markMappedDead(catId) { MAPPED_DEAD.set(Number(catId), Date.now()); }
export function clearMappedDead(catId) { MAPPED_DEAD.delete(Number(catId)); }
