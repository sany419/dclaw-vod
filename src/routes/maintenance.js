import fs from 'node:fs';
import path from 'node:path';
import { getDb, getSetting, setSetting } from '../db/index.js';
import { ok, badRequest } from '../lib/http.js';
import { requireAdmin } from '../lib/auth.js';
import { config } from '../config.js';
import { runSpeedTest, SLOW_MS, ensureLatencyColumn } from '../lib/speedtest.js';
import { localIso } from '../lib/timezone.js';

/**
 * 存储维护：采集数据会随着影片/集数增加而变大，这里提供体检与清理。
 *
 * 增长来源（按贡献排序）：
 *  1. videos.extra   —— 采集接口原始 JSON 快照，占数据库一多半
 *  2. episodes       —— 每集一行（URL 最长），随影片数线性增长
 *  3. collect_logs   —— 每次采集一条，只增不减
 *  4. SQLite 空闲页  —— 删除记录后文件不会自动缩小，需要 VACUUM
 *  5. /tmp/dclaw-live —— 直播转码分片，异常退出会残留
 */

const TRANS_ROOT = path.join('/tmp', 'dclaw-live');
const DB_FILE = () => path.join(config.dataDir, 'dclaw-vod.db');
const LOG_KEEP_DEFAULT = 3000;
const STALE_PRESETS = [7, 15, 30, 60, 90];

/** 目录递归大小（失败返回 0） */
function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      try {
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) total += fs.statSync(p).size;
      } catch {}
    }
  }
  return total;
}

function fileInfo(p) {
  try {
    const st = fs.statSync(p);
    return { size: st.size, mtime: localIso(st.mtime) };
  } catch {
    return { size: 0, mtime: null };
  }
}

/** 转码临时目录明细：活跃会话（2 分钟内有写入）不参与清理 */
function transTmp() {
  const out = { dir: TRANS_ROOT, bytes: 0, sessions: 0, idle: 0, idleBytes: 0, items: [] };
  let ents = [];
  try {
    ents = fs.readdirSync(TRANS_ROOT, { withFileTypes: true });
  } catch {
    return out;
  }
  const now = Date.now();
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const p = path.join(TRANS_ROOT, e.name);
    const info = fileInfo(p);
    const bytes = dirSize(p);
    const ageMs = info.mtime ? now - new Date(info.mtime).getTime() : Infinity;
    const idle = ageMs > 5 * 60 * 1000;
    out.bytes += bytes;
    out.sessions += 1;
    if (idle) {
      out.idle += 1;
      out.idleBytes += bytes;
    }
    out.items.push({
      key: e.name,
      bytes,
      ageMinutes: Number.isFinite(ageMs) ? Math.round(ageMs / 60000) : null,
      idle,
    });
  }
  out.items.sort((a, b) => b.bytes - a.bytes);
  out.items = out.items.slice(0, 10);
  return out;
}

function tableStats(database) {
  const counts = {};
  for (const t of ['videos', 'episodes', 'play_lines', 'categories', 'sources', 'collect_logs', 'watch_history', 'favorites']) {
    try {
      counts[t] = database.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    } catch {
      counts[t] = 0;
    }
  }
  // dbstat 虚表给出每张表/索引实际占用的字节数（编译时已启用）
  const bySize = [];
  try {
    const rows = database
      .prepare('SELECT name, SUM(pgsize) AS sz FROM dbstat GROUP BY name ORDER BY sz DESC')
      .all();
    for (const r of rows) bySize.push({ name: r.name, bytes: r.sz });
  } catch {
    /* 某些构建未启用 dbstat，忽略 */
  }
  return { counts, bySize };
}

