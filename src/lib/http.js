/** 统一响应：{ ok, data } / { ok, error } */
export function ok(data = null) {
  return { ok: true, data };
}

export class HttpError extends Error {
  constructor(status, message, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (msg) => new HttpError(400, msg, 'BAD_REQUEST');
export const unauthorized = (msg = '请先登录') => new HttpError(401, msg, 'UNAUTHORIZED');
export const notFound = (msg = '资源不存在') => new HttpError(404, msg, 'NOT_FOUND');

/** 简易分页参数解析 */
export function parsePaging(query, { defaultSize = 24, maxSize = 100 } = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const size = Math.min(maxSize, Math.max(1, Number.parseInt(query.size, 10) || defaultSize));
  return { page, size, offset: (page - 1) * size };
}

/** slug 生成：中文转拼音不在服务端做，中文则用 hash 兜底 */
export function toSlug(input) {
  const s = String(input || '').trim().toLowerCase();
  const ascii = s
    .replace(/[^a-z0-9一-龥]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!ascii) return `c-${Date.now().toString(36)}`;
  if (/[a-z0-9]/.test(ascii)) return ascii;
  // 纯中文：用稳定的短哈希，避免 URL 里出现中文
  let h = 5381;
  for (let i = 0; i < ascii.length; i++) h = ((h << 5) + h + ascii.charCodeAt(i)) | 0;
  return `cat-${(h >>> 0).toString(36)}`;
}
