import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { URL } from 'node:url';
import { safeUrl } from '../lib/safeUrl.js';
import { playSig } from '../lib/playsig.js';

/**
 * 播放代理：解决浏览器端 hls.js 跨域（CORS）与源站防盗链（Referer/WAF）导致无法播放的问题。
 * 由服务端带伪装头去拉取 m3u8 / ts 分片并转发给前端；m3u8 内的相对/绝对地址会重写为本代理地址，
 * 形成递归代理，自动处理 master -> child -> ts 的层级。
 *
 * 除了「转发」，这里还负责两件客户端做不了的事：
 *
 * ① AES-128 加密 HLS 的**服务端解密**。
 *    AOSP 的 MediaPlayer（NuPlayer/HTTPLiveSource）根本没有实现 #EXT-X-KEY 解密，
 *    所以安卓端（手机端/电视端/网络版）碰到加密流一律黑屏；网页端的 hls.js 虽然支持，
 *    但要求 secure context（crypto.subtle 在 http://192.168.x.x 下不可用），
 *    手机浏览器也时好时坏。统一在服务端解掉，所有客户端拿到的都是明文分片。
 *
 * ② 伪装成分片（例如把 .ts 前面塞 75 字节 JPEG 头、后缀写成 .jpeg）的**头部剥离**。
 *    源站用这招绕防盗链，ffmpeg 能自己找同步字，但 Android 的 TS 解析器和浏览器 MSE
 *    都要求分片从 0x47 开始，不剥就是「所有客户端都播不了」。
 */

const PUBLIC_PREFIX = '/api/play?url=';

/** 单次分片处理上限：正常分片 1~3MB，超过这个量级基本是源站返错页 */
const SEG_MAX_BYTES = Number(process.env.PLAY_SEG_MAX || 16 * 1024 * 1024);

/*
 * 上游连接复用：默认 Agent 不保活，每个分片都要重新 TCP（https 还要 TLS）握手。
 * 高峰期上游本来就慢，握手往返会叠加到每个分片上；保活后同一源站的分片共用连接。
 */
const HTTP_AGENT = new http.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 64 });
const HTTPS_AGENT = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 64 });

/*
 * 已处理分片缓存（解密/剥伪装头后的明文 TS）：同一分片被拖进度回看、多人同看一集、
 * 或播放器重试时直接命中，不再回源。只缓存处理结果确认为 TS 的分片，普通流式
 * 透传分片不进缓存（避免整包缓冲拖慢首帧）。容量与 TTL 可用环境变量调整，
 * PLAY_SEG_CACHE_MB=0 可关闭。
 */
const SEG_CACHE_MAX_BYTES = Number(process.env.PLAY_SEG_CACHE_MB ?? 128) * 1024 * 1024;
const SEG_CACHE_TTL_MS = Number(process.env.PLAY_SEG_CACHE_TTL_MS || 10 * 60 * 1000);
const SEG_CACHE = new Map(); // key -> { buf, at }
let segCacheBytes = 0;

function segCacheGet(key) {
  if (!SEG_CACHE_MAX_BYTES) return null;
  const hit = SEG_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SEG_CACHE_TTL_MS) {
    SEG_CACHE.delete(key);
    segCacheBytes -= hit.buf.length;
    return null;
  }
  SEG_CACHE.delete(key); // LRU：命中后移到队尾
  SEG_CACHE.set(key, hit);
  return hit.buf;
}

function segCacheSet(key, buf) {
  if (!SEG_CACHE_MAX_BYTES || buf.length > SEG_CACHE_MAX_BYTES) return;
  const old = SEG_CACHE.get(key);
  if (old) segCacheBytes -= old.buf.length;
  SEG_CACHE.set(key, { buf, at: Date.now() });
  segCacheBytes += buf.length;
  while (segCacheBytes > SEG_CACHE_MAX_BYTES && SEG_CACHE.size > 1) {
    const [oldestKey, oldest] = SEG_CACHE.entries().next().value;
    SEG_CACHE.delete(oldestKey);
    segCacheBytes -= oldest.buf.length;
  }
}