function dbStats(database) {
  const file = DB_FILE();
  const main = fileInfo(file);
  const wal = fileInfo(`${file}-wal`);
  const shm = fileInfo(`${file}-shm`);

  let pageSize = 4096;
  let pageCount = 0;
  let freelist = 0;
  try {
    pageSize = database.prepare('PRAGMA page_size').get().page_size;
    pageCount = database.prepare('PRAGMA page_count').get().page_count;
    freelist = database.prepare('PRAGMA freelist_count').get().freelist_count;
  } catch {}

  const extra = database
    .prepare(
      `SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(extra)), 0) AS bytes
       FROM videos WHERE extra IS NOT NULL AND extra <> ''`,
    )
    .get();

  const logs = database
    .prepare('SELECT COUNT(*) AS rows, MIN(created_at) AS oldest FROM collect_logs')
    .get();

  // 采集影片的时间分布：用于给「清理长期未更新影片」一个直观依据
  const stale = {};
  for (const days of STALE_PRESETS) {
    try {
      stale[days] = database
        .prepare(
          `SELECT COUNT(*) AS n FROM videos
           WHERE source_id IS NOT NULL AND updated_at < datetime('now','localtime', ?)`,
        )
        .get(`-${days} days`).n;
    } catch {
      stale[days] = 0;
    }
  }

  let orphanLines = 0;
  let orphanEpisodes = 0;
  try {
    orphanLines = database
      .prepare('SELECT COUNT(*) AS n FROM play_lines WHERE video_id NOT IN (SELECT id FROM videos)')
      .get().n;
    orphanEpisodes = database
      .prepare('SELECT COUNT(*) AS n FROM episodes WHERE line_id NOT IN (SELECT id FROM play_lines)')
      .get().n;
  } catch {}

  let disk = { total: 0, free: 0 };
  try {
    const st = fs.statfsSync(config.dataDir);
    disk = { total: st.blocks * st.bsize, free: st.bavail * st.bsize };
  } catch {}

  const subDirs = {};
  for (const d of ['posters', 'uploads', 'logos', 'cache', 'backup']) {
    subDirs[d] = dirSize(path.join(config.dataDir, d));
  }

  return {
    db: {
      size: main.size,
      wal: wal.size,
      shm: shm.size,
      pageSize,
      pageCount,
      freelist,
      /** 空闲页占用的字节，VACUUM 后可回收 */
      reclaimable: freelist * pageSize,
    },
    extra: { rows: extra.rows, bytes: extra.bytes },
    logs: { rows: logs.rows, oldest: logs.oldest, keep: logKeep() },
    stale,
    orphans: { playLines: orphanLines, episodes: orphanEpisodes },
    tmp: transTmp(),
    dirs: subDirs,
    disk,
  };
}

function logKeep() {
  const v = Number.parseInt(getSetting('maintenance_log_keep', String(LOG_KEEP_DEFAULT)), 10);
  return Number.isFinite(v) && v >= 0 ? v : LOG_KEEP_DEFAULT;
}

/** 采集日志只保留最近 N 条（采集流程每次结束都会调用一次，防止无限增长） */
export function trimCollectLogs(keep = null) {
  const n = keep === null ? logKeep() : keep;
  try {
    const database = getDb();
    if (n <= 0) {
      const r = database.prepare('DELETE FROM collect_logs').run();
      return Number(r.changes || 0);
    }
    const r = database
      .prepare(
        `DELETE FROM collect_logs WHERE id NOT IN (
           SELECT id FROM collect_logs ORDER BY id DESC LIMIT ?
         )`,
      )
      .run(n);
    return Number(r.changes || 0);
  } catch {
    return 0;
  }
}

