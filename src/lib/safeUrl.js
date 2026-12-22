/**
 * SSRF 防护：只允许公网 http(s)，挡掉 localhost / 内网地址 / IPv6 链路本地等，
 * 防止 /api/play、/api/img 等对外代理被当成跳板访问内网服务。
 * img.js 与 play.js 共用同一份实现（之前两份各自维护、play.js 那份还漏了 IPv6 检查）。
 */
export function safeUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host.endsWith('.local')) return null;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return null;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return null;
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return null;
  return u;
}