function proxyUrl(abs) {
  // 签名跟着地址走：MediaPlayer 不会替我们带 Authorization 头，
  // 外网门禁只能靠这个 query 参数认人（详见 lib/playsig.js）
  return PUBLIC_PREFIX + encodeURIComponent(abs) + '&s=' + playSig(abs);
}

function fetchUpstream(u, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      ...extraHeaders,
    };
    // 不要主动发 accept-encoding，避免上游返回 gzip 增加解析复杂度
    // 15 秒还没回包就放弃：失效源常见的是「连上但永远不回数据」，
    // 死等只会让前端卡很久才切下一个源
    const req = lib.request(
      u,
      {
        method: 'GET',
        headers,
        timeout: Number(process.env.PLAY_TIMEOUT_MS || 15000),
        agent: u.protocol === 'https:' ? HTTPS_AGENT : HTTP_AGENT,
        insecureHTTPParser: true,
      },
      (res) => resolve(res),
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('upstream timeout'));
    });
    req.end();
  });
}

/**
 * 带退避重试的上游拉取：源站限流（429）或临时 5xx 时重试，避免「被 429 截断」导致分片损坏/爆音。
 * 4xx（404/403 等）不重试，直接交回上层处理。这是网页版爆音修复的核心之一。
 */
async function fetchUpstreamRetry(u, extra, maxRetries = 3) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 350 * attempt));
    try {
      const res = await fetchUpstream(u, extra);
      if (res.statusCode === 429 || res.statusCode >= 500) {
        res.resume();
        lastErr = new Error('上游限流/错误 ' + res.statusCode);
        continue;
      }
      return res;
    } catch (e) {
      lastErr = e;
      continue;
    }
  }
  throw lastErr || new Error('上游重试失败');
}

/** 把上游响应整包读成 Buffer（分片解密 / 伪装头检测要用，必须先拿全量） */
async function readAll(res, cap = SEG_MAX_BYTES) {
  const chunks = [];
  let bytes = 0;
  for await (const c of res) {
    bytes += c.length;
    if (bytes > cap) throw new Error('segment too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// ── AES-128 key 缓存：同一部片的 key 在整段播放里只取一次 ──
const KEY_CACHE = new Map();
const KEY_TTL_MS = 10 * 60 * 1000;
const KEY_CACHE_MAX = 300;

async function loadKey(absUrl, extraHeaders) {
  const hit = KEY_CACHE.get(absUrl);
  if (hit && Date.now() - hit.at < KEY_TTL_MS) return hit.key;
  const u = safeUrl(absUrl);
  if (!u) return null;
  let res;
  try {
    res = await fetchUpstreamRetry(u, { Referer: u.origin, Origin: u.origin });
  } catch {
    return null;
  }
  if (res.statusCode >= 400) {
    res.resume();
    return null;
  }
  const key = await readAll(res, 4096);
  if (key.length !== 16) return null; // AES-128 的 key 固定 16 字节
  if (KEY_CACHE.size >= KEY_CACHE_MAX) KEY_CACHE.clear();
  KEY_CACHE.set(absUrl, { at: Date.now(), key });
  return key;
}

/** 找 TS 同步字：连续 3 个包都以 0x47 开头才算数（避免 JPEG 里偶然出现的 0x47） */
function findTsSync(buf, limit = 4096) {
  const end = Math.min(buf.length - 376, limit);
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) return i;
  }
  return -1;
}

/**
 * 剥掉伪装头：源站把 .ts 前面塞一段图片头，播放器要求从 0x47 开始。
 * 真图片（正常海报）没有 TS 同步字，会原样返回，不会被改坏。
 */
function stripDisguise(buf) {
  if (!buf.length || buf[0] === 0x47) return buf;
  const off = findTsSync(buf);
  if (off <= 0) return buf;
  return buf.subarray(off);
}

function decryptAes128(buf, keyB64, ivHex) {
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 16) return null;
  const iv = Buffer.from(ivHex.replace(/^0x/i, '').padStart(32, '0').slice(-32), 'hex');
  if (iv.length !== 16) return null;
  try {
    const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
    return Buffer.concat([d.update(buf), d.final()]);
  } catch {
    return null;
  }
}