function bytesHuman(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export default async function maintenanceRoutes(app) {
  app.addHook('preHandler', requireAdmin);

  // ── 体检：数据库 / 日志 / 临时文件占用 ────────────────────
  app.get('/stats', async () => {
    const database = getDb();
    const { counts, bySize } = tableStats(database);
    const s = dbStats(database);
    return ok({
      ...s,
      counts,
      bySize,
      human: {
        db: bytesHuman(s.db.size),
        wal: bytesHuman(s.db.wal),
        reclaimable: bytesHuman(s.db.reclaimable),
        extra: bytesHuman(s.extra.bytes),
        tmp: bytesHuman(s.tmp.bytes),
        diskTotal: bytesHuman(s.disk.total),
        diskFree: bytesHuman(s.disk.free),
      },
      tips: buildTips(s),
      updatedAt: localIso(),
    });
  });

  // ── 采集源测速：慢于阈值的源直接停用 ─────────────────────
  // 慢源会拖垮搜索补采集（整批并发互相拖到超时），其播放地址也多半卡顿/502。
  // apply=false 只体检，apply=true 才真正停用。
  app.post('/speedtest', async (request) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const apply = body.apply === true || body.apply === 'true';
    const thresholdMs = Number(body.thresholdMs) > 0 ? Number(body.thresholdMs) : SLOW_MS;
    const database = getDb();
    const r = await runSpeedTest(database, { apply, thresholdMs });
    return ok({ ...r, thresholdSec: +(thresholdMs / 1000).toFixed(1) });
  });

  // ── 只读预览：清理会释放多少（不写库）────────────────────
  app.post('/preview', async (request) => {
    const opts = readCleanBody(request.body || {});
    const database = getDb();
    const before = dbStats(database);
    return ok({ ...estimate(database, opts, before), dryRun: true });
  });

  // ── 执行清理 ──────────────────────────────────────────
  app.post('/clean', async (request) => {
    const opts = readCleanBody(request.body || {});
    const database = getDb();

    const dryRun = opts.dryRun !== false; // 默认只预览，必须显式 dryRun:false 才执行
    const before = dbStats(database);
    const plan = estimate(database, opts, before);
    if (dryRun) return ok({ ...plan, dryRun: true, executed: false });

    const done = [];
    const run = (key, label, fn) => {
      try {
        const r = fn();
        done.push({ key, label, ok: true, ...r });
      } catch (err) {
        done.push({ key, label, ok: false, error: err.message });
      }
    };

    database.exec('BEGIN IMMEDIATE');
    try {
      if (opts.logs !== null) {
        run('logs', `采集日志保留最近 ${opts.logs} 条`, () => {
          const r = database
            .prepare(
              `DELETE FROM collect_logs WHERE id NOT IN (
                 SELECT id FROM collect_logs ORDER BY id DESC LIMIT ?
               )`,
            )
            .run(opts.logs);
          return { affected: Number(r.changes || 0) };
        });
      }

      if (opts.extra) {
        run('extra', '清空采集原始 JSON 快照', () => {
          const r = database.prepare("UPDATE videos SET extra = NULL WHERE extra IS NOT NULL").run();
          return { affected: Number(r.changes || 0) };
        });
      }

      if (opts.staleDays) {
        run('stale', `删除 ${opts.staleDays} 天未更新的采集影片`, () => {
          const r = database
            .prepare(
              `DELETE FROM videos
               WHERE source_id IS NOT NULL AND updated_at < datetime('now','localtime', ?)`,
            )
            .run(`-${opts.staleDays} days`);
          return { affected: Number(r.changes || 0) };
        });
      }

      if (opts.orphans) {
        run('orphans', '清理孤儿线路与集数', () => {
          const a = database
            .prepare('DELETE FROM play_lines WHERE video_id NOT IN (SELECT id FROM videos)')
            .run();
          const b = database
            .prepare('DELETE FROM episodes WHERE line_id NOT IN (SELECT id FROM play_lines)')
            .run();
          return { affected: Number(a.changes || 0) + Number(b.changes || 0) };
        });
      }
      database.exec('COMMIT');
    } catch (err) {
      try {
        database.exec('ROLLBACK');
      } catch {}
      throw badRequest(`清理失败：${err.message}`);
    }

    // 临时目录（数据库之外）
    if (opts.tmp) {
      let freed = 0;
      let removed = 0;
      const info = transTmp();
      for (const item of info.items) {
        if (!item.idle) continue;
        try {
          fs.rmSync(path.join(TRANS_ROOT, item.key), { recursive: true, force: true });
          freed += item.bytes;
          removed += 1;
        } catch {}
      }
      done.push({ key: 'tmp', label: '清理闲置转码分片', ok: true, affected: removed, freed });
    }

    let vacuumed = null;
    if (opts.vacuum) {
      try {
        database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        database.exec('VACUUM');
        vacuumed = true;
      } catch (err) {
        vacuumed = false;
      }
      done.push({
        key: 'vacuum',
        label: '压缩数据库文件',
        ok: vacuumed,
        error: vacuumed ? undefined : '数据库正忙（可能在采集），稍后重试',
      });
    }

    // 统一合并 WAL：删除/更新与 VACUUM 都会把内容写进 -wal，
    // 不合并的话 -wal 可能涨到和主库一样大，「清理」等于白做。
    let checkpointed = false;
    try {
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      checkpointed = true;
    } catch {}
    if (!checkpointed) done.push({ key: 'wal', label: '合并 WAL 日志', ok: false, error: '数据库正忙' });

    if (opts.logs !== null && opts.logs !== undefined) setSetting('maintenance_log_keep', String(opts.logs));

    const after = dbStats(database);
    const dbFreed = Math.max(0, before.db.size + before.db.wal - (after.db.size + after.db.wal));
    const tmpFreed = done.find((d) => d.key === 'tmp')?.freed || 0;

    return ok({
      dryRun: false,
      executed: true,
      actions: done,
      before: { db: before.db.size, wal: before.db.wal, tmp: before.tmp.bytes },
      after: { db: after.db.size, wal: after.db.wal, tmp: after.tmp.bytes },
      freed: dbFreed + tmpFreed,
      freedHuman: bytesHuman(dbFreed + tmpFreed),
      stats: { ...after, counts: tableStats(database).counts },
    });
  });

  // ── 日志保留条数设置 ──────────────────────────────────
  app.get('/settings', async () => ok({ logKeep: logKeep() }));
  app.put('/settings', async (request) => {
    const n = Number.parseInt(request.body?.logKeep, 10);
    if (!Number.isFinite(n) || n < 0) throw badRequest('日志保留条数必须是不小于 0 的整数');
    setSetting('maintenance_log_keep', String(n));
    trimCollectLogs(n);
    return ok({ logKeep: n });
  });
}

