/**
 * 标签 / 影人索引表。
 *
 * videos.tags / actors / director 存的是逗号串，直接 LIKE '%剧情%' 只能全表扫描：
 * 5.3 万行实测 650ms，而 node:sqlite 是同步 API，会把事件循环卡住——同进程还在代理播放
 * 和转发视频分片，卡一下整个站都会顿。所以这里把三个字段拆成两张行表并建索引，
 * 按标签找人、找同标签影片都是 1ms 级。
 *
 * 写入时机：采集入库（upsertCollected）后同步；老库首次启动时整体补建。
 */

import { regionsOf } from './regions.js';

const SPLIT_RE = /[,，、|/]+/;

/** 逗号串 → 去重后的名字数组；兼容中文逗号、顿号、竖线、斜杠、JSON 数组 */
export function splitNames(v) {
  if (!v) return [];
  if (Array.isArray(v)) return [...new Set(v.map((x) => String(x).trim()).filter(Boolean))];
  const raw = String(v).trim();
  if (!raw) return [];
  if (raw[0] === '[') {
    try {
      const a = JSON.parse(raw);
      if (Array.isArray(a)) {
        return [...new Set(a.map((x) => String(x).trim()).filter(Boolean))];
      }
    } catch {
      /* 不是合法 JSON，按逗号串处理 */
    }
  }
  return [...new Set(raw.split(SPLIT_RE).map((x) => x.trim()).filter(Boolean))];
}

/** 单条影片的标签 / 影人 / 地区索引重建（先删后插，改分类或改字段都能对齐） */
export function syncTaxonomy(database, videoId, tags, actors, director, area) {
  if (!videoId) return;
  try {
    database.prepare('DELETE FROM video_tags WHERE video_id = ?').run(videoId);
    database.prepare('DELETE FROM video_people WHERE video_id = ?').run(videoId);
    const insTag = database.prepare(
      'INSERT OR IGNORE INTO video_tags (video_id, tag) VALUES (?, ?)',
    );
    for (const t of splitNames(tags)) insTag.run(videoId, t);
    const insPerson = database.prepare(
      'INSERT OR IGNORE INTO video_people (video_id, name, role) VALUES (?, ?, ?)',
    );
    for (const a of splitNames(actors)) insPerson.run(videoId, a, 'actor');
    for (const d of splitNames(director)) insPerson.run(videoId, d, 'director');
    syncAreas(database, videoId, area);
  } catch {
    // 索引表还没建好时不能把采集流程带崩，下一次启动会补建
  }
}

/** 一段 SQL 里把多值字段规整成纯逗号串（中文逗号、顿号、竖线、斜杠、空格都归一） */
const NORM = (col) =>
  `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${col}, ''), '，', ','), '、', ','), '|', ','), '/', ','), ' ', '')`;

/** 把一个逗号串字段拆成 (id, 名字) 的结果集。
 *  注意：不要在 SQL 里直接 INSERT ... WITH RECURSIVE，实测会把数据库锁住不返回；
 *  先 SELECT 出来再批量 INSERT，5 万部影片约 1~2 秒。 */
function splitQuery(col) {
  return `
    WITH RECURSIVE src(id, rest) AS (
      SELECT id, ${NORM(col)} || ',' FROM videos WHERE ${NORM(col)} <> ''
      UNION ALL SELECT id, substr(rest, instr(rest, ',') + 1) FROM src WHERE length(rest) > 1
    )
    SELECT id, substr(rest, 1, instr(rest, ',') - 1) AS name FROM src
    WHERE length(rest) > 1 AND length(substr(rest, 1, instr(rest, ',') - 1)) > 0`;
}

/** 索引用到的表行数（表还没建时返回 0，不抛错） */
function count(database, table) {
  try {
    return database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  } catch {
    return 0;
  }
}

/** 全量重建：先删后插，一批语句跑完。5 万部影片整体约 60~90 秒。 */
export function rebuildTaxonomy(database) {
  const started = Date.now();
  database.exec('DELETE FROM video_tags');
  database.exec('DELETE FROM video_people');
  database.exec('DELETE FROM video_areas');

  const tagRows = database.prepare(splitQuery('tags')).all();
  const insTag = database.prepare('INSERT OR IGNORE INTO video_tags (video_id, tag) VALUES (?, ?)');
  database.exec('BEGIN');
  for (const r of tagRows) insTag.run(r.id, r.name);
  database.exec('COMMIT');

  const insPerson = database.prepare(
    'INSERT OR IGNORE INTO video_people (video_id, name, role) VALUES (?, ?, ?)',
  );
  for (const [col, role] of [
    ['actors', 'actor'],
    ['director', 'director'],
  ]) {
    const rows = database.prepare(splitQuery(col)).all();
    database.exec('BEGIN');
    for (const r of rows) insPerson.run(r.id, r.name, role);
    database.exec('COMMIT');
  }

  // 地区：拆完还要按别名归一（大陆→中国大陆），所以放到 JS 里做
  const areaRows = database.prepare(splitQuery('area')).all();
  const insArea = database.prepare(
    'INSERT OR IGNORE INTO video_areas (video_id, area) VALUES (?, ?)',
  );
  database.exec('BEGIN');
  for (const r of areaRows) {
    for (const a of regionsOf(r.name)) insArea.run(r.id, a);
  }
  database.exec('COMMIT');

  return {
    videos: database.prepare('SELECT COUNT(*) AS n FROM videos').get().n,
    tags: count(database, 'video_tags'),
    people: count(database, 'video_people'),
    areas: count(database, 'video_areas'),
    ms: Date.now() - started,
  };
}

/** 索引表是否已经补建过（新库/刚升级的库为空） */
