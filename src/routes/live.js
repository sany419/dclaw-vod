import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { URL } from 'node:url';
import { getSetting } from '../db/index.js';
import { ok } from '../lib/http.js';
import { localIso } from '../lib/timezone.js';

/**
 * IPTV 直播模块（公开接口）：
 *   GET  /api/live/channels  —— 读取 `iptv` 设置，解析 M3U / TXT / 自定义 源，按分组返回频道
 *   GET  /api/live/play      —— 直播代理（放宽 SSRF：放行内网 / CGNAT，仅拦本机与链路本地 metadata）
 *
 * 说明：运营商 IPTV 源常位于内网（10.x / 100.64/10 CGNAT 等），
 * 因此直播代理必须允许内网地址访问，否则源里的 m3u8 / ts 拉不到。
 * 该代理仅在「信任的内网」环境下暴露才是安全的，公网暴露需自行加反代鉴权。
 */

const LIVE_PREFIX = '/api/live/play?url=';

// 放宽版 SSRF：放行内网 / CGNAT，仅拦截本机与云元数据地址
function safeUrlLive(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase();
  if (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    h === '0.0.0.0' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === '169.254.169.254' // 云元数据，禁止代理访问
  ) {
    return null;
  }
  return u;
}

/**
 * 拉取上游，**自动跟随 302 重定向**（最多 8 跳）。
 *
 * 为什么必须跟：运营商 IPTV 的 m3u8 几乎都会 302 跳到 CDN（而且是连续两跳），
 * 不跟随就会拿到一个「有响应头、没有响应体」的空响应 —— 上层按 .m3u8 判定后
 * 又去重写播放列表，最终给前端一份空 m3u8，表现为「点了没反应 / 一直转圈」。
 * 响应对象上带 finalUrl，重写相对路径时要用最终地址做基准。
 */
function fetchUpstreamLive(u, extraHeaders = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      Accept: '*/*',
      ...extraHeaders,
    };
    const req = lib.request(
      u,
      { method: 'GET', headers, timeout: 20000, insecureHTTPParser: true },
      (res) => {
        const code = res.statusCode || 0;
        const loc = res.headers.location;
        if (code >= 300 && code < 400 && loc && redirects < 8) {
          res.resume();
          let next;
          try {
            next = new URL(loc, u);
          } catch {
            return reject(new Error('上游重定向地址非法'));
          }
          if (next.protocol !== 'http:' && next.protocol !== 'https:') {
            return reject(new Error('上游重定向协议不支持'));
          }
          fetchUpstreamLive(next, extraHeaders, redirects + 1).then(resolve, reject);
          return;
        }
        res.finalUrl = u.href;
        resolve(res);
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('upstream timeout'));
    });
    req.end();
  });
}

/* ---------- 音频编码探测 ----------
 * 运营商 IPTV 台的音频绝大多数是 MP2（MPEG-1 Layer II）：
 *   - 浏览器 hls.js 走 MSE 解不了 MP2 → 破音 / 报解码错；
 *   - Android 原生 MediaPlayer 同样解不了 MP2 → App 直播直接放不出来。
 * 必须转成 AAC。但源本来就是 AAC 时直接 copy，既零画质损失又几乎不耗 CPU。
 * 用 ffprobe 探一次并缓存 30 分钟（直播源不会频繁换编码）。
 */
const AUDIO_TTL = 30 * 60 * 1000;
const audioCodecCache = new Map();

function probeAudioCodec(url) {
  const hit = audioCodecCache.get(url);
  if (hit && Date.now() - hit.at < AUDIO_TTL) return Promise.resolve(hit.codec);
  return new Promise((resolve) => {
    const args = [
      '-v', 'error',
      '-user_agent', FF_UA,
      '-rw_timeout', '15000000',
      '-probesize', '1000000',
      '-analyzeduration', '1500000',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name',
      '-of', 'csv=p=0',
      url,
    ];
    let out = '';
    let done = false;
    const proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { proc.kill('SIGKILL'); } catch {}
      resolve('');
    }, 8000);
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('error', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve('');
    });
    proc.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const codec = (out.split('\n').map((x) => x.trim()).filter(Boolean)[0] || '').toLowerCase();
      audioCodecCache.set(url, { at: Date.now(), codec });
      resolve(codec);
    });
  });
}

/**
 * 音频输出参数。
 * 源已是 AAC → copy（无损、零 CPU）；否则转 AAC。
 * MP2 的 256kbps 转成 128k AAC 足够，听感与原生 AAC 台一致。
 */
function audioArgs(codec, bitrate) {
  if (codec === 'aac') return ['-c:a', 'copy'];
  return ['-c:a', 'aac', '-b:a', bitrate || '128k', '-ac', '2', '-ar', '48000'];
}

function rewriteM3u8Live(body, base) {
  const lines = body.split('\n');
  const out = [];
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('#')) {
      const m = t.match(/(URI=")([^"]+)(")/);
      if (m && !m[2].startsWith(LIVE_PREFIX)) {
        try {
          const abs = new URL(m[2], base).href;
          out.push(line.replace(m[0], m[1] + LIVE_PREFIX + encodeURIComponent(abs) + m[3]));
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
      out.push(LIVE_PREFIX + encodeURIComponent(abs));
    } catch {
      out.push(line);
    }
  }
  return out.join('\n');
}

/* ---------- 解析 ---------- */

function parseM3U(text) {
  const lines = (text || '').split(/\r?\n/);
  const out = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const logoM = line.match(/tvg-logo="([^"]*)"/i);
      const groupM = line.match(/group-title="([^"]*)"/i);
      const nameM = line.match(/,(.*)$/);
      cur = {
        name: nameM ? nameM[1].trim() : '未命名频道',
        logo: logoM ? logoM[1] : '',
        group: groupM ? groupM[1].trim() : '',
      };
    } else if (line.startsWith('#EXTGRP:')) {
      if (cur) cur.group = line.slice(8).trim();
    } else if (line.startsWith('#')) {
      continue;
    } else {
      const url = line;
      if (!cur) cur = { name: url, logo: '', group: '' };
      cur.url = url;
      out.push(cur);
      cur = null;
    }
  }
  return out;
}

