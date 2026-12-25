import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { rebuildTaxonomy } from '../lib/taxonomy.js';
import { ensureFts } from '../lib/fts.js';
import { ensureRepColumn, rebuildReps } from '../lib/representative.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_VERSION = 1;

let db = null;

export function initDb() {
  const file = path.join(config.dataDir, 'dclaw-vod.db');
  db = new DatabaseSync(file);

  // busy_timeout 避免采集写入时与读取互相锁死
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(fs.readFileSync(path.join(here, 'schema.sql'), 'utf8'));
  migrate(db);
  // 搜索全文索引（FTS5 trigram）：首次启动建索引，之后靠触发器同步；失败自动退回 LIKE
  ensureFts(db, console);

  // 标签 / 影人索引：需要补建时手动执行 scripts/rebuild-taxonomy.mjs。
  // 不放在启动流程里——几万条数据的集合式写入会占着数据库锁，把服务拖住。
  if (process.env.TAX_REBUILD === '1') {
    try {
      const t0 = Date.now();
      const r = rebuildTaxonomy(db);
      setSetting('taxonomy_built', '1');
      console.log(
        `[taxonomy] 索引重建完成：${r.videos} 部影片 / ${r.tags} 条标签 / ${r.people} 条影人，耗时 ${Date.now() - t0}ms`,
      );
    } catch (e) {
      console.warn('[taxonomy] 索引重建失败：', e.message);
    }
  }

  const version = Number(getSetting('schema_version', '0'));
  if (version < SCHEMA_VERSION) {
    setSetting('schema_version', String(SCHEMA_VERSION));
  }

  return db;
}

/**
 * 老库补列。schema.sql 只对新库生效，已经建好的表要靠 ALTER 补。
 * collect_off：分类是否暂停采集（1 = 停用，连同其子分类一起停止采集）
 */
function migrate(database) {
  const has = (table, col) =>
    database.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  if (!has('categories', 'collect_off')) {
    database.exec('ALTER TABLE categories ADD COLUMN collect_off INTEGER NOT NULL DEFAULT 0');
  }
  if (!has('categories', 'disabled')) {
    database.exec('ALTER TABLE categories ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
  }
  // 实时取数：分类行可「指定采集源」，老库补列，默认空数组 = 跟随所有启用源
  if (!has('categories', 'source_ids')) {
    database.exec("ALTER TABLE categories ADD COLUMN source_ids TEXT NOT NULL DEFAULT '[]'");
  }
  // 关键词补采词表：栏目在源站条目太少时，用分类名/同义词跨源搜索兜底。
  // 空 = 按分类名自动推导；'-' = 显式关闭（见 lib/livefeed.js 的 keywordPlan）。
  if (!has('categories', 'feed_keywords')) {
    database.exec("ALTER TABLE categories ADD COLUMN feed_keywords TEXT NOT NULL DEFAULT ''");
  }
  // 补历史（深采）游标：下一轮从源站第几页继续往后翻
  if (!has('sources', 'collect_cursor')) {
    database.exec('ALTER TABLE sources ADD COLUMN collect_cursor INTEGER NOT NULL DEFAULT 1');
  }
  // 图文内容：分类行的内容形态（video 影视 / gallery 图集 / novel 小说 / article 图文）
  if (!has('categories', 'kind')) {
    database.exec("ALTER TABLE categories ADD COLUMN kind TEXT NOT NULL DEFAULT 'video'");
  }
  // 采集源的文章接口（provide/art）列：图文功能已于 2026-12-22 移除，列保留仅为兼容旧库
  if (!has('sources', 'art_api')) {
    database.exec('ALTER TABLE sources ADD COLUMN art_api TEXT');
  }
  // 播放地址反查索引：外网门禁靠它快速判断「这条流是不是本站片库的」
  database.exec('CREATE INDEX IF NOT EXISTS idx_episodes_url ON episodes(url)');
  // 列表页去重用的「代表行」标记。第一次加列时必须立刻回填，
  // 否则 rep 全是 0，前端列表会一部片都查不出来。
  if (ensureRepColumn(database)) {
    try {
      const r = rebuildReps(database);
      console.log(`[rep] 首次物化代表行：${r.reps} 条，耗时 ${r.ms}ms`);
    } catch (e) {
      console.warn('[rep] 代表行回填失败（列表会退化成空，需手动重建）：', e.message);
    }
  }
}

export function getDb() {
  if (!db) throw new Error('数据库尚未初始化');
  return db;
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

/** 事务包装：fn 内部抛错则整体回滚 */
export function transaction(fn) {
  const database = getDb();
  database.exec('BEGIN');
  try {
    const result = fn(database);
    database.exec('COMMIT');
    return result;
  } catch (err) {
    database.exec('ROLLBACK');
    throw err;
  }
}

export function getSetting(key, fallback = null) {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  getDb()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now','localtime'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now','localtime')`,
    )
    .run(key, String(value));
}

export function getSettings(keys) {
  const out = {};
  if (!keys?.length) return out;
  const placeholders = keys.map(() => '?').join(',');
  const rows = getDb()
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .all(...keys);
  for (const row of rows) out[row.key] = row.value;
  return out;
}

/** 公开给前端的站点设置白名单 */
export function getPublicSettings() {
  const keys = [
    'site_name',
    'site_subtitle',
    'site_keywords',
    'site_description',
    'site_icp',
    'site_announcement',
    'player_notice',
  ];
  return getSettings(keys);
}
