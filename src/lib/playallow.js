import { getDb } from '../db/index.js';

/**
 * 「这个播放地址是不是本站片库里的」
 *
 * 用途：外网门禁对 /api/play 的例外放行。播放器（Android MediaPlayer）拿不到
 * Basic 口令，但它的第一条 m3u8 请求必须能进来，之后的所有子地址由服务端签名
 * （见 lib/playsig.js）接管。所以这里只做一次精确匹配：url 必须原样来自 episodes 表。
 *
 * 不做前缀/LIKE 匹配 —— 那等于给整站开播放代理，任何人都能拿它中继任意地址。
 */
const TTL_MS = 30 * 60 * 1000;
const MAX = 800;
const cache = new Map(); // url -> { at, ok }

export function isLibraryPlayUrl(raw) {
  if (!raw) return false;
  const key = String(raw);
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < TTL_MS) return hit.ok;

  let ok = false;
  try {
    const row = getDb().prepare('SELECT 1 AS ok FROM episodes WHERE url = ? LIMIT 1').get(key);
    ok = !!row;
  } catch {
    ok = false;
  }

  if (cache.size >= MAX) cache.clear();
  cache.set(key, { at: now, ok });
  return ok;
}
