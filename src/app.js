// 必须是第一个 import：在任何模块读取时间之前把进程时区固定为北京时间
import { localIso } from './lib/timezone.js';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import staticPlugin from '@fastify/static';
import multipart from '@fastify/multipart';
import zlib from 'node:zlib';

import { config, getSessionSecret } from './config.js';
import { initDb, closeDb, getDb, getPublicSettings } from './db/index.js';
import { ensureTitleKey } from './lib/titlekey.js';
import { ensureLatencyColumn } from './lib/speedtest.js';
import { publicPrimary } from './lib/primary.js';
import { bootstrap } from './db/bootstrap.js';
import { HttpError, ok } from './lib/http.js';

import authRoutes from './routes/auth.js';
import publicRoutes from './routes/public.js';
import adminRoutes from './routes/admin.js';
import maintenanceRoutes from './routes/maintenance.js';
import adminUiRoutes from './routes/adminUi.js';
import playRoutes from './routes/play.js';
import liveRoutes from './routes/live.js';
import tvboxRoutes from './routes/tvbox.js';
import historyRoutes from './routes/history.js';
import doubanRoutes from './routes/douban.js';
import refreshRoutes from './routes/refresh.js';
import feedRoutes from './routes/feed.js';
import downloadRoutes from './routes/download.js';
import imgRoutes from './routes/img.js';
import appVersionRoutes from './routes/appversion.js';
import { startScheduler } from './scheduler.js';
import { verifyPlaySig } from './lib/playsig.js';
import { isLibraryPlayUrl } from './lib/playallow.js';
import { enableFetchKeepAlive } from './lib/keepalive.js';
import { checkRateLimit } from './lib/ratelimit.js';

/** 从原始 URL 里取一个 query 参数（onRequest 阶段 request.query 还没解析好，自己来） */
function urlParam(url, name) {
  const q = String(url || '').indexOf('?');
  if (q < 0) return '';
  try {
    return new URLSearchParams(String(url).slice(q + 1)).get(name) || '';
  } catch {
    return '';
  }
}

