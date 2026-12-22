import { getDb } from '../db/index.js';
import { ok, badRequest } from '../lib/http.js';
import { proxied } from '../lib/image.js';
import { regionText } from '../lib/regions.js';

/**
 * 播放记录与收藏（免登录，按设备标识区分）
 *
 *   POST   /api/history            上报进度 { deviceId, videoId, lineIndex, episodeIndex, position, duration }
 *   GET    /api/history?device=    继续观看列表（带影片信息与进度百分比）
 *   GET    /api/history/:videoId   单部进度（播放页恢复用）
 *   DELETE /api/history/:videoId   删除一条记录
 *   GET    /api/favorites?device=  收藏列表
 *   POST   /api/favorites          切换收藏 { deviceId, videoId, action: add|remove|toggle }
 *   GET    /api/favorites/ids?device=  收藏的影片 id 集合（详情页判断状态）
 */

const DEVICE_MAX = 64;

function deviceOf(v) {
  const s = String(v || '').trim();
  if (!s || s.length > DEVICE_MAX) return null;
  return s.replace(/[^\w.-]/g, '');
}

function intOf(v, fallback = 0) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const CARD = `v.id, v.title, v.poster, v.remarks, v.year, v.area, v.category_id AS categoryId,
  c.name AS categoryName`;

/** 海报统一走服务端代理：源站图床在局域网内常连不上，直连必然是灰块 */
function cardOf(row) {
  return {
    ...row,
    poster: proxied(row.poster, row.title, row.year),
    area: regionText(row.area),
  };
}

export default async function historyRoutes(app) {
  // ── 上报播放进度 ─────────────────────────────────────
  app.post('/history', async (request) => {
    const b = request.body || {};
    const device = deviceOf(b.deviceId);
    const videoId = Number.parseInt(b.videoId, 10);
    if (!device) throw badRequest('缺少设备标识');
    if (!Number.isFinite(videoId)) throw badRequest('缺少影片 id');

    const database = getDb();
    const exists = database.prepare('SELECT 1 AS x FROM videos WHERE id = ?').get(videoId);
    if (!exists) throw badRequest('影片不存在');

    const lineIndex = intOf(b.lineIndex);
    const episodeIndex = intOf(b.episodeIndex);
    const position = Math.max(0, Number(b.position) || 0);
    const duration = Math.max(0, Number(b.duration) || 0);

    database
      .prepare(
        `INSERT INTO watch_history (device_id, video_id, line_index, episode_index, position, duration, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'))
         ON CONFLICT(device_id, video_id) DO UPDATE SET
           line_index = excluded.line_index,
           episode_index = excluded.episode_index,
           position = excluded.position,
           duration = excluded.duration,
           updated_at = datetime('now','localtime')`,
      )
      .run(device, videoId, lineIndex, episodeIndex, position, duration);

    return ok({ saved: true });
  });

  // ── 继续观看列表 ─────────────────────────────────────
  app.get('/history', async (request) => {
    const device = deviceOf(request.query.device);
    if (!device) return ok({ items: [] });
    const limit = Math.min(60, Math.max(1, intOf(request.query.limit, 20)));

    const rows = getDb()
      .prepare(
        `SELECT h.video_id AS videoId, h.line_index AS lineIndex, h.episode_index AS episodeIndex,
                h.position, h.duration, h.updated_at AS updatedAt,
                ${CARD}
         FROM watch_history h
         JOIN videos v ON v.id = h.video_id
         LEFT JOIN categories c ON c.id = v.category_id
         WHERE h.device_id = ? AND v.status = 'published'
         ORDER BY h.updated_at DESC
         LIMIT ?`,
      )
      .all(device, limit);

    return ok({
      items: rows.map((r) => ({
        ...cardOf(r),
        // 进度百分比：时长未知时按「有进度」处理，避免显示 0%
        percent: r.duration > 0 ? Math.min(100, Math.round((r.position / r.duration) * 100)) : (r.position > 0 ? 1 : 0),
        positionText: formatPos(r.position),
      })),
    });
  });

  // ── 单部进度 ─────────────────────────────────────────
  app.get('/history/:videoId', async (request) => {
    const device = deviceOf(request.query.device);
    const videoId = Number.parseInt(request.params.videoId, 10);
    if (!device || !Number.isFinite(videoId)) return ok(null);
    const row = getDb()
      .prepare(
        `SELECT line_index AS lineIndex, episode_index AS episodeIndex, position, duration, updated_at AS updatedAt
         FROM watch_history WHERE device_id = ? AND video_id = ?`,
      )
      .get(device, videoId);
    return ok(row || null);
  });

  app.delete('/history/:videoId', async (request) => {
    const device = deviceOf(request.query.device || request.body?.deviceId);
    const videoId = Number.parseInt(request.params.videoId, 10);
    if (!device || !Number.isFinite(videoId)) throw badRequest('参数不合法');
    getDb().prepare('DELETE FROM watch_history WHERE device_id = ? AND video_id = ?').run(device, videoId);
    return ok({ deleted: true });
  });

  // ── 收藏 ─────────────────────────────────────────────
  app.get('/favorites', async (request) => {
    const device = deviceOf(request.query.device);
    if (!device) return ok({ items: [] });
    const rows = getDb()
      .prepare(
        `SELECT v.id AS videoId, f.created_at AS createdAt, ${CARD}
         FROM favorites f
         JOIN videos v ON v.id = f.video_id
         LEFT JOIN categories c ON c.id = v.category_id
         WHERE f.device_id = ? AND v.status = 'published'
         ORDER BY f.created_at DESC
         LIMIT 200`,
      )
      .all(device);
    return ok({ items: rows.map(cardOf) });
  });

  app.get('/favorites/ids', async (request) => {
    const device = deviceOf(request.query.device);
    if (!device) return ok({ ids: [] });
    const ids = getDb()
      .prepare('SELECT video_id AS id FROM favorites WHERE device_id = ?')
      .all(device)
      .map((r) => r.id);
    return ok({ ids });
  });

  app.post('/favorites', async (request) => {
    const b = request.body || {};
    const device = deviceOf(b.deviceId);
    const videoId = Number.parseInt(b.videoId, 10);
    if (!device) throw badRequest('缺少设备标识');
    if (!Number.isFinite(videoId)) throw badRequest('缺少影片 id');

    const database = getDb();
    if (!database.prepare('SELECT 1 AS x FROM videos WHERE id = ?').get(videoId)) throw badRequest('影片不存在');

    const has = database
      .prepare('SELECT 1 AS x FROM favorites WHERE device_id = ? AND video_id = ?')
      .get(device, videoId);
    const action = String(b.action || 'toggle');
    const wantAdd = action === 'add' ? true : action === 'remove' ? false : !has;

    if (wantAdd && !has) {
      database.prepare('INSERT INTO favorites (device_id, video_id) VALUES (?, ?)').run(device, videoId);
    } else if (!wantAdd && has) {
      database.prepare('DELETE FROM favorites WHERE device_id = ? AND video_id = ?').run(device, videoId);
    }
    return ok({ favorited: wantAdd });
  });
}

function formatPos(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}
