import crypto from 'node:crypto';
import { config } from '../config.js';

/**
 * 播放地址签名。
 *
 * 为什么需要它：外网（非局域网）访问要过 Basic 口令门禁，但 Android 的 MediaPlayer
 * 发请求时**不带我们自己加的 Authorization 头**（`setVideoURI` 没有传 header 的入口，
 * URL 里的 `user:pass@` 它也不认），于是播放器拿到的每一个 m3u8 / ts 都是 401 ——
 * 表现就是「网络版怎么点都播不出来，浏览器却正常」。
 *
 * 解法：让播放地址自己带签名。服务端改写 m3u8 时，给每条子地址追加 `&s=<signature>`，
 * 门禁验签放行，播放器不需要任何鉴权头。签名只对「播放代理」这一条路径有效，
 * 不含影片库数据，泄露一两条地址也只等于泄露那一条流。
 */
const SECRET = `${config.gateUser}\u0000${config.gatePass}\u0000dclaw-play`;

export function playSig(absUrl) {
  if (!absUrl) return '';
  return crypto
    .createHmac('sha256', SECRET)
    .update(String(absUrl))
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
    .slice(0, 22);
}

export function verifyPlaySig(absUrl, sig) {
  if (!absUrl || !sig) return false;
  const want = Buffer.from(playSig(absUrl));
  const got = Buffer.from(String(sig));
  if (want.length !== got.length) return false;
  return crypto.timingSafeEqual(want, got);
}