/** 判断 TCP 对端是否在局域网内（回环 + RFC1918 + IPv6 ULA/链路本地） */
function isLanAddress(addr) {
  if (!addr) return false;
  let s = String(addr);
  if (s.startsWith('::ffff:')) s = s.slice(7); // IPv4-mapped IPv6
  if (s === '::1' || s === 'localhost' || s.startsWith('127.')) return true;
  if (s.startsWith('192.168.') || s.startsWith('10.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(s)) return true; // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]:/i.test(s)) return true; // fe80::/10 链路本地
  // 已弃用 Tailscale：CGNAT 段 100.64.0.0/10 不再视为可信网段，
  // 从该网段进来与其它公网来源一样需要访问口令。
  return false;
}

export async function buildApp() {
  const app = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: 4 * 1024 * 1024,
    trustProxy: true,
  });

  app.decorate('sessionSecret', getSessionSecret());

  await app.register(cookie, { secret: app.sessionSecret });
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });

  // 全局 fetch 连接保活：采集/海报/豆瓣等回源共用连接池，不再每请求重新握手
  enableFetchKeepAlive(app.log);

  // IP 限流：搜索/播放代理/海报/后台登录防刷（局域网豁免前三者，阈值见 lib/ratelimit.js）
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];
    const ip = request.raw.socket?.remoteAddress || request.ip || '';
    const limited = checkRateLimit(path, ip, isLanAddress(ip));
    if (limited) {
      return reply
        .code(429)
        .header('retry-after', String(limited.retryAfterSec))
        .send({ ok: false, error: '请求太频繁，请稍后再试', code: 'RATE_LIMITED' });
    }
  });

  // 统一错误处理
  app.setErrorHandler((err, request, reply) => {
    // 流式响应（/api/play、/api/live/play 的 m3u8 改写等）一旦已经写出响应头，
    // 就不能再 send() —— 二次发送会抛 ERR_HTTP_HEADERS_SENT，把一个本可忽略的
    // 上游中断放大成整条链路报错。此时只记日志，并断开连接让客户端自己重试。
    if (reply.sent || reply.raw.headersSent) {
      request.log.error({ err }, '响应已开始发送后出错，无法再返回错误响应');
      try {
        reply.raw.destroy();
      } catch {
        /* ignore */
      }
      return reply;
    }
    if (err instanceof HttpError) {
      return reply.code(err.status).send({ ok: false, error: err.message, code: err.code });
    }
    if (err.validation) {
      return reply.code(400).send({ ok: false, error: '参数不合法', code: 'VALIDATION' });
    }
    request.log.error(err);
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    return reply
      .code(status)
      .send({ ok: false, error: status === 500 ? '服务器内部错误' : err.message });
  });

  // 可选整站口令（HTTP Basic）：设置 GATE_USER/GATE_PASS 后，来自**非局域网**的请求要认证。
  // 家里（192.168/10/172.16-31/::1/fc00::）无感直连，从外网 IPv6 进来才要口令——
  // 否则下载接口无鉴权，任何能连上的人都可让 NAS 往磁盘里写文件。
  if (config.gateUser && config.gatePass) {
    const expect = Buffer.from(`Basic ${Buffer.from(`${config.gateUser}:${config.gatePass}`).toString('base64')}`);
    app.addHook('onRequest', async (request, reply) => {
      const path = request.url.split('?')[0];
      // 放行三类不含影库数据的公开请求：
      // ① /api/ping 探活，前台靠它判断在线；
      // ② /api/app/version + /api/app/apk 版本检查与安装包下载。
      //    手机端/网络版用系统 DownloadManager 下载 APK，那是独立系统服务，
      //    不会带 App 的 Basic 口令；不放行就会把 401 的 JSON 存成 .apk，
      //    安装时提示「安装包已损坏」，外网在线更新永远无法成功。
      //    版本信息与 APK 是公开分发物，后台/影片/采集接口仍全部需要口令。
      if (path === '/api/ping' || path === '/api/app/version' || path === '/api/app/apk') return;
      // 播放代理单独放行（只放行「本站片库的流」）：
      // Android 的 MediaPlayer 不会带我们加的 Authorization 头，URL 里的 user:pass@ 它也不认，
      // 不放行就是「网络版每个分片都 401、怎么点都播不出来，而浏览器一切正常」。
      // 两道闸：① 地址是 episodes 表里原样的地址；② 或者带服务端下发的签名（改写 m3u8 时追加）。
      if (path === '/api/play') {
        const target = urlParam(request.url, 'url');
        if (target) {
          if (verifyPlaySig(target, urlParam(request.url, 's'))) return;
          if (isLibraryPlayUrl(target)) return;
        }
      }
      // 注意：必须用 TCP 层地址，不能用 request.ip —— trustProxy 打开后 XFF 可被伪造绕过
      if (isLanAddress(request.raw.socket.remoteAddress)) return;
      const got = Buffer.from(String(request.headers.authorization || ''));
      if (got.length === expect.length && timingSafeEqual(got, expect)) return;
      return reply
        .code(401)
        .header('www-authenticate', 'Basic realm="DClaw", charset="UTF-8"')
        .send({ ok: false, error: '需要访问口令' });
    });
  }

  // 极轻量探活：不碰数据库，供前台判断“服务是否在线”，避免把慢请求误判成断网
  app.get('/api/ping', async () => ok({ pong: 1, t: Date.now() }));

  app.get('/api/health', async () => {
    const db = getDb();
    const v = db.prepare('SELECT COUNT(*) AS n FROM videos').get().n;
    return ok({ status: 'up', videos: v, time: localIso() });
  });

  // HTML 页面不缓存：后台改的站点设置（站点名称等）刷新前台立即生效。
  // 静态 JS/CSS/图片仍保持长缓存（文件名带哈希）。
  app.addHook('onSend', async (request, reply, payload) => {
    // 统一错误包络：play.js / live.js / admin.js 里有不少手写 {ok:false,error}（无 code），
    // 客户端无法按错误码分流。这里在发送前统一补齐，避免逐个接口漏改。
    // 流式响应（m3u8/TS/APK）是 Buffer/Stream，typeof 不是 string，天然跳过。
    if (typeof payload === 'string' && payload.startsWith('{"ok":false') && !payload.includes('"code"')) {
      try {
        const obj = JSON.parse(payload);
        if (obj && obj.ok === false && !obj.code) {
          const s = reply.statusCode;
          obj.code =
            s === 401 ? 'UNAUTHORIZED'
              : s === 403 ? 'FORBIDDEN'
                : s === 404 ? 'NOT_FOUND'
                  : s === 400 ? 'BAD_REQUEST'
                    : s === 502 ? 'UPSTREAM'
                      : s === 503 ? 'UNAVAILABLE'
                        : 'ERROR';
          return JSON.stringify(obj);
        }
      } catch {
        /* 非 JSON，原样返回 */
      }
    }
    const ct = String(reply.getHeader('content-type') || '');
    if (request.url.startsWith('/assets/')) {
      // 带哈希的构建产物：长缓存
      if (/\.(js|css|woff2?|png|jpg|svg|webp)$/.test(request.url)) {
        reply.header('cache-control', 'public, max-age=31536000, immutable');
      }
      return payload;
    }
    // 稳定只读接口允许客户端缓存 60s：站点/分类树/筛选候选/榜单/首页这类数据变化慢，
    // 手机端 WebView 重复进入页面不必每次重拉，省流量且首屏更快。
    // （后台改完这些配置后最多 60s 客户端自动刷新，与下面 text/html 的 no-cache 策略一致。）
    if (/^\/(api\/site|api\/categories|api\/facets|api\/rank|api\/home)(\?|$)/.test(request.url)) {
      reply.header('cache-control', 'public, max-age=60');
      return payload;
    }
    if (ct.startsWith('text/html')) {
      // no-cache（而非 no-store）：允许缓存但每次校验，在线时改设置立刻生效，
      // 离线时手机端 WebView 仍能用缓存启动页面壳。
      reply.header('cache-control', 'no-cache');
    }
    return payload;
  });

  // 文本资源 gzip/brotli 压缩：仅压缩 text/html、js、css、json、svg 等文本类响应，
  // 绝不压缩视频流与二进制图片（/api/play、/api/live、/api/img、/api/download、uploads/ 显式跳过），
  // 既降低首屏与接口传输体积，又不会拖慢或破坏播放。优先 brotli，其次 gzip。
  //
  // 异步压缩 + 结果缓存：此前用 brotliCompressSync 在事件循环里同步压缩，
  // 高峰期多人同时请求会互相排队（连带播放代理一起抖）。现在改异步（libuv 线程池），
  // 且相同内容只压一次——静态 JS/CSS 每次刷新直接命中缓存，等于伺服时预压缩。
  // 这也替代了单独的前端构建压缩步骤：不改 web/ 结构、无构建产物漂移风险，
  // 回退只需 COMPRESS_CACHE_MB=0 关缓存（仍是异步压缩）。
  const COMPRESSIBLE = /^(text\/html|text\/css|application\/(javascript|json|xml)|image\/svg\+xml|application\/manifest\+json)/i;
  const brotliAsync = promisify(zlib.brotliCompress);
  const gzipAsync = promisify(zlib.gzip);
  const COMP_CACHE_MAX = Number(process.env.COMPRESS_CACHE_MB ?? 32) * 1024 * 1024;
  const compCache = new Map(); // sha1+enc -> Buffer
  let compCacheBytes = 0;
  async function compressCached(buf, enc) {
    let key = null;
    if (COMP_CACHE_MAX > 0) {
      key = enc + ':' + createHash('sha1').update(buf).digest('hex');
      const hit = compCache.get(key);
      if (hit) {
        compCache.delete(key);
        compCache.set(key, hit); // LRU
        return hit;
      }
    }
    const out = enc === 'br'
      ? await brotliAsync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
      : await gzipAsync(buf, { level: 6 });
    if (key && out.length < COMP_CACHE_MAX) {
      compCache.set(key, out);
      compCacheBytes += out.length;
      while (compCacheBytes > COMP_CACHE_MAX && compCache.size > 1) {
        const [oldKey, oldBuf] = compCache.entries().next().value;
        compCache.delete(oldKey);
        compCacheBytes -= oldBuf.length;
      }
    }
    return out;
  }
  app.addHook('onSend', async (request, reply, payload) => {
    // 已经被压缩过（或 Fastify 内置）则跳过
    if (reply.getHeader('content-encoding')) return payload;
    const ct = String(reply.getHeader('content-type') || '');
    if (!COMPRESSIBLE.test(ct)) return payload;
    const url = request.url.split('?')[0];
    if (/^\/(api\/play|api\/live|api\/img|api\/download|api\/proxy|uploads\/)/.test(url)) return payload;
    if (request.method === 'HEAD') return payload; // HEAD 无响应体，不压缩（静态插件给的是空字符串流）
    const accept = String(request.headers['accept-encoding'] || '');
    const enc = accept.includes('br') ? 'br' : accept.includes('gzip') ? 'gzip' : null;
    if (!enc) return payload;
    // 流式响应：静态文件（非 /api/）先收集（上限 4MB）再走缓存压缩，刷新直接命中；
    // API 流式响应保持管道压缩；超上限的静态流重组后管道压缩，不整包占内存。
    if (payload && typeof payload.pipe === 'function') {
      if (!url.startsWith('/api/')) {
        const chunks = [];
        let bytes = 0;
        let overflow = false;
        for await (const rawChunk of payload) {
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk));
          bytes += chunk.length;
          if (bytes > 4 * 1024 * 1024) { overflow = true; chunks.push(chunk); break; }
          chunks.push(chunk);
        }
        if (!overflow) {
          const buf = Buffer.concat(chunks);
          if (buf.length < 1024) return buf; // 太小不压缩，也不带 content-encoding
          const out = await compressCached(buf, enc);
          reply.header('content-encoding', enc);
          reply.header('content-length', out.length);
          reply.header('vary', 'accept-encoding');
          return out;
        }
        // 超上限：把已读部分与剩余流拼回去，管道压缩
        const rest = payload;
        const head = chunks;
        async function* gen() {
          for (const c of head) yield c;
          for await (const c of rest) yield c;
        }
        payload = Readable.from(gen());
      }
      reply.header('content-encoding', enc);
      reply.removeHeader('content-length');
      reply.header('vary', 'accept-encoding');
      const compressor = enc === 'br'
        ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
        : zlib.createGzip({ level: 6 });
      payload.pipe(compressor);
      return compressor;
    }
    // 关键修复：只在「确实会压缩」时才设置 content-encoding。
    // 之前先设了 gzip 头、小响应又原样返回，导致客户端解压损坏（Z_DATA_ERROR），
    // 表现为后台小接口（登录、/me 等 <1KB 响应）全部不可用。
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
    if (buf.length < 1024) return payload; // 太小，不压缩，也绝不带 content-encoding
    const out = await compressCached(buf, enc);
    reply.header('content-encoding', enc);
    reply.header('content-length', out.length);
    reply.header('vary', 'accept-encoding');
    return out;
  });

  // 前台公开接口：站点信息 + 导航分类
  // 导航只给「没被禁用」的主分类：后台禁用某个主分类后，首页顶部导航和首页分区都不该再出现它。
  // kind='video' 同理：图文（图库/小说/资讯）走自己的 #/content 页，不能混进影视分类侧栏。
  app.get('/api/site', async () => {
    const db = getDb();
    const settings = getPublicSettings();
    const categories = db
      .prepare(
        `SELECT id, name, slug, parent_id AS parentId, sort, icon
         FROM categories
         WHERE parent_id IS NULL AND disabled = 0 AND kind = 'video'
         ORDER BY sort ASC, id ASC`,
      )
      .all();
    // 固定主采集源：客户端启动/播放页只读这一个字段，不再逐片测速。
    // 字段集恒定（sourceId/name/latencyMs/fixed），没有主源时也给全字段，避免客户端空指针。
    return ok({ ...settings, categories, primarySource: publicPrimary(db) });
  });

  // 单独的主源接口：App 与网页版播放页共用，避免为了拿主源去拉整棵分类树
  app.get('/api/primary-source', async () => ok(publicPrimary(getDb())));

  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(publicRoutes, { prefix: '/api' });
  // 播放代理：绕过跨域与防盗链，解决前台无法播放
  await app.register(playRoutes, { prefix: '/api' });
  // IPTV 直播：频道解析 + 放宽内网的直播代理 + EPG
  await app.register(liveRoutes, { prefix: '/api' });
  // TVBox / 影视TV 订阅：把本库包装成苹果CMS接口，供电视端客户端直连
  await app.register(tvboxRoutes, { prefix: '/api/tvbox' });
  // 播放记录与收藏：免登录，按设备标识区分
  await app.register(historyRoutes, { prefix: '/api' });
  // 海报图片代理 + 本地缓存：绕开第三方图床的防盗链/限流（实测 64% 的外链直接失败）
  await app.register(imgRoutes, { prefix: '/api' });
  // 豆瓣元数据：海报兜底（源站图裂图时用）
  await app.register(doubanRoutes, { prefix: '/api' });
  // 单片回源刷新：打开播放页时向采集源重新拉取该剧的最新集数
  await app.register(refreshRoutes, { prefix: '/api' });
  // 浏览即实时取数：网页版 / 局域网版下拉加载走这条新管线（不动 /api/videos）
  await app.register(feedRoutes, { prefix: '/api' });
  // 播放页下载到 NAS：服务端 ffmpeg 落盘到固定目录
  await app.register(downloadRoutes, { prefix: '/api' });

  // App 版本检查 + 安装包下载（手机端「检测更新」用）
  await app.register(appVersionRoutes);

  // 后台管理接口（模块 3）
  await app.register(adminRoutes, { prefix: '/api/admin' });
  // 存储维护：采集数据体检 + 清理（日志裁剪 / 原始 JSON / 僵尸片 / VACUUM）
  await app.register(maintenanceRoutes, { prefix: '/api/admin/maintenance' });
  // 后台管理界面（独立静态页，不依赖 vite 构建）
  await app.register(adminUiRoutes);

  // 静态资源：上传的海报等
  await app.register(staticPlugin, {
    root: path.join(config.dataDir, 'uploads'),
    prefix: '/uploads/',
    decorateReply: false,
  });

  // 前端构建产物 + SPA fallback
  const hasWeb = fs.existsSync(path.join(config.webDist, 'index.html'));
  if (hasWeb) {
    await app.register(staticPlugin, {
      root: config.webDist,
      prefix: '/',
      wildcard: false,
      // 关掉插件自带的 Cache-Control：它默认写 `public, max-age=0` 到 Fastify 内部头表，
      // flush 时会把下面 setHeaders 写在 raw 上的长缓存覆盖掉（实测线上 js/css 全是 max-age=0，
      // 每次刷新重下 hls.min.js 124KB + 5 个 app.*.js）。关掉后由 setHeaders 单独决定。
      cacheControl: false,
      setHeaders(res, filePath) {
        // HTML / Service Worker / manifest 永远不缓存：SW 脚本被长缓存会卡住
        // 前台更新（新版壳永远装不上），manifest 改名/改图标也要立即生效。
        if (filePath.endsWith('.html') || filePath.endsWith('sw.js') ||
            filePath.endsWith('.webmanifest')) {
          res.setHeader('Cache-Control', 'no-cache');
          return;
        }
        if (/\.(js|css|woff2?|png|jpg|svg|webp)$/.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          return;
        }
        // 其它类型（.json/.map/.ico 等）没有版本号，保守走协商缓存，避免被启发式长缓存
        res.setHeader('Cache-Control', 'no-cache');
      },
    });

    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ ok: false, error: '接口不存在', code: 'NOT_FOUND' });
      }
      if (request.method !== 'GET') {
        return reply.code(405).send({ ok: false, error: '方法不允许' });
      }
      return reply
        .header('Cache-Control', 'no-cache')
        .type('text/html')
        .send(fs.createReadStream(path.join(config.webDist, 'index.html')));
    });
  } else {
    app.log.warn(`未找到前端构建产物：${config.webDist}（开发时请单独运行 vite dev）`);
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ ok: false, error: '接口不存在', code: 'NOT_FOUND' });
      }
      return reply.type('text/html').send(
        '<h2>DClaw 影库</h2><p>前端尚未构建。请在 web 目录执行 <code>npm run build</code>。</p>',
      );
    });
  }

  return app;
}

