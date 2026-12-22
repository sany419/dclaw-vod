import { getDb, getSetting, setSetting } from '../db/index.js';
import { verifyPassword, hashPassword } from '../lib/password.js';
import { createSession, clearSessionCookie } from '../lib/session.js';
import { requireAdmin } from '../lib/auth.js';
import { ok, badRequest, unauthorized } from '../lib/http.js';

/**
 * 登录失败限流：同一 IP 5 分钟内最多 8 次失败
 */
const failures = new Map();
const WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILS = 8;

function checkRate(ip) {
  const rec = failures.get(ip);
  if (!rec) return true;
  if (Date.now() - rec.first > WINDOW_MS) {
    failures.delete(ip);
    return true;
  }
  return rec.count < MAX_FAILS;
}

function recordFailure(ip) {
  const rec = failures.get(ip);
  if (!rec || Date.now() - rec.first > WINDOW_MS) {
    failures.set(ip, { count: 1, first: Date.now() });
  } else {
    rec.count += 1;
  }
}

export default async function authRoutes(app) {
  app.post('/login', async (request, reply) => {
    const ip = request.ip;
    if (!checkRate(ip)) {
      throw badRequest('尝试次数过多，请 5 分钟后再试');
    }

    const { username, password } = request.body || {};
    if (!username || !password) throw badRequest('请输入用户名和密码');

    const admin = getDb()
      .prepare('SELECT id, username, password_hash, nickname, role FROM admins WHERE username = ?')
      .get(String(username).trim());

    if (!admin || !verifyPassword(String(password), admin.password_hash)) {
      recordFailure(ip);
      throw unauthorized('用户名或密码错误');
    }

    failures.delete(ip);

    const { token, maxAge, cookieName } = createSession(admin, app.sessionSecret);
    reply.setCookie(cookieName, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: Math.floor(maxAge / 1000),
    });

    getDb()
      .prepare("UPDATE admins SET last_login_at = datetime('now','localtime') WHERE id = ?")
      .run(admin.id);

    return ok({
      user: { id: admin.id, username: admin.username, nickname: admin.nickname, role: admin.role },
    });
  });

  app.post('/logout', async (_request, reply) => {
    clearSessionCookie(reply);
    return ok();
  });

  app.get('/me', { preHandler: requireAdmin }, async (request) => {
    const { id, username, nickname, role } = request.admin;
    return ok({
      user: { id, username, nickname, role },
      mustChangePassword: getSetting('must_change_password', '0') === '1',
    });
  });

  app.post('/password', { preHandler: requireAdmin }, async (request) => {
    const { oldPassword, newPassword } = request.body || {};
    if (!oldPassword || !newPassword) throw badRequest('请填写原密码与新密码');
    if (String(newPassword).length < 8) throw badRequest('新密码至少 8 位');

    const db = getDb();
    const row = db.prepare('SELECT password_hash FROM admins WHERE id = ?').get(request.admin.id);
    if (!verifyPassword(String(oldPassword), row.password_hash)) {
      throw badRequest('原密码不正确');
    }

    db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(
      hashPassword(String(newPassword)),
      request.admin.id,
    );
    setSetting('must_change_password', '0');
    return ok();
  });
}
