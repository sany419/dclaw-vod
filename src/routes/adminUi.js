import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.join(here, '..', '..', 'admin');

const FILES = {
  '': ['index.html', 'text/html; charset=utf-8'],
  'index.html': ['index.html', 'text/html; charset=utf-8'],
  'app.css': ['app.css', 'text/css; charset=utf-8'],
  'app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

/** 后台界面：独立静态页，直接由后端返回，不经过 web/dist 的 SPA 兜底 */
export default async function adminUiRoutes(app) {
  app.get('/admin', async (_request, reply) => reply.redirect('/admin/'));

  app.get('/admin/*', async (request, reply) => {
    const sub = (request.params['*'] || '').replace(/^\/+/, '');
    // 未知路径（如旧的 /admin/login、/admin/dashboard）统一回落后台首页，
    // 避免前台页脚的「管理后台」链接点进来是 404
    const entry = FILES[sub] || FILES['index.html'];
    const file = path.join(uiDir, entry[0]);
    if (!fs.existsSync(file)) {
      return reply
        .code(500)
        .type('text/plain; charset=utf-8')
        .send(`后台界面文件缺失：${file}`);
    }
    return reply
      .type(entry[1])
      .header('Cache-Control', 'no-cache')
      .send(fs.readFileSync(file));
  });
}
