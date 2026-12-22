import { randomBytes, createHmac } from 'node:crypto';

/**
 * 无状态会话：cookie 里存 base64url(payload).signature
 * payload = { uid, role, exp }
 */
const COOKIE_NAME = 'dclaw_sid';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function sign(payloadB64, secret) {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url');
}

export function createSession(user, secret) {
  const payload = {
    uid: user.id,
    role: user.role || 'admin',
    exp: Date.now() + MAX_AGE_MS,
    n: randomBytes(6).toString('hex'),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { token: `${body}.${sign(body, secret)}`, maxAge: MAX_AGE_MS, cookieName: COOKIE_NAME };
}

export function readSession(token, secret) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const idx = token.lastIndexOf('.');
  const body = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  if (sign(body, secret) !== sig) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload?.uid || !payload?.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function clearSessionCookie(reply) {
  reply.clearCookie(COOKIE_NAME, { path: '/' });
}

export const sessionCookieName = COOKIE_NAME;
