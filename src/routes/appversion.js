import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { ok, notFound } from '../lib/http.js';

/**
 * App 版本检查（手机端 / 电视端「检测更新」用）
 *
 *   GET /api/app/version?platform=android   手机端版本信息
 *   GET /api/app/version?platform=tv        电视端版本信息
 *   GET /api/app/apk?platform=android       下载手机端 APK
 *   GET /api/app/apk?platform=tv            下载电视端 APK
 *
 * 版本信息来自 data/app-version.json（手机端）
 * 与 data/app-version-tv.json（电视端）；
 * APK 落在 data/apk/ 下 —— data 目录本来就是 rw 挂载的，不用改 compose。
 *
 * ⚠️ 为什么要按平台分开：
 * 手机端包名 com.sanyi.movie，电视端包名 com.sanyi.tv，是两个独立 App，
 * 各有各的 versionCode。共用一份版本信息的话，发布电视包会把手机包的
 * 版本信息顶掉，手机端就会提示「有新版」然后下到电视包 —— 装不上还白折腾。
 * 所以两个平台各存一份版本信息、各自的 APK 文件名，互不干扰。
 *
 * 下载地址用请求的 Host 拼，这样同一套接口在局域网 IP、
 * DDNS 域名、外网 IPv6 下都能直接用，客户端不用关心自己连的是哪个地址。
 */

const APK_DIR = path.join(config.dataDir, 'apk');

/** 平台 → 版本信息文件名 / APK 文件名 */
const PLATFORMS = {
  android: { versionFile: 'app-version.json', apkFile: 'SanyiMovie.apk' },
  tv: { versionFile: 'app-version-tv.json', apkFile: 'SanyiMovie-TV.apk' },
  /** 纯网络版：影片数据不走本服务，只借这里做「检测更新」的版本托管 */
  online: { versionFile: 'app-version-online.json', apkFile: 'SanyiMovie-Online.apk' },
};

/** 从查询串里取平台，默认手机端 */
function platformOf(req) {
  const q = (req.query && req.query.platform) || '';
  const p = String(q).toLowerCase();
  return Object.prototype.hasOwnProperty.call(PLATFORMS, p) ? p : 'android';
}

function readVersion(platform) {
  const p = PLATFORMS[platform];
  try {
    const raw = fs.readFileSync(path.join(config.dataDir, p.versionFile), 'utf8');
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * APK 真实落盘路径。
 *
 * 优先用版本信息里的 file；没有就按平台约定的文件名找；
 * 都没有才退回「目录里最新的一个同平台 APK」。
 */
function resolveApk(file, platform) {
  const name = String(file || '').replace(/[\\/]/g, '');
  if (name) {
    const p = path.join(APK_DIR, name);
    if (fs.existsSync(p)) return p;
  }
  const fallbackName = PLATFORMS[platform]?.apkFile;
  if (fallbackName) {
    const p = path.join(APK_DIR, fallbackName);
    if (fs.existsSync(p)) return p;
  }
  try {
    const list = fs
      .readdirSync(APK_DIR)
      .filter((f) => f.toLowerCase().endsWith('.apk'))
      .map((f) => {
        const p = path.join(APK_DIR, f);
        let t = 0;
        try {
          t = fs.statSync(p).mtimeMs;
        } catch {
          /* ignore */
        }
        return { p, t };
      })
      .sort((a, b) => b.t - a.t);
    if (list.length) return list[0].p;
  } catch {
    /* ignore */
  }
  return null;
}

export default async function appVersionRoutes(app) {
  app.get('/api/app/version', async (req) => {
    const platform = platformOf(req);
    const v = readVersion(platform);
    if (!v) {
      // 不可用分支也必须返回完整字段集：App 端若强取 version/versionCode/url 会空指针
      return ok({
        available: false,
        platform,
        version: '',
        versionCode: 0,
        size: 0,
        md5: '',
        buildAt: '',
        notes: '',
        url: '',
        message: '服务端还没有发布过版本信息',
      });
    }
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const host = req.headers['x-forwarded-host'] || req.headers.host || '';
    const base = host ? `${proto}://${host}` : '';
    const q = `?platform=${platform}`;
    return ok({
      available: true,
      platform,
      version: v.version || '',
      versionCode: Number(v.versionCode || 0),
      size: Number(v.size || 0),
      md5: v.md5 || '',
      buildAt: v.buildAt || '',
      notes: v.notes || '',
      url: base ? `${base}/api/app/apk${q}` : `/api/app/apk${q}`,
    });
  });

  app.get('/api/app/apk', async (req, reply) => {
    const platform = platformOf(req);
    const v = readVersion(platform) || {};
    const p = resolveApk(v.file, platform);
    if (!p) throw notFound('还没有可下载的安装包');
    let stat;
    try {
      stat = fs.statSync(p);
    } catch {
      throw notFound('安装包已被清理，请重新发布');
    }
    reply.header('Content-Type', 'application/vnd.android.package-archive');
    reply.header('Content-Length', String(stat.size));
    reply.header('Content-Disposition', `attachment; filename="${path.basename(p)}"`);
    // 版本信息里带了 md5 就回一个 ETag，客户端可以拿它做完整性校验
    if (v.md5) reply.header('X-Apk-Md5', v.md5);
    reply.header('Cache-Control', 'no-cache');
    return reply.send(fs.createReadStream(p));
  });
}