// TXT / 自定义：支持 名称,地址 / 名称|地址 / 名称$地址 / 裸地址
function parseList(text) {
  const lines = (text || '').split(/\r?\n/);
  const out = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let name = '';
    let url = '';
    let sepIdx = -1;
    for (const s of [',', '|', '\t', '$']) {
      const i = line.indexOf(s);
      if (i > 0 && (sepIdx < 0 || i < sepIdx)) sepIdx = i;
    }
    if (sepIdx > 0) {
      name = line.slice(0, sepIdx).trim();
      url = line.slice(sepIdx + 1).trim();
    } else {
      url = line;
      name = line;
    }
    if (!url) continue;
    out.push({ name, url, logo: '', group: '' });
  }
  return out;
}

function parseChannels(text, type) {
  const isM3U = type === 'm3u' || /#EXTM3U|#EXTINF/i.test(text || '');
  return isM3U ? parseM3U(text) : parseList(text);
}

async function loadSource(src) {
  let text = src.content || '';
  if (!text && src.url) {
    const u = safeUrlLive(src.url);
    if (!u) throw new Error('源地址非法或禁止访问：' + src.url);
    text = await new Promise((resolve, reject) => {
      fetchUpstreamLive(u)
        .then((res) => {
          if (res.statusCode >= 400) {
            res.resume();
            return reject(new Error('上游返回 ' + res.statusCode));
          }
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve(body));
        })
        .catch(reject);
    });
  }
  if (!text) return [];
  return parseChannels(text, src.type);
}

/* ---------- 路由 ---------- */

let cache = { at: 0, data: null, fp: '' };
let epgCache = { at: 0, data: null, fp: '' };
const TTL = 5 * 60 * 1000;
const EPG_TTL = 30 * 60 * 1000;

/**
 * 配置变化的指纹：设置被任何途径改动（后台保存 / 直接改库）后缓存自动失效，
 * 避免"删了源前台还显示旧频道"这类缓存穿透问题。
 */
function cfgFingerprint(cfg) {
  try {
    return JSON.stringify({
      e: !!cfg.enabled,
      s: (cfg.sources || []).map((x) => [x && x.id, x && x.type, x && x.url, x && x.disabled, x && (x.content || '').length]),
      p: (cfg.epgs || []).map((x) => [x && x.id, x && x.url, x && x.disabled]),
    });
  } catch {
    return String(Date.now());
  }
}

/* ---------- 频道图标 ----------
 * 运营商 M3U 基本不带 tvg-logo，而外网台标库在国内家宽/内网基本不可达，
 * 所以按频道名现场生成 SVG 台标：底色由频道名哈希决定（同名永远同色），
 * 文字取最有辨识度的部分（CCTV 数字 / 卫视省名 / 名称前两字），零外网依赖。
 */
const iconCache = new Map();

function xmlEsc(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c],
  );
}

function hueOf(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h % 360;
}

// 把频道名拆成「主字 + 副字」两行，尽量一眼认出来
function splitChannelName(raw) {
  let name = String(raw || '').trim().replace(/\s+/g, ' ');
  name = name.replace(/[（(]\s*[^)）]*[)）]\s*$/, '').trim();
  const clean =
    name.replace(/\s*(高清|超清|蓝光|4K|8K|UHD|FHD|HD|\d{3,4}P)\s*$/i, '').trim() || name;

  let m = clean.match(/^(CCTV)[\s-]*([0-9]{1,2}\s*\+?K?)?[\s-]*(.*)$/i);
  if (m) {
    const num = (m[2] || '').replace(/\s+/g, '');
    const rest = (m[3] || '').replace(/^[-–—\s]+/, '');
    if (num) return { main: num, sub: 'CCTV' + (rest ? ' ' + rest : '') };
    return { main: 'CCTV', sub: rest };
  }
  m = clean.match(/^(CGTN)[\s-]*(.*)$/i);
  if (m) return { main: 'CGTN', sub: (m[2] || '').replace(/^[-–—\s]+/, '') };

  // 英文前缀（CHC高清电影 / VOA 美国之音 / KBS World）：整段英文当主字
  m = clean.match(/^([A-Za-z][A-Za-z0-9.&+-]{0,6})\s*(.*)$/);
  if (m && Array.from(m[1]).length >= 2) return { main: m[1].toUpperCase(), sub: m[2] };

  m = clean.match(/^(.{1,6}?)(卫视)$/);
  if (m) return { main: m[1], sub: '卫视' };

  const chars = Array.from(clean.replace(/\s+/g, ''));
  if (chars.length <= 2) return { main: clean, sub: '' };
  return { main: chars.slice(0, 2).join(''), sub: chars.slice(2).join('').slice(0, 5) };
}

function fitSize(text, cap) {
  const w = Array.from(String(text)).reduce(
    (a, ch) => a + (/[\x00-\x7F]/.test(ch) ? 0.58 : 1),
    0,
  );
  return Math.max(18, Math.min(cap, Math.round(100 / Math.max(w, 1.5))));
}

function buildChannelIcon(raw) {
  const { main, sub } = splitChannelName(raw);
  const hue = hueOf(String(raw || ''));
  const c1 = `hsl(${hue},64%,47%)`;
  const c2 = `hsl(${(hue + 24) % 360},68%,33%)`;
  const mSize = fitSize(main, 62);
  const sSize = sub ? Math.max(12, Math.min(18, Math.round(88 / Math.max(Array.from(sub).length, 3)))) : 0;
  const mainY = sub ? 74 : 82;
  const subY = mainY + 26;
  const font = "'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC',system-ui,sans-serif";
  const subText = sub && Array.from(sub).length > 7 ? Array.from(sub).slice(0, 7).join('') + '…' : sub;

  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">' +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs>` +
    '<rect width="128" height="128" rx="26" fill="url(#g)"/>' +
    '<circle cx="102" cy="26" r="46" fill="#ffffff" opacity="0.07"/>' +
    `<text x="64" y="${mainY}" text-anchor="middle" font-family="${font}" font-size="${mSize}" ` +
    'font-weight="700" fill="#ffffff" letter-spacing="0.5">' +
    xmlEsc(main) +
    '</text>' +
    (subText
      ? `<text x="64" y="${subY}" text-anchor="middle" font-family="${font}" font-size="${sSize}" ` +
        'font-weight="500" fill="#ffffff" opacity="0.88">' +
        xmlEsc(subText) +
        '</text>'
      : '') +
    '</svg>'
  );
}

export function clearLiveCache() {
  cache = { at: 0, data: null, fp: '' };
  epgCache = { at: 0, data: null, fp: '' };
}