export async function startServer() {
  initDb();
  bootstrap();
  // 同名归并：给历史影片补上归一化标题键（钢铁侠 / 钢铁侠国语 / 钢铁侠（原声版）算同一部）
  try {
    const r = ensureTitleKey(getDb());
    if (r.updated || r.ruleChanged || r.force) {
      console.log(
        `[title-key] 规则 v${r.version}：重算 ${r.updated} 条，标题组 ${r.groupsBefore} → ${r.groupsAfter}，代表行 ${r.reps ?? '—'}，耗时 ${r.ms}ms`,
      );
    }
  } catch (err) {
    console.error('[title-key] 初始化失败：', err && err.message);
  }
  // 采集源测速结果列（latency_ms），缺失时自动补上
  try {
    ensureLatencyColumn(getDb());
  } catch (err) {
    console.error('[speedtest] 初始化失败：', err && err.message);
  }

  const app = await buildApp();

  const shutdown = async (signal) => {
    app.log.info(`收到 ${signal}，正在关闭…`);
    try {
      await app.close();
      closeDb();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  startScheduler(app.log);
  app.log.info(
    `DClaw 影库已启动：http://${['0.0.0.0', '::'].includes(config.host) ? 'localhost' : config.host}:${config.port}` +
      (config.gateUser ? `（对外网来源要求口令，用户 ${config.gateUser}）` : ''),
  );
  app.log.info(`数据目录：${config.dataDir}`);

  // 启动 90 秒后低并发预热海报缓存（别和首页聚合抢 IO）。关掉设 WARM_POSTERS=0。
  if (process.env.WARM_POSTERS !== '0') {
    const headers =
      config.gateUser && config.gatePass
        ? { authorization: 'Basic ' + Buffer.from(`${config.gateUser}:${config.gatePass}`).toString('base64') }
        : {};
    setTimeout(() => {
      app.inject({ method: 'GET', url: '/api/img/warm?limit=150', headers }).catch(() => {});
    }, 90 * 1000).unref();
  }

  // 启动即 ANALYZE：刷新索引统计信息，避免冷查询因过期统计选错执行计划（曾让冷首页 4.4s）。
  try {
    getDb().exec('ANALYZE');
    app.log.info('ANALYZE 完成（索引统计已刷新）');
  } catch (err) {
    app.log.warn('ANALYZE 失败：' + (err && err.message));
  }

  // 启动即串行预热「首页 → 榜单」，之后按周期续命，让真实用户几乎永远命中热缓存：
  //  · /home 是十几次全表查询，冷算 0.2~0.9s，缓存 5 分钟 → 每 4 分钟预热一次；
  //  · rankGroups 是全表 GROUP BY，冷算更久，缓存 10 分钟 → 每 9 分钟预热一次。
  // 以前 rank 要等 60 秒才预热，重启后第一分钟切榜单页是冷的；现在排在首页预热之后立刻跑。
  // 两者串行而非并发：弱 NAS 上两个全表聚合并发会互抢 IO，串行反而更快完成。
  const warmHeaders = config.gateUser && config.gatePass
    ? { authorization: 'Basic ' + Buffer.from(`${config.gateUser}:${config.gatePass}`).toString('base64') }
    : {};
  const warmHome = () => app.inject({ method: 'GET', url: '/api/home', headers: warmHeaders }).catch(() => {});
  const warmRank = () => app.inject({ method: 'GET', url: '/api/rank?type=hot', headers: warmHeaders }).catch(() => {});
  setTimeout(() => { warmHome().then(warmRank); }, 2500).unref();
  setInterval(warmHome, 4 * 60 * 1000).unref();
  setInterval(warmRank, 9 * 60 * 1000).unref();

  return app;
}
