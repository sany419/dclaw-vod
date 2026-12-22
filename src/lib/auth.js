import { readSession, sessionCookieName } from '../lib/session.js';
import { getDb } from '../db/index.js';
import { unauthorized } from '../lib/http.js';

/**
 * 后台鉴权：解析 cookie 会话，挂到 request.admin 上
 * 用于 /api/admin/** 路由（作为 preHandler）
 */
export async function requireAdmin(request) {
  const token = request.cookies?.[sessionCookieName];
  const payload = readSession(token, request.server.sessionSecret);
  if (!payload) throw unauthorized();

  const row = getDb()
    .prepare('SELECT id, username, nickname, role FROM admins WHERE id = ?')
    .get(payload.uid);
  if (!row) throw unauthorized('账号已不存在');

  request.admin = row;
}