/* ---------- 直播转码 ----------
 * 国内 IPTV（山东移动等）普遍是 H.264 + MPEG-1 音频(MP2)，
 * 浏览器 MSE 不支持 MP2，网页必然播不了（PotPlayer 有内置解码所以正常）。
 * 这里用 ffmpeg 转成浏览器能放的 H.264 + AAC，再以 HLS 输出给前端。
 *
 * 画质档位（q 参数）：
 *   high 原画 —— 视频直通、只转音频，CPU 几乎不占，局域网首选
 *   hd   720p —— 约 1.8 Mbps，家宽/4G 通用
 *   sd   540p —— 约 1.0 Mbps，弱网
 *   low  360p —— 约 0.55 Mbps，手机流量
 * 编码器优先走核显（QSV → VAAPI），失败自动降到 CPU(x264)，保证一定能出流。
 */
const TRANS_ROOT = path.join('/tmp', 'dclaw-live');
// 转码会话上限。之前是 3，家人同时看几个台就会互相把会话踢掉（表现为「切台后另一个台播不了」）。
// 视频走 copy 直通、CPU 开销很小，6 个会话完全扛得住。
const MAX_SESSIONS = 6;
// 空闲回收时间。客户端播放时会持续拉分片（每次都刷新 lastAccess），
// 但刚进播放器的几分钟可能只在缓冲，所以给足 5 分钟再回收。
const IDLE_MS = 5 * 60 * 1000;
const liveSessions = new Map();
const FF_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const QUALITY = {
  high: { h: 0, kbps: 0 },
  hd: { h: 720, kbps: 1800, maxrate: 2200, bufsize: 4400 },
  sd: { h: 540, kbps: 1000, maxrate: 1300, bufsize: 2600 },
  low: { h: 360, kbps: 550, maxrate: 750, bufsize: 1500 },
};
// 每个源实际失败的编码器，避免每次都白试一遍（进程重启后失效，可接受）
const badEnc = new Map();

/**
 * 容器里是否真的挂载了核显渲染设备。
 * 没有 /dev/dri 时 VAAPI / QSV 硬编一律不可用（ffmpeg 会秒退），
 * 与其每次都白等 12 秒，不如直接跳过这两种编码器。
 * 这台 NAS 就是这种情况 —— 所以稳定可用的只有「视频 copy + 音频转码」这一档。
 */
const HAS_HW_ACCEL = (() => {
  try {
    return fs.existsSync('/dev/dri/renderD128') || fs.existsSync('/dev/dri/card0');
  } catch {
    return false;
  }
})();

function normalizeQ(v) {
  const q = String(v || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(QUALITY, q) ? q : 'high';
}

function transKey(url) {
  return crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
}

function stopSession(key) {
  const s = liveSessions.get(key);
  if (!s) return;
  liveSessions.delete(key);
  try {
    s.proc.kill('SIGKILL');
  } catch {}
  // 延迟删目录：ffmpeg 退出前可能还在写最后一个分片，立刻 rm 会失败。
  // 重试几次，确保不会留下几十 MB 的孤儿目录。
  let tries = 0;
  const rm = () => {
    try {
      if (fs.existsSync(s.dir)) {
        fs.rmSync(s.dir, { recursive: true, force: true });
        return;
      }
    } catch {}
    if (tries++ < 5) setTimeout(rm, 1000);
  };
  setTimeout(rm, 1000);
}

// 输入侧参数：VAAPI 时让解码也走核显（全硬件链路，720p 从 0.92x 提到 1.9x）
function inputArgs(q, enc) {
  const P = QUALITY[q];
  if (P && P.h && enc === 'vaapi') {
    // 注意：-vaapi_device 是输入侧选项，必须放在 -i 之前，否则会被忽略、解码退回软解
    return ['-vaapi_device', '/dev/dri/renderD128', '-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi'];
  }
  return [];
}

// 按档位 + 编码器组装视频参数
function videoArgs(q, enc) {
  const P = QUALITY[q];
  if (!P || !P.h) return ['-c:v', 'copy'];
  // copy 档：视频完全直通（源本身就是 H.264），不依赖任何硬件编码器。
  // 这是本机唯一稳定可用的档位 —— 容器里没有 /dev/dri，VAAPI/QSV 全都不可用。
  if (enc === 'copy') return ['-c:v', 'copy'];
  const bv = `${P.kbps}k`;
  const maxr = `${P.maxrate}k`;
  const buf = `${P.bufsize}k`;
  if (enc === 'qsv') {
    return [
      '-vf', `scale=-2:${P.h}`,
      '-c:v', 'h264_qsv',
      '-preset', 'veryfast',
      '-b:v', bv, '-maxrate', maxr, '-bufsize', buf,
      '-g', '48',
    ];
  }
  if (enc === 'vaapi') {
    // 全硬件链路时帧已经在显存里，直接 deinterlace + scale；
    // IPTV 多为 1080i 隔行，不反交错缩到 720p 会有梳齿
    return [
      '-vf', `deinterlace_vaapi,scale_vaapi=w=-2:h=${P.h}`,
      '-c:v', 'h264_vaapi',
      '-b:v', bv, '-maxrate', maxr, '-bufsize', buf,
      '-g', '48',
    ];
  }
  return [
    '-vf', `scale=-2:${P.h}`,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-profile:v', 'main',
    '-b:v', bv, '-maxrate', maxr, '-bufsize', buf,
    '-g', '48',
    '-threads', '3',
  ];
}

function startSession(key, url, q, enc, audioCodec) {
  const dir = path.join(TRANS_ROOT, key);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
  fs.mkdirSync(dir, { recursive: true });

  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-user_agent', FF_UA,
    '-rw_timeout', '15000000',
    ...inputArgs(q, enc),
    '-probesize', '1000000',
    '-analyzeduration', '1500000',
    '-i', url,
    '-map', '0:v:0?', '-map', '0:a:0?',
    ...videoArgs(q, enc),
    // 源已是 AAC 就直接 copy（无损且零 CPU）；MP2 等浏览器/App 解不了的格式转 AAC。
    // 96k 对源自 256kbps MP2 的台会明显发糊/发破，提到 128k 更稳。
    ...audioArgs(audioCodec, '128k'),
    '-f', 'hls',
    // 分片越长接缝越少（接缝本身有 21ms 断口，见 /live/ts 的说明）
    '-hls_time', '3',
    '-hls_list_size', '6',
    // 不能加 delete_segments：它会删掉客户端还没拉到的旧分片，导致 404 断流。
    // 改为定时清理过期文件（见 pruneSessionFiles），播放中的分片始终保留。
    // 也不加 independent_segments：它会把 EXT-X-VERSION 抬到 6，
    // 部分 Android 机型的原生 MediaPlayer 对 v6 播放列表兼容不好。
    '-hls_flags', 'omit_endlist',
    '-hls_segment_filename', path.join(dir, 'seg%d.ts'),
    path.join(dir, 'index.m3u8'),
  ];
  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const s = { proc, dir, url, q, enc, audioCodec, lastAccess: Date.now(), dead: false, err: '' };
  proc.stderr.on('data', (d) => {
    s.err = (s.err + d.toString()).slice(-1500);
  });
  proc.on('error', (e) => {
    s.dead = true;
    s.err += ' spawn:' + e.message;
  });
  proc.on('exit', () => {
    s.dead = true;
  });
  liveSessions.set(key, s);

  if (liveSessions.size > MAX_SESSIONS) {
    let oldest = null;
    for (const [k, v] of liveSessions) {
      if (k === key) continue;
      if (!oldest || v.lastAccess < oldest.lastAccess) oldest = { key: k, lastAccess: v.lastAccess };
    }
    if (oldest) stopSession(oldest.key);
  }
  return s;
}

