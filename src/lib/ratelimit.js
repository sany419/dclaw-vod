/**
 * 简单内存 IP 限流（固定窗口，不引依赖）。
 *
 * 仓库公开后，万一站点暴露公网，搜索 / 播放代理 / 后台登录是最容易被刷的入口。
 * 阈值保守：播放分片请求量天然大，给 1200/分钟；搜索 60/分钟；登录 10/分钟
 * （防爆破）。局域网来源豁免搜索/播放/海报（家里正常用不受影响），
 * 登录限流对局域网也生效但放宽到 30/分钟。RATE_LIMIT=0 全部关闭。
 */
const buckets = new Map(); // key -> { count, resetAt }
const WINDOW_MS = 60 * 1000;

const RULES = [
  { prefix: '/api/auth/login', limit: 10, lanLimit: 30 },
  { prefix: '/api/search', limit: 60, lanExempt: true },
  { prefix: '/api/play', limit: 1200, lanExempt: true },
  { prefix: '/api/live/play', limit: 1200, lanExempt: true },
  { prefix: '/api/img', limit: 600, lanExempt: true },
];

/**
 * 检查一次请求是否超限。返回 null 表示放行，
 * 否则返回 { retryAfterSec }。
 */
export function checkRateLimit(path, ip, isLan) {
  if (process.env.RATE_LIMIT === '0') return null;
  const rule = RULES.find((r) => path === r.prefix || path.startsWith(r.prefix + '/') || path.startsWith(r.prefix + '?'));
  if (!rule) return null;
  if (isLan && rule.lanExempt) return null;
  const limit = isLan && rule.lanLimit ? rule.lanLimit : rule.limit;
  const key = rule.prefix + '|' + ip;
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now >= b.resetAt) {
    b = { count: 0, resetAt: now + WINDOW_MS };
    buckets.set(key, b);
    // 防内存无限增长：桶太多时清掉已过期的
    if (buckets.size > 10000) {
      for (const [k, v] of buckets) if (now >= v.resetAt) buckets.delete(k);
    }
  }
  b.count++;
  if (b.count > limit) {
    return { retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
  }
  return null;
}