function readCleanBody(body) {
  const out = { logs: null, extra: false, staleDays: null, orphans: false, tmp: false, vacuum: false, dryRun: true };
  if (body.logs !== undefined && body.logs !== null) {
    const n = Number.parseInt(body.logs, 10);
    if (!Number.isFinite(n) || n < 0) throw badRequest('logs 必须是不小于 0 的整数');
    out.logs = n;
  }
  if (body.extra === true) out.extra = true;
  if (body.orphans === true) out.orphans = true;
  if (body.tmp === true) out.tmp = true;
  if (body.vacuum === true) out.vacuum = true;
  if (body.staleDays !== undefined && body.staleDays !== null) {
    const d = Number.parseInt(body.staleDays, 10);
    if (!Number.isFinite(d) || d < 1) throw badRequest('staleDays 必须是正整数');
    out.staleDays = Math.min(3650, d);
  }
  if (body.dryRun === false) out.dryRun = false;
  return out;
}

/** 不写库，估算各项能清掉多少 */
function estimate(database, opts, s) {
  const items = [];
  if (opts.logs !== null) {
    const keep = opts.logs;
    const n = database
      .prepare(
        `SELECT COUNT(*) AS n FROM collect_logs WHERE id NOT IN (
           SELECT id FROM collect_logs ORDER BY id DESC LIMIT ?
         )`,
      )
      .get(keep).n;
    const bytes = database
      .prepare(
        `SELECT COALESCE(SUM(LENGTH(message) + LENGTH(COALESCE(stats,''))), 0) AS b
         FROM collect_logs WHERE id NOT IN (
           SELECT id FROM collect_logs ORDER BY id DESC LIMIT ?
         )`,
      )
      .get(keep).b;
    items.push({ key: 'logs', label: `采集日志裁剪到最近 ${keep} 条`, rows: n, bytes });
  }
  if (opts.extra) {
    items.push({ key: 'extra', label: '清空采集原始 JSON 快照', rows: s.extra.rows, bytes: s.extra.bytes });
  }
  if (opts.staleDays) {
    const row = database
      .prepare(
        `SELECT COUNT(*) AS n FROM videos
         WHERE source_id IS NOT NULL AND updated_at < datetime('now','localtime', ?)`,
      )
      .get(`-${opts.staleDays} days`);
    items.push({ key: 'stale', label: `删除 ${opts.staleDays} 天未更新的采集影片`, rows: row.n, bytes: null });
  }
  if (opts.orphans) {
    items.push({
      key: 'orphans',
      label: '清理孤儿线路与集数',
      rows: s.orphans.playLines + s.orphans.episodes,
      bytes: null,
    });
  }
  if (opts.tmp) {
    items.push({ key: 'tmp', label: '清理闲置转码分片', rows: s.tmp.idle, bytes: s.tmp.idleBytes });
  }
  if (opts.vacuum) {
    items.push({ key: 'vacuum', label: '压缩数据库文件', rows: null, bytes: s.db.reclaimable });
  }
  const estBytes = items.reduce((a, b) => a + (b.bytes || 0), 0);
  return { items, estimateBytes: estBytes, estimateHuman: bytesHuman(estBytes) };
}

function buildTips(s) {
  const tips = [];
  if (s.extra.bytes > 5 * 1024 * 1024) {
    tips.push(
      `采集原始 JSON 快照占 ${bytesHuman(s.extra.bytes)}（${s.extra.rows} 部），清空不影响播放，但之后无法用「重算分类」给这些片重新归类`,
    );
  }
  if (s.db.reclaimable > 8 * 1024 * 1024) {
    tips.push(`有 ${bytesHuman(s.db.reclaimable)} 空闲页可以压缩回收`);
  }
  if (s.logs.rows > logKeep()) {
    tips.push(`采集日志已超过 ${logKeep()} 条，可裁剪`);
  }
  if (s.tmp.idleBytes > 50 * 1024 * 1024) {
    tips.push(`有 ${bytesHuman(s.tmp.idleBytes)} 闲置转码分片可清理`);
  }
  if (s.disk.total && s.disk.free / s.disk.total < 0.1) {
    tips.push(`磁盘剩余 ${bytesHuman(s.disk.free)}，空间偏紧`);
  }
  return tips;
}

export { bytesHuman };