/**
 * 清理会话目录里过期的分片文件。
 *
 * 保留最近 SEG_KEEP_MS（默认 45 秒 ≈ 15 片）的分片：
 *   - 客户端缓冲深度远小于这个窗口，不会删到正在播的片；
 *   - 又不会让 /tmp 无限堆积（1080p 一片约 3MB，15 片 ≈ 45MB/会话）。
 * 播放列表本身只列最近 6 片，所以磁盘上多留的那几片纯属浪费。
 */
const SEG_KEEP_MS = 45 * 1000;

function pruneSessionFiles(s) {
  try {
    const files = fs.readdirSync(s.dir);
    const cutoff = Date.now() - SEG_KEEP_MS;
    for (const f of files) {
      if (!/^seg\d+\.ts$/.test(f)) continue;
      const fp = path.join(s.dir, f);
      try {
        if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp);
      } catch {}
    }
  } catch {}
}

// 等出第一个分片；进程一旦退出立刻返回，便于快速换下一个编码器
async function waitOrDie(s, timeoutMs) {
  const f = path.join(s.dir, 'index.m3u8');
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (s.dead) return null;
    try {
      const txt = fs.readFileSync(f, 'utf8');
      if (txt.includes('#EXTINF')) return txt;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

async function waitPlaylist(dir, timeoutMs = 25000) {
  const f = path.join(dir, 'index.m3u8');
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const txt = fs.readFileSync(f, 'utf8');
      if (txt.includes('#EXTINF')) return txt;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

// 闲置转码进程自动回收，避免一直占着 CPU / 内存
setInterval(() => {
  const now = Date.now();
  for (const [k, s] of liveSessions) if (now - s.lastAccess > IDLE_MS) stopSession(k);
}, 30000).unref();

// 兜底清理分片：只靠「访问播放列表时顺带清理」不够 ——
// 客户端可能长时间只拉分片不重拉播放列表，那磁盘就会一直涨。
// 每 20 秒扫一遍所有会话，把过期分片删掉（配合 SEG_KEEP_MS=45s，
// 磁盘上稳定只留 45~65 秒的片，约 20 个 ≈ 60MB/会话）。
setInterval(() => {
  for (const [, s] of liveSessions) pruneSessionFiles(s);
}, 20000).unref();

export default async function liveRoutes(app) {
  app.get('/live/channels', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const refresh = request.query.refresh === '1' || request.query.refresh === 'true';

    const raw = getSetting('iptv');
    let cfg = { enabled: false, sources: [] };
    if (raw) {
      try {
        cfg = JSON.parse(raw);
      } catch {
        cfg = { enabled: false, sources: [] };
      }
    }
    const fp = cfgFingerprint(cfg);
    if (!refresh && cache.data && cache.fp === fp && Date.now() - cache.at < TTL) return ok(cache.data);

    if (!cfg.enabled || !Array.isArray(cfg.sources) || !cfg.sources.length) {
      // 未启用/无源时不缓存，保证后台一关立即生效
      cache = { at: 0, data: null, fp: '' };
      // 与启用分支保持同一字段集：sources/unplayable/errors 不能再整块缺失
      return ok({
        enabled: false,
        groups: [],
        sources: [],
        count: 0,
        unplayable: 0,
        errors: [],
        updatedAt: localIso(),
      });
    }

    const groupsMap = new Map();
    let total = 0;
    let unplayable = 0;
    const errors = [];
    // 运营商 M3U 经常没有 group-title，这时全部会落到“未分组”，一屏几百个频道没法找；
    // 按名字兜底归类（CCTV / 卫视 / 地方台 / 其他）
    const guessGroup = (name) => {
      const n = String(name || '');
      if (/cctv|央视|中央/i.test(n)) return '央视';
      if (/卫视/.test(n)) return '卫视';
      if (/cgtn|cgtn[\s-]?documentary|cgtn[\s-]?russian/i.test(n)) return '国际台';
      if (/(?:北京|上海|天津|重庆|山东|齐鲁|江苏|浙江|安徽|福建|江西|河南|河北|湖南|湖北|广东|广西|海南|四川|贵州|云南|陕西|甘肃|青海|宁夏|新疆|西藏|内蒙|辽宁|吉林|黑龙江|山西|深圳|广州|杭州|南京|成都|武汉|西安|青岛|济南)/.test(n)) return '地方台';
      return '其他';
    };
    for (let si = 0; si < cfg.sources.length; si++) {
      const src = cfg.sources[si];
      if (!src || src.disabled) continue;
      let chs = [];
      try {
        chs = await loadSource(src);
      } catch (e) {
        errors.push({ name: src.name, message: e.message });
        continue;
      }
      const prefix = (src.id || 'src') + '-' + si;
      const srcId = prefix;
      const srcName = src.name || `源 ${si + 1}`;
      // 整个源都没有分组信息时才自动归类，避免覆盖源里本来就有的分组
      const noGroupInfo = chs.length > 0 && chs.every((c) => !c.group);
      chs.forEach((c, i) => {
        const proto = String(c.url || '').split(':')[0].toLowerCase();
        // 浏览器只能播 http(s) 流；rtp/udp 组播、rtsp 必须服务端转码，这里明确标记
        const playable = proto === 'http' || proto === 'https';
        const ch = {
          id: `${prefix}-${i}`,
          name: c.name || c.url,
          logo: c.logo || '',
          group: c.group || (noGroupInfo ? guessGroup(c.name) : '未分组'),
          url: c.url,
          proto,
          playable,
          sourceId: srcId,
          source: srcName,
        };
        // 分组按「源 + 组名」独立，避免多个源的“央视”“卫视”被合并成一堆分不清来源
        const gkey = srcId + '\u0000' + ch.group;
        if (!groupsMap.has(gkey)) {
          groupsMap.set(gkey, { name: ch.group, sourceId: srcId, source: srcName, channels: [] });
        }
        groupsMap.get(gkey).channels.push(ch);
        total++;
        if (!playable) unplayable++;
      });
    }

    const groups = [...groupsMap.values()];
    // 每个源的汇总，供前台做「来源」这一层筛选
    const srcMap = new Map();
    for (const g of groups) {
      if (!srcMap.has(g.sourceId)) {
        srcMap.set(g.sourceId, { id: g.sourceId, name: g.source, count: 0, groups: 0 });
      }
      const e = srcMap.get(g.sourceId);
      e.count += g.channels.length;
      e.groups += 1;
    }
    const sources = [...srcMap.values()];
    const data = {
      enabled: true,
      groups,
      sources,
      count: total,
      unplayable,
      errors, // 恒为数组（原来是 undefined，客户端 .length 会崩）
      updatedAt: localIso(),
    };
    cache = { at: Date.now(), data, fp };
    return ok(data);
  });

  /* ---------- EPG（XMLTV）---------- */

  function parseXmltvTime(s) {
    if (!s) return null;
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(s);
    if (!m) return null;
    const [, Y, Mo, D, H, Min, Sec] = m;
    let ms = Date.UTC(+Y, +Mo - 1, +D, +H, +Min, +Sec);
    const tz = String(s).slice(14).trim();
    const tzm = /^([+-])(\d{2})(\d{2})/.exec(tz);
    if (tzm) {
      const off = (+tzm[2]) * 60 + (+tzm[3]);
      ms -= (tzm[1] === '+' ? 1 : -1) * off * 60000;
    }
    return new Date(ms);
  }

  function normalizeName(n) {
    return String(n || '')
      .toLowerCase()
      .replace(/\s+/g, '');
  }

  function parseXMLTV(text) {
    const byName = new Map(); // 归一化频道名 -> [{start, stop, title}]
    const channelRe = /<channel\b([^>]*)>([\s\S]*?)<\/channel>/g;
    const chanIds = [];
    let cm;
    while ((cm = channelRe.exec(text))) {
      const id = (cm[1].match(/id="([^"]+)"/) || [])[1] || '';
      const names = [];
      const dnRe = /<display-name[^>]*>([\s\S]*?)<\/display-name>/g;
      let dm;
      while ((dm = dnRe.exec(cm[2]))) names.push(dm[1].trim());
      if (!names.length && id) names.push(id);
      chanIds.push({ id, names });
    }
    const progRe = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
    let pm;
    while ((pm = progRe.exec(text))) {
      const attrs = pm[1];
      const channelId = (attrs.match(/channel="([^"]+)"/) || [])[1] || '';
      const start = parseXmltvTime((attrs.match(/start="([^"]+)"/) || [])[1]);
      const stop = parseXmltvTime((attrs.match(/stop="([^"]+)"/) || [])[1]);
      const titleM = /<title[^>]*>([\s\S]*?)<\/title>/.exec(pm[2]);
      const title = titleM ? titleM[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : '';
      if (!start || !channelId) continue;
      const ch = chanIds.find((c) => c.id === channelId);
      const names = ch ? ch.names : [channelId];
      const entry = {
        start: start.getTime(),
        stop: stop ? stop.getTime() : start.getTime() + 3600000,
        title,
      };
      names.forEach((nm) => {
        const key = normalizeName(nm);
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(entry);
      });
    }
    return byName;
  }

  function decompress(pathname, buf) {
    if (/\.gz$/i.test(pathname) || (buf[0] === 0x1f && buf[1] === 0x8b)) {
      try {
        return zlib.gunzipSync(buf).toString('utf8');
      } catch {
        /* fallthrough */
      }
    }
    if (buf[0] === 0x78) {
      try {
        return zlib.inflateSync(buf).toString('utf8');
      } catch {
        /* fallthrough */
      }
    }
    return buf.toString('utf8');
  }

  function fetchBuffer(u, depth = 0) {
    return new Promise((resolve, reject) => {
      fetchUpstreamLive(u)
        .then((res) => {
          // epg.51zmt.top 这类源会把 http 302 到 https / 新路径；不跟随的话
          // 只会拿到 138 字节的跳转 HTML，节目单永远停在旧缓存、时间对不上。
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && depth < 3) {
            res.resume();
            let next = null;
            try {
              next = safeUrlLive(new URL(res.headers.location, u).toString());
            } catch {
              next = null;
            }
            if (!next) return reject(new Error('EPG 重定向地址非法'));
            return resolve(fetchBuffer(next, depth + 1));
          }
          if (res.statusCode >= 400) {
            res.resume();
            return reject(new Error('上游返回 ' + res.statusCode));
          }
          const chunks = [];
          res.on('data', (d) => chunks.push(d));
          res.on('end', () => resolve(Buffer.concat(chunks)));
        })
        .catch(reject);
    });
  }

  async function loadEpg() {
    const raw = getSetting('iptv');
    let cfg = { epgs: [] };
    if (raw) {
      try {
        cfg = JSON.parse(raw);
      } catch {
        cfg = { epgs: [] };
      }
    }
    const epgs = (cfg.epgs || []).filter((e) => e && !e.disabled);
    if (!epgs.length) return new Map();
    const merged = new Map();
    for (const e of epgs) {
      if (!e.url) continue;
      const u = safeUrlLive(e.url);
      if (!u) continue;
      let text;
      try {
        text = decompress(u.pathname, await fetchBuffer(u));
      } catch (err) {
        continue;
      }
      const map = parseXMLTV(text);
      map.forEach((entries, key) => {
        if (!merged.has(key)) merged.set(key, []);
        merged.get(key).push(...entries);
      });
    }
    merged.forEach((entries) => entries.sort((a, b) => a.start - b.start));
    return merged;
  }

  app.get('/live/epg', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const name = String(request.query.name || '').trim();
    const refresh = request.query.refresh === '1' || request.query.refresh === 'true';
    let epgFp = '';
    try {
      epgFp = cfgFingerprint(JSON.parse(getSetting('iptv') || '{}'));
    } catch {
      epgFp = '';
    }
    if (!refresh && epgCache.data && epgCache.fp === epgFp && Date.now() - epgCache.at < EPG_TTL) {
      // 命中缓存（配置未变且未过期）
    } else {
      epgCache = { at: Date.now(), data: await loadEpg(), fp: epgFp };
    }
    const data = epgCache.data || new Map();
    if (!name) return ok({ channel: null, now: null, next: null, hasEpg: data.size > 0 });
    const key = normalizeName(name);
    let entries = data.get(key);
    if (!entries) {
      for (const [k, v] of data) {
        if (k.startsWith(key) || key.startsWith(k)) {
          entries = v;
          break;
        }
      }
    }
    if (!entries) return ok({ channel: name, now: null, next: null, hasEpg: data.size > 0 });
    const now = Date.now();
    let cur = null;
    let nxt = null;
    for (const p of entries) {
      if (p.start <= now && now < p.stop) cur = p;
      else if (p.start > now) {
        nxt = p;
        break;
      }
    }
    const fmt = (p) =>
      p
        ? {
            title: p.title,
            start: localIso(new Date(p.start)),
            stop: localIso(new Date(p.stop)),
          }
        : null;
    return ok({ channel: name, hasEpg: true, now: fmt(cur), next: fmt(nxt) });
  });

  app.get('/live/play', async (request, reply) => {
    const raw = request.query.url;
    if (!raw) return reply.code(400).send({ ok: false, error: '缺少 url 参数' });
    const u = safeUrlLive(raw);
    if (!u)
      return reply.code(400).send({ ok: false, error: '非法的播放地址（禁止访问本机 / 链路本地）' });
    if (/^(udp|rtp|rtsp|rtmp):/i.test(u.protocol))
      return reply.code(400).send({ ok: false, error: '组播 / RTSP 地址浏览器无法直接播放' });

    const extra = { Referer: u.origin, Origin: u.origin };
    const range = request.headers['range'];
    if (range) extra.Range = range;

    let res;
    try {
      res = await fetchUpstreamLive(u, extra);
    } catch (e) {
      return reply.code(502).send({ ok: false, error: '上游拉取失败：' + e.message });
    }
    if (res.statusCode >= 400) {
      res.resume();
      return reply.code(502).send({ ok: false, error: `上游返回 ${res.statusCode}` });
    }

    const ct = String(res.headers['content-type'] || '');
    // 重定向后最终地址可能才带 .m3u8，判定时两处都要看
    const finalUrl = res.finalUrl || u.href;
    const isM3u8 =
      ct.includes('mpegurl') ||
      ct.includes('x-m3u8') ||
      /\.m3u8(\?|$)/i.test(u.pathname) ||
      /\.m3u8(\?|$)/i.test(finalUrl) ||
      /\.m3u8/i.test(raw);

    if (isM3u8) {
      let body = '';
      res.on('data', (d) => (body += d));
      await new Promise((r) => res.on('end', r));

      // 主播放列表（master）里列的是变体地址，前端拿到后还要再请求一次。
      // 这里直接就地改写，相对路径以**最终地址**为基准（重定向后目录变了）。
      const rewritten = rewriteM3u8Live(body, finalUrl);
      // 必须写成 `return reply.send(...)`：
      // async handler 里如果只调用 reply.send() 然后裸 return，函数会返回 undefined，
      // Fastify 的 wrapThenable 会把 undefined 当成「handler 还没发响应」再发一次，
      // 于是二次 writeHead 撞上已发出的响应头 → ERR_HTTP_HEADERS_SENT
      // （/api/play 的同名分支用的就是这个写法，实测零错误）。
      return reply
        .header('content-type', 'application/vnd.apple.mpegurl')
        .header('cache-control', 'no-store')
        .send(rewritten);
    }

    reply.code(res.statusCode);
    reply.header('content-type', ct || 'application/octet-stream');
    if (res.headers['content-length']) reply.header('content-length', res.headers['content-length']);
    if (res.headers['content-range']) reply.header('content-range', res.headers['content-range']);
    if (res.headers['accept-ranges']) reply.header('accept-ranges', res.headers['accept-ranges']);
    reply.header('cache-control', 'no-store');
    return reply.send(res);
  });

  /**
   * 直播统一入口：服务端决定走「直连代理」还是「服务端转码」。
   *
   * 为什么需要这个决策点：
   *   - 源音频是 MP2 时，浏览器 hls.js 与 Android MediaPlayer 都解不了，
   *     直连必然出破音 / 放不出来，必须服务端转成 AAC；
   *   - 源音频已经是 AAC 时，直连即可，转码纯属浪费 CPU。
   * 所以这里先探测一次音频编码（带 30 分钟缓存），再把合适的地址返回给前端。
   *
   * 返回：{ ok:true, data:{ mode:'direct'|'trans'|'ts', url, codec, note } }
   *   direct —— 直连代理（源本身就能播）
   *   trans  —— HLS 转码（分片，兼容所有前端）
   *   ts     —— 连续 TS 流（mpegts.js 用，无分片接缝爆音）
   */
  app.get('/live/stream', async (request, reply) => {
    const raw = String(request.query.url || '');
    if (!raw) return reply.code(400).send({ ok: false, error: '缺少 url 参数' });
    const u = safeUrlLive(raw);
    if (!u) return reply.code(400).send({ ok: false, error: '非法的播放地址' });
    if (!/^https?:$/i.test(u.protocol))
      return reply.code(400).send({ ok: false, error: '仅支持 http(s) 地址' });

    const prefer = String(request.query.prefer || 'ts');
    const codec = await probeAudioCodec(raw);
    const base = '/api/live';
    const q = normalizeQ(request.query.q);

    // 探测不出来（源临时不可达）时，保守选择转码：转码失败会给出明确错误，
    // 而直连失败只会给前端一个空 m3u8，很难排查。
    const needTrans = !codec || codec !== 'aac';
    const note = codec
      ? `源音频 ${codec.toUpperCase()}${needTrans ? '，已启用服务端转码为 AAC' : '，可直接播放'}`
      : '未能探测源编码，已按转码处理';

    if (!needTrans) {
      return reply.send({
        ok: true,
        data: {
          mode: 'direct',
          codec,
          note,
          url: `${base}/play?url=${encodeURIComponent(raw)}`,
        },
      });
    }

    if (prefer === 'ts') {
      return reply.send({
        ok: true,
        data: {
          mode: 'ts',
          codec,
          note,
          url: `${base}/ts?url=${encodeURIComponent(raw)}&q=${q}`,
        },
      });
    }
    return reply.send({
      ok: true,
      data: {
        mode: 'trans',
        codec,
        note,
        url: `${base}/trans?url=${encodeURIComponent(raw)}&q=${q}`,
      },
    });
  });

  /**
   * 给原生客户端（App）用的直播入口：返回**最终的 m3u8 地址**，而不是 302。
   *
   * 为什么不能直接给 302：
   *   Android 的 VideoView/MediaPlayer 走的是内部 HTTP 栈，默认**不跟随重定向**，
   *   拿到 302 会直接报「播放失败」。浏览器能跟，App 不能，所以这里把跳转做在服务端。
   * 同时这里强制 prefer=trans —— 原生 MediaPlayer 解不了 MP2，必须服务端转 AAC。
   */
  app.get('/live/hls', async (request, reply) => {
    const raw = String(request.query.url || '');
    if (!raw) return reply.code(400).send({ ok: false, error: '缺少 url 参数' });
    const u = safeUrlLive(raw);
    if (!u) return reply.code(400).send({ ok: false, error: '非法的播放地址' });
    if (!/^https?:$/i.test(u.protocol))
      return reply.code(400).send({ ok: false, error: '仅支持 http(s) 地址' });

    const q = normalizeQ(request.query.q);
    const key = transKey(raw + '|' + q);
    let s = liveSessions.get(key);
    if (s && s.dead) {
      stopSession(key);
      s = null;
    }
    if (!s) {
      const codec = await probeAudioCodec(raw);
      const encs = q === 'high' ? ['copy'] : HAS_HW_ACCEL ? ['vaapi', 'qsv', 'cpu'] : ['cpu'];
      const bad = badEnc.get(raw) || new Set();
      let lastMsg = '';
      for (const enc of encs) {
        if (bad.has(enc)) continue;
        const cand = startSession(key, raw, q, enc, codec);
        const ready = await waitOrDie(cand, enc === 'cpu' ? 25000 : 15000);
        if (ready) {
          s = cand;
          break;
        }
        lastMsg = (cand.err || '').split('\n').filter(Boolean).slice(-2).join(' ');
        bad.add(enc);
        badEnc.set(raw, bad);
        stopSession(key);
      }
      if (!s) {
        return reply
          .code(502)
          .send({ ok: false, error: '直播转码启动失败' + (lastMsg ? '：' + lastMsg : '，源无响应或格式不支持') });
      }
    }
    s.lastAccess = Date.now();
    // 返回**相对路径**：客户端（App）用自己配置的服务地址拼绝对地址，
    // 这样不论服务端前面挂了几层反代、或用户是从内网还是外网访问，都不会拿错主机名。
    return reply.send({
      ok: true,
      data: {
        mode: 'hls',
        path: `/api/live/trans/${key}/index.m3u8`,
        note: '服务端已转码为 AAC，可直接播放',
      },
    });
  });

  // 启动/复用转码会话，然后 302 到该会话的 m3u8（相对分片路径天然正确）
  app.get('/live/trans', async (request, reply) => {
    const raw = String(request.query.url || '');
    if (!raw) return reply.code(400).send({ ok: false, error: '缺少 url 参数' });
    const u = safeUrlLive(raw);
    if (!u) return reply.code(400).send({ ok: false, error: '非法的播放地址' });
    if (!/^https?:$/i.test(u.protocol))
      return reply.code(400).send({ ok: false, error: '转码仅支持 http(s) 地址' });

    const q = normalizeQ(request.query.q);
    const key = transKey(raw + '|' + q);
    let s = liveSessions.get(key);
    if (s && s.dead) {
      stopSession(key);
      s = null;
    }

    if (!s) {
      // 音频编码探测：MP2 必须转 AAC，源已是 AAC 则原样 copy。
      // 这一步决定了「网页端破音 / App 直播放不出来」能不能根治。
      const codec = await probeAudioCodec(raw);

      // 编码器优先级：copy 优先。
      // 本机容器没有 /dev/dri，VAAPI/QSV 硬编根本不可用，先试它们只会白白等 12 秒；
      // 而源视频本身就是 H.264，copy 直通画质不损失、CPU 占用极低。
      // high 档 = 视频直通（原画质）；其余档位要缩放，必须真编码。
      // 有核显才试 vaapi/qsv，否则直接用 CPU x264，别白等。
      const encs =
        q === 'high' ? ['copy'] : HAS_HW_ACCEL ? ['vaapi', 'qsv', 'cpu'] : ['cpu'];
      const bad = badEnc.get(raw) || new Set();
      let lastMsg = '';
      for (const enc of encs) {
        if (bad.has(enc)) continue;
        const cand = startSession(key, raw, q, enc, codec);
        // 硬编初始化失败时 ffmpeg 会秒退，waitOrDie 立刻返回，自动换下一个
        const ready = await waitOrDie(cand, enc === 'cpu' ? 25000 : 15000);
        if (ready) {
          s = cand;
          break;
        }
        lastMsg = (cand.err || '').split('\n').filter(Boolean).slice(-2).join(' ');
        bad.add(enc);
        badEnc.set(raw, bad);
        stopSession(key);
      }
      if (!s) {
        return reply
          .code(502)
          .send({ ok: false, error: '转码启动失败' + (lastMsg ? '：' + lastMsg : '，源无响应或格式不支持') });
      }
    }

    s.lastAccess = Date.now();
    return reply.redirect('/api/live/trans/' + key + '/index.m3u8', 302);
  });

  app.get('/live/trans/:key/:file', async (request, reply) => {
    const key = String(request.params.key || '');
    const file = String(request.params.file || '');
    const s = liveSessions.get(key);
    if (!s) return reply.code(404).send({ ok: false, error: '转码会话已结束，请重新点频道' });
    if (!/^[A-Za-z0-9_.-]+$/.test(file))
      return reply.code(400).send({ ok: false, error: '非法文件名' });
    const fp = path.join(s.dir, file);
    if (!fp.startsWith(s.dir)) return reply.code(400).send({ ok: false, error: '非法路径' });
    if (!fs.existsSync(fp)) return reply.code(404).send({ ok: false, error: '分片不存在' });
    s.lastAccess = Date.now();
    if (file.endsWith('.m3u8')) {
      reply.header('content-type', 'application/vnd.apple.mpegurl');
      reply.header('cache-control', 'no-store');
      // 播放列表只保留最近若干片（客户端已经拿到旧片，不需要再发），
      // 但**磁盘上的分片文件一个都不删**，避免客户端还在缓冲时被删导致 404 断流。
      let txt = '';
      try {
        txt = fs.readFileSync(fp, 'utf8');
      } catch {
        txt = '';
      }
      pruneSessionFiles(s);
      return reply.send(txt);
    }
    reply.header('content-type', 'video/mp2t');
    reply.header('cache-control', 'no-store');
    return reply.send(fs.createReadStream(fp));
  });

  /* ---------- 连续 TS 流（不分片，彻底避开分片接缝爆音）----------
   * HLS 每 2 秒切一个分片，每片都从新的 AAC 编码起点开始：
   * 上一片尾部被截断、下一片前 21ms 淡入，听感就是「每 2 秒响一下」。
   * MP2 音频的台（山东移动 CCTV-1 这类）必须转码，所以必然踩到；
   * AAC 音频的台浏览器能直连播放、不走转码，所以听起来正常。
   * 这里输出一路不间断的 MPEG-TS，前端用 mpegts.js 喂给 MSE，没有接缝，延迟也更低。
   */
  const MAX_TS_SESSIONS = 6;
  let tsSessions = 0;

  app.get('/live/ts', async (request, reply) => {
    const raw = String(request.query.url || '');
    if (!raw) return reply.code(400).send({ ok: false, error: '缺少 url 参数' });
    const u = safeUrlLive(raw);
    if (!u) return reply.code(400).send({ ok: false, error: '非法的播放地址' });
    if (!/^https?:$/i.test(u.protocol))
      return reply.code(400).send({ ok: false, error: '转码仅支持 http(s) 地址' });
    if (tsSessions >= MAX_TS_SESSIONS)
      return reply.code(503).send({ ok: false, error: '同时观看的频道过多，请稍后再试' });

    const q = normalizeQ(request.query.q);
    // 音频编码探测：MP2 必须转 AAC（浏览器 MSE 与 Android MediaPlayer 都解不了 MP2），
    // 源已是 AAC 则原样 copy。这一步是「网页端破音」和「App 直播放不出来」的根治点。
    const codec = await probeAudioCodec(raw);
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-user_agent', FF_UA,
      '-rw_timeout', '15000000',
      '-fflags', 'nobuffer',
      '-probesize', '600000',
      '-analyzeduration', '800000',
      '-i', raw,
      '-map', '0:v:0?', '-map', '0:a:0?',
      // 视频直通：源就是 H.264，copy 不损失画质也不吃 CPU，
      // 更重要的是不依赖硬编设备（本机容器没有 /dev/dri）。
      ...videoArgs(q, 'copy'),
      ...audioArgs(codec, q === 'high' ? '160k' : '128k'),
      '-f', 'mpegts',
      '-mpegts_flags', '+resend_headers',
      '-muxdelay', '0.1',
      '-muxpreload', '0',
      'pipe:1',
    ];

    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    tsSessions += 1;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      tsSessions = Math.max(0, tsSessions - 1);
      try {
        proc.kill('SIGKILL');
      } catch {}
    };
    let errBuf = '';
    proc.stderr.on('data', (d) => {
      errBuf = (errBuf + d.toString()).slice(-800);
      if (errBuf.length > 800) errBuf = errBuf.slice(-800);
    });
    proc.on('error', cleanup);
    proc.on('exit', cleanup);

    reply.hijack();
    const res = reply.raw;
    if (res.destroyed) {
      cleanup();
      return;
    }
    res.writeHead(200, {
      'content-type': 'video/mp2t',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    // 客户端关页面 / 切台 → 立刻杀掉 ffmpeg，别让进程挂在后台
    res.on('close', cleanup);
    proc.stdout.pipe(res);
    proc.stdout.on('error', cleanup);
  });


  // 频道图标：/api/live/icon?n=频道名
  // 优先用人工放置的真台标（/app/data/logos/频道名.png|jpg|svg|webp，可热更新、不用重建），
  // 找不到再按频道名生成 SVG，保证每个频道都有图标。
  const LOGO_DIRS = ['/app/data/logos', '/app/web/logos'];
  const LOGO_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.svg'];
  function findCustomLogo(name) {
    const safe = name.replace(/[\\/:*?"<>|]/g, '_').trim();
    if (!safe || safe.includes('..')) return null;
    for (const dir of LOGO_DIRS) {
      for (const ext of LOGO_EXT) {
        const fp = path.join(dir, safe + ext);
        try {
          if (fs.existsSync(fp) && fs.statSync(fp).isFile()) return fp;
        } catch {}
      }
    }
    return null;
  }

  app.get('/live/icon', async (request, reply) => {
    const name = String(request.query.n || '').trim().slice(0, 60);
    if (!name) return reply.code(400).send({ ok: false, error: '缺少 n 参数' });

    const custom = findCustomLogo(name);
    if (custom) {
      const ext = path.extname(custom).toLowerCase();
      const type =
        ext === '.svg'
          ? 'image/svg+xml'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.png'
              ? 'image/png'
              : 'image/jpeg';
      reply.header('content-type', type);
      reply.header('cache-control', 'public, max-age=3600');
      return reply.send(fs.createReadStream(custom));
    }

    let svg = iconCache.get(name);
    if (!svg) {
      svg = buildChannelIcon(name);
      if (iconCache.size > 800) iconCache.clear();
      iconCache.set(name, svg);
    }
    reply.header('content-type', 'image/svg+xml; charset=utf-8');
    reply.header('cache-control', 'public, max-age=604800, immutable');
    return reply.send(svg);
  });
}
