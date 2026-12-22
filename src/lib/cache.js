/**
 * 进程内 TTL 缓存。
 * 首页聚合要跑十几次全表窗口函数（去重用），实测 1~5 秒；
 * 而首页内容只在采集/后台改动时变化，缓存几十秒完全够用。
 */
const store = new Map();

export function cached(key, ttlMs, fn) {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && now - hit.t < ttlMs) return hit.v;
  const v = fn();
  store.set(key, { t: now, v });
  return v;
}

/** 清缓存：传前缀只清相关项，不传清全部 */
export function clearCache(prefix = '') {
  if (!prefix) {
    store.clear();
    return;
  }
  for (const k of [...store.keys()]) {
    if (k.startsWith(prefix)) store.delete(k);
  }
}