/** 取某个 tag 的参数值，如 IV=0x1234、URI="..." */
function tagAttr(line, name) {
  const m = new RegExp(`${name}=("([^"]*)"|0x[0-9A-Fa-f]+|[^,\\s]+)`, 'i').exec(line);
  if (!m) return null;
  return m[2] !== undefined ? m[2] : m[1];
}

/**
 * 重写播放列表。
 *
 * 顺带把 AES-128 的 key/IV 编码进每个分片地址（`_k` / `_i`），
 * 并把 #EXT-X-KEY 改写成 METHOD=NONE：客户端不需要（也不应该）再去解密。
 * 分片请求是无状态的，key 只能跟着地址走；这串 base64 就是源站本来就能公开取到的东西，
 * 不放宽任何权限。
 */
async function rewriteM3u8(body, base, extraHeaders) {
  const lines = body.split('\n');
  const out = [];
  let key = null; // { b64, ivHex | null }
  let seq = 0;

  for (const line of lines) {
    const t = line.trim();

    if (t.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      seq = Number.parseInt(t.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      out.push(line);
      continue;
    }

    if (t.startsWith('#EXT-X-KEY:')) {
      const method = String(tagAttr(t, 'METHOD') || '').toUpperCase();
      if (method === 'AES-128') {
        const uri = tagAttr(t, 'URI');
        let k = null;
        if (uri) {
          try {
            k = await loadKey(new URL(uri, base).href, extraHeaders);
          } catch {
            k = null;
          }
        }
        if (k) {
          key = { b64: k.toString('base64'), ivHex: tagAttr(t, 'IV') || null };
          // 告诉客户端「这段不加密」——分片已经被服务端解好了
          out.push('#EXT-X-KEY:METHOD=NONE');
          continue;
        }
      }
      // 不认识的加密方式（SAMPLE-AES 等）原样保留，交给客户端自己处理
      key = null;
      out.push(line);
      continue;
    }

    if (t.startsWith('#')) {
      // 处理其它 tag 里的 URI（key 之外的初始化段等）
      const m = t.match(/(URI=")([^"]+)(")/);
      if (m && !m[2].startsWith(PUBLIC_PREFIX)) {
        try {
          out.push(line.replace(m[0], m[1] + proxyUrl(new URL(m[2], base).href) + m[3]));
          continue;
        } catch {
          /* ignore */
        }
      }
      out.push(line);
      continue;
    }

    if (!t) {
      out.push(line);
      continue;
    }

    try {
      const abs = new URL(t, base).href;
      let purl = proxyUrl(abs);
      if (key) {
        // 没给 IV 时，按 RFC 8216 用分片序号（大端 128 位）当 IV
        const iv = (key.ivHex || seq.toString(16)).replace(/^0x/i, '').toLowerCase();
        purl += '&_k=' + encodeURIComponent(key.b64) + '&_i=' + iv;
      }
      out.push(purl);
      seq++; // 媒体序号随每个分片 +1（RFC 8216 §5.2）
    } catch {
      out.push(line);
    }
  }
  return out.join('\n');
}

export default async function playRoutes(app) {
  app.get('/play', async (request, reply) => {
    const raw = request.query.url;
    if (!raw) {
      return reply.code(400).send({ ok: false, error: '缺少 url 参数' });
    }
    const u = safeUrl(raw);
    if (!u) {
      return reply.code(400).send({ ok: false, error: '非法的播放地址' });
    }

    // Referer 用上游自身域名，绕过分片防盗链
    const extra = { Referer: u.origin, Origin: u.origin };

    const keyB64 = typeof request.query._k === 'string' ? request.query._k : '';
    const ivHex = typeof request.query._i === 'string' ? request.query._i : '';
    const hasKey = /^[A-Za-z0-9+/=]{20,32}$/.test(keyB64) && /^[0-9a-f]{1,32}$/i.test(ivHex);

    /*
     * Range 只用来给「整段 mp4 拖进度」，HLS 播放列表与分片一律不透传：
     *   ① 加密分片上游只回 206 部分字节 → AES-CBC 解不开，直接 502
     *      （安卓 MediaPlayer 取分片会带 Range，这一条足以让整片黑屏）；
     *   ② 伪装成 .jpeg 的分片被截断后找不到 0x47 同步点，剥头失效，客户端仍拿到假头。
     * 实测：Range: bytes=0-2047 请求同一个加密分片 → 502「分片解密失败」；
     * 去掉 Range → 200、首字节 0x47。
     */
    const range = request.headers['range'];
    const plainFile = /\.(mp4|m4v|mkv|mov|flv|webm)(\?|$)/i.test(u.pathname);
    if (range && !hasKey && plainFile) extra.Range = range;

    const segCacheKey = hasKey ? `${raw}\u0000${keyB64}\u0000${ivHex}` : raw;
    if (!plainFile && !/\.m3u8(\?|$)/i.test(u.pathname)) {
      const hit = segCacheGet(segCacheKey);
      if (hit) {
        return reply
          .header('content-type', 'video/mp2t')
          .header('content-length', hit.length)
          .header('cache-control', 'no-store')
          .send(hit);
      }
    }

    let res;
    try {
      res = await fetchUpstreamRetry(u, extra);
    } catch (e) {
      return reply.code(502).send({ ok: false, error: '上游拉取失败：' + e.message });
    }

    if (res.statusCode >= 400) {
      res.resume();
      return reply
        .code(502)
        .send({ ok: false, error: `上游返回 ${res.statusCode}`, upstream: u.href });
    }

    // 客户端断开（切集 / 关页面 / 拖进度 / hls.js 丢弃旧分片）时立刻掐掉上游。
    // 不掐的话，一个 70 秒才回包的外站会一直挂着：既占着 libuv 线程池里的 DNS 解析，
    // 也把连接配额吃满，最后连首页静态文件都读不出来（实测首页要 25 秒）。
    let upstreamDone = false;
    const abortUpstream = () => {
      if (upstreamDone) return;
      upstreamDone = true;
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    };
    reply.raw.once('close', abortUpstream);
    res.once('end', () => {
      upstreamDone = true;
    });

    const ct = String(res.headers['content-type'] || '');
    const isM3u8 =
      ct.includes('mpegurl') ||
      ct.includes('x-m3u8') ||
      /\.m3u8(\?|$)/i.test(u.pathname) ||
      /\.m3u8/i.test(raw);

    if (isM3u8) {
      const chunks = [];
      let bytes = 0;
      try {
        for await (const chunk of res) {
          bytes += chunk.length;
          // 播放列表正常只有几 KB；超过 4MB 基本是源站返回了错误页/伪装内容，直接放弃
          if (bytes > 4 * 1024 * 1024) {
            abortUpstream();
            return reply.code(502).send({ ok: false, error: '上游播放列表异常（过大）' });
          }
          chunks.push(chunk);
        }
      } catch {
        return reply.code(502).send({ ok: false, error: '上游播放列表读取中断' });
      }
      const rewritten = await rewriteM3u8(Buffer.concat(chunks).toString('utf8'), u, extra);
      return reply
        .header('content-type', 'application/vnd.apple.mpegurl')
        .header('cache-control', 'no-store')
        .send(rewritten);
    }

    // ── 分片：两种必须改写内容的情况 ──
    // ① 带 _k：上游是 AES-128 密文，服务端解成明文再给客户端
    // ② 上游 content-type 是图片：源站把 .ts 伪装成 .jpeg/.png，剥掉假头
    const maybeDisguised = /^(image|application\/octet-stream)/i.test(ct);
    if (hasKey || maybeDisguised) {
      let buf = null;

      if (hasKey) {
        // 加密分片：源站限流（429）/ 连接被掐导致分片不完整，是「网页版爆音」的主因。
        // AES-CBC 密文不完整时解密会产出乱码尾包（且常恰好 16 字节对齐，解密不报错却不是
        // 合法 TS），喂给播放器就在每个分片交界砸出爆音。这里做「重试 + 完整性校验」，
        // 实在拿不全就干净回 502 让 hls.js 自行恢复，而不是喂垃圾引发爆音。
        // 复用外层已拉到的响应作第一次尝试：此前这里先掐掉它再重新拉一遍，
        // 等于每个加密分片回源两次，高峰期白白翻倍上游请求、更容易触发限流。
        let plain = null;
        let errMsg = '分片处理失败';
        for (let attempt = 0; attempt < 3 && !plain; attempt++) {
          if (attempt > 0) await new Promise((r) => setTimeout(r, 350 * attempt));
          let segRes, segBuf;
          try {
            segRes = attempt === 0 ? res : await fetchUpstream(u, extra);
          } catch (e) {
            errMsg = '上游拉取失败：' + e.message;
            continue;
          }
          if (segRes.statusCode >= 400) {
            segRes.resume();
            if (segRes.statusCode === 429 || segRes.statusCode >= 500) {
              errMsg = '上游限流/错误 ' + segRes.statusCode;
              continue;
            }
            return reply.code(502).send({ ok: false, error: `上游返回 ${segRes.statusCode}` });
          }
          try {
            segBuf = await readAll(segRes);
          } catch (e) {
            errMsg = '分片读取失败：' + e.message;
            continue;
          }
          // AES-128-CBC 要求密文 16 字节对齐；不对齐 = 被截断
          if (segBuf.length % 16 !== 0) {
            errMsg = '分片长度不对齐（疑似被截断）';
            continue;
          }
          // 声明了 content-length 却读不满 = 被截断（含恰好 16 字节对齐的截断）
          const cl = Number(segRes.headers['content-length'] || 0);
          if (cl && segBuf.length < cl) {
            errMsg = `分片被截断（${segBuf.length}/${cl}）`;
            continue;
          }
          const p = decryptAes128(segBuf, keyB64, ivHex);
          if (!p) {
            errMsg = '分片解密失败';
            continue;
          }
          // 解密结果首字节必须是 TS 同步字 0x47，否则说明错位/截断
          if (p.length > 0 && p[0] !== 0x47) {
            errMsg = '分片解密结果非法（疑似截断/错位）';
            continue;
          }
          plain = p;
        }
        if (!plain) {
          return reply.code(502).send({ ok: false, error: errMsg });
        }
        buf = plain;
      } else {
        try {
          buf = await readAll(res);
        } catch (e) {
          abortUpstream();
          return reply.code(502).send({ ok: false, error: '分片读取失败：' + e.message });
        }
      }

      const out = stripDisguise(buf);
      const looksTs = out.length > 376 && out[0] === 0x47;
      // 既不是 TS 也没有解密需求 → 可能是真的图片（海报误走 play 代理），原样返回
      if (!looksTs && !hasKey) {
        return reply
          .header('content-type', ct || 'application/octet-stream')
          .header('content-length', buf.length)
          .header('cache-control', 'no-store')
          .send(buf);
      }
      if (looksTs) segCacheSet(segCacheKey, out);
      return reply
        .header('content-type', 'video/mp2t')
        .header('content-length', out.length)
        .header('cache-control', 'no-store')
        .send(out);
    }

    // ts / key / 其它：流式透传（含 Range 续传）
    reply.code(res.statusCode);
    reply.header('content-type', ct || 'application/octet-stream');
    if (res.headers['content-length']) {
      reply.header('content-length', res.headers['content-length']);
    }
    if (res.headers['content-range']) {
      reply.header('content-range', res.headers['content-range']);
    }
    if (res.headers['accept-ranges']) {
      reply.header('accept-ranges', res.headers['accept-ranges']);
    }
    reply.header('cache-control', 'no-store');
    return reply.send(res);
  });
}
