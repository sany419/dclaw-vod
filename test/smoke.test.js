/**
 * 最小冒烟测试：全新数据目录启动服务，验证 health / 首页 / 后台 / 搜索接口。
 * 运行：npm test（node 内置 test runner，无额外依赖）
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18997;
const base = `http://127.0.0.1:${PORT}`;
let child;
let dataDir;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dclaw-vod-test-'));
  child = spawn(process.execPath, ['src/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      // 下载/影视库默认是容器内 /app/downloads、/app/library，
      // CI 等非 root 环境建不了 /app，必须指到临时目录
      DOWNLOAD_DIR: path.join(dataDir, 'downloads'),
      LIBRARY_DIR: path.join(dataDir, 'library'),
      WEB_DIST: path.join(root, 'web'),
      ADMIN_USER: 'admin',
      ADMIN_PASSWORD: 'test-password-123',
      WARM_POSTERS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // 收集子进程输出，启动失败时把 stderr 打出来，别只报超时
  let childOut = '';
  child.stdout.on('data', (d) => { childOut += d; });
  child.stderr.on('data', (d) => { childOut += d; });
  let childExit = null;
  child.on('exit', (code, signal) => { childExit = { code, signal }; });
  // 等 health 就绪（最多 30 秒）
  const deadline = Date.now() + 30000;
  for (;;) {
    if (childExit) {
      throw new Error(
        `服务子进程提前退出（code=${childExit.code} signal=${childExit.signal}），输出：\n${childOut}`,
      );
    }
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) break;
    } catch { /* 还没起来 */ }
    if (Date.now() > deadline) {
      throw new Error(`服务启动超时，子进程输出：\n${childOut}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
});

after(() => {
  child?.kill('SIGTERM');
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('health 接口正常', async () => {
  const r = await fetch(base + '/api/health');
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
});

test('首页 200', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<html/i);
});

test('后台页 200', async () => {
  const r = await fetch(base + '/admin/');
  assert.equal(r.status, 200);
});

test('搜索接口可用（FTS 与 LIKE 兜底）', async () => {
  for (const q of ['不存在的影片xyz', '片']) {
    const r = await fetch(base + '/api/search?q=' + encodeURIComponent(q));
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.data.items));
  }
});

test('静态 JS 压缩传输（brotli/gzip）', async () => {
  const r = await fetch(base + '/app.core.js', { headers: { 'accept-encoding': 'br' } });
  assert.equal(r.status, 200);
  // fetch 会自动解压，这里只确认服务端确实给了压缩编码
  assert.ok(['br', 'gzip'].includes(r.headers.get('content-encoding')));
});
