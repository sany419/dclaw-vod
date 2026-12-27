import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const cwd = process.cwd();

function env(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

export const config = {
  port: Number(env('PORT', '18888')),
  /** :: 表示 IPv4 + IPv6 双栈监听（Linux 默认 bindv6only=0），外网可走 IPv6 直连 */
  host: env('HOST', '::'),

  /**
   * 可选的"整站访问口令"（HTTP Basic）。
   * 留空=不启用，仅适合纯局域网；一旦要把服务端口暴露到公网（IPv6 直连 / 穿透），
   * 必须设置，否则任何人都能调用下载接口往 NAS 里写文件。
   */
  gateUser: env('GATE_USER', ''),
  gatePass: env('GATE_PASS', ''),
  logLevel: env('LOG_LEVEL', 'info'),

  /** 数据目录：SQLite、海报缓存、备份都放在这里，Docker 里挂载出去即可持久化 */
  dataDir: path.resolve(env('DATA_DIR', path.join(cwd, 'data'))),
  /** 前端构建产物目录 */
  webDist: path.resolve(env('WEB_DIST', path.join(cwd, 'web'))),

  /** 对外访问地址，用于生成分享链接，例如 http://192.168.1.10:18888 */  siteUrl: env('SITE_URL', ''),

  /** 首次启动时创建的管理员 */
  adminUser: env('ADMIN_USER', 'admin'),
  adminPassword: env('ADMIN_PASSWORD', ''),

  /** 会话签名密钥，留空则自动生成并持久化到 data/secret.key */
  sessionSecret: env('SESSION_SECRET', ''),

  /** 采集请求的超时与并发（模块 4 使用） */
  collectTimeoutMs: Number(env('COLLECT_TIMEOUT_MS', '20000')),
  /**
   * 补历史（深采）单页超时。
   * 深采翻的是源站几百页之后的老库存，本身就慢；像多多这种要先解码每部片的
   * 播放地址的源，一页 10 部能跑到 40 秒以上。用 20 秒超时会导致这些页永远失败、
   * 游标原地踏步（日志表现就是「深采失败页 N，下轮从第 X 页续采」反复同一页）。
   */
  collectDeepTimeoutMs: Number(env('COLLECT_DEEP_TIMEOUT_MS', '45000')),
  collectConcurrency: Number(env('COLLECT_CONCURRENCY', '3')),
};

export const dirs = {
  uploads: path.join(config.dataDir, 'uploads'),
  posters: path.join(config.dataDir, 'posters'),
  media: path.join(config.dataDir, 'media'),
  backup: path.join(config.dataDir, 'backup'),
  cache: path.join(config.dataDir, 'cache'),
  /**
   * 播放页「下载到媒体库」的固定落盘目录（容器内路径）。
   * 默认挂在 /app/downloads，对应 docker-compose.yml 里的 ./downloads 挂载。
   */
  downloads: path.resolve(env('DOWNLOAD_DIR', '/app/downloads')),
  /**
   * 影视库根目录（容器内路径），下载完成后按「顶级分类名」归档到这里：
   * /app/library/电影、/app/library/动漫 …… 对应 docker-compose.yml 里的 ./library 挂载。
   */
  library: path.resolve(env('LIBRARY_DIR', '/app/library')),
};

/**
 * 下载目录在宿主机上的真实路径，仅用于界面展示。
 * 容器内看到的是挂载点（/app/downloads），用户看到这个更直观；改挂载点时一并改这里。
 */
dirs.downloadsLabel = env('DOWNLOAD_DIR_LABEL', dirs.downloads);
/** 影视库根目录在宿主机上的真实路径（仅展示用） */
dirs.libraryLabel = env('LIBRARY_LABEL', dirs.library);

for (const dir of [
  config.dataDir,
  dirs.uploads,
  dirs.posters,
  dirs.media,
  dirs.backup,
  dirs.cache,
]) {
  fs.mkdirSync(dir, { recursive: true });
}

// 下载目录默认是容器内 /app/downloads；容器外（本地直跑/CI 非 root）
// 可能建不了。下载功能不是启动必需，建目录失败只警告不崩，
// 真要用下载时再报错；容器内挂载正常时不受影响。
try {
  fs.mkdirSync(dirs.downloads, { recursive: true });
} catch (err) {
  console.warn(
    `[config] 下载目录 ${dirs.downloads} 创建失败（${err.code || err.message}），` +
      '下载功能将不可用；如需使用请设置 DOWNLOAD_DIR 到可写目录',
  );
}

/** 会话密钥：优先读环境变量，否则从 data/secret.key 读取，不存在则生成 */
export function getSessionSecret() {
  if (config.sessionSecret) return config.sessionSecret;
  const file = path.join(config.dataDir, 'secret.key');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved.length >= 32) return saved;
  } catch {
    /* 首次运行 */
  }
  const secret = randomBytes(32).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}
