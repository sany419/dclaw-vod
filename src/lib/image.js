/**
 * 图片地址代理。
 *
 * 源站图床（youkupic / lztutu / mtzy2 …）在部分局域网环境下直连会失败
 * （DNS 解析不了或被墙），所以对外统一返回 /api/img?u=… 相对地址，
 * 由服务端代为取回再回传，客户端只跟本站通信。
 *
 * 说明：/api/img 带上 title/year 是给「缺图时按片名去源站补图」用的，
 * 客户端原样透传即可。
 */
import { isBadPoster, queuePosterFix } from './posterfix.js';

export function proxied(u, title, year) {
  const src = String(u || '').trim();
  // 源站压根没给海报时不能返回空串让客户端显示白块：指向豆瓣按片名补图，
  // 同时排队自动回源补采真地址（这条短路以前不排队，缺图永远修不好）。
  if (!src) {
    if (!title) return '';
    queuePosterFix(title);
    return (
      '/api/poster?title=' + encodeURIComponent(String(title)) +
      (year ? '&year=' + encodeURIComponent(String(year)) : '')
    );
  }
  if (!/^https?:\/\//i.test(src)) return src; // /uploads、data: 等本站地址是可用的
  // 已知失效图床：保留 /api/img 的「同片其它源海报」降级链，但提前排队补采
  if (isBadPoster(src) && title) queuePosterFix(title, src);
  let s = '/api/img?u=' + encodeURIComponent(src);
  if (title) s += '&t=' + encodeURIComponent(title);
  if (year) s += '&y=' + encodeURIComponent(String(year));
  return s;
}

/** 影片卡片字段里的海报/背景图统一走代理 */
