/**
 * 「代表行」标记：同一部片在多个采集源里各有一条 videos 记录，
 * 列表页按标题去重时每组只展示一条——标题最短（「钢铁侠」而不是「钢铁侠国语」）、
 * 其次最近更新、最后 id 最大的那条。
 *
 * 以前这个代表行是查询时用 ROW_NUMBER() 现算的：整库 5.3 万行、2 万个分组，
 * 电影分类一页要 1.95 秒（21,000 个分组必须全扫一遍，加什么索引都绕不过）。
 * 现在把结果物化成 videos.rep，查询退化成索引扫描：电影分类 29 毫秒。
 *
 * 维护策略：
 *   - 采集入库 / 后台改标题 → syncRep(该标题组)，走 title_key 索引，几毫秒
 *   - 删除影片 → 删前记下涉及的标题组，删后逐组 syncRep
 *   - 全量重建 → rebuildReps()，约 15 秒，只在首次加列或数据错乱时手动跑
 */

/** 加列 + 索引（幂等）。返回 true 表示这次是新加的列，调用方需要回填。 */
export function ensureRepColumn(database) {
  const has = database
    .prepare('PRAGMA table_info(videos)')
    .all()
    .some((c) => c.name === 'rep');
  if (!has) {
    database.exec('ALTER TABLE videos ADD COLUMN rep INTEGER NOT NULL DEFAULT 0');
  }
  // (rep, status) 让「只看代表行」的过滤走索引；
  // 带上 category_id + updated_at 后，分类页按更新时间倒序连排序都省了
  database.exec('CREATE INDEX IF NOT EXISTS idx_videos_rep ON videos(rep, status)');
  database.exec(
    'CREATE INDEX IF NOT EXISTS idx_videos_rep_cat ON videos(rep, status, category_id, updated_at DESC)',
  );
  return !has;
}

/**
 * 单个标题组的代表行重算。采集入库、后台改标题、删除影片后调用。
 * 组内通常 1~20 条，走 title_key 索引，开销可以忽略。
 */
export function syncRep(database, titleKey, title) {
  const useKey = titleKey != null && titleKey !== '';
  const key = useKey ? titleKey : title;
  if (!key) return;
  // title_key 缺失的老数据只能退化成按标题找（不加索引，但这种行极少）
  const groupWhere = useKey ? 'title_key = ?' : 'title_key IS NULL AND title = ?';
  try {
    const best = database
      .prepare(
        `SELECT id FROM videos WHERE ${groupWhere}
          ORDER BY LENGTH(title) ASC, updated_at DESC, id DESC LIMIT 1`,
      )
      .get(key);
    if (!best) return;
    database.prepare(`UPDATE videos SET rep = 0 WHERE ${groupWhere} AND id <> ?`).run(key, best.id);
    database.prepare('UPDATE videos SET rep = 1 WHERE id = ? AND rep <> 1').run(best.id);
  } catch {
    // rep 列还没建好时不能把采集流程带崩
  }
}

/** 删除前记下这一批涉及哪些标题组（删完要用它重选代表） */
export function repKeysOf(database, ids) {
  if (!ids || !ids.length) return [];
  const ph = ids.map(() => '?').join(',');
  return repKeysByWhere(database, `id IN (${ph})`, ids);
}

/** 同上，但按任意过滤条件（批量清理走这条） */
export function repKeysByWhere(database, whereSql, params) {
  try {
    return database
      .prepare(`SELECT DISTINCT title_key AS k, title FROM videos WHERE ${whereSql}`)
      .all(...(params || []));
  } catch {
    return [];
  }
}

/** 删除后按记下的组重选代表 */
export function syncRepsFor(database, keys) {
  for (const row of keys || []) syncRep(database, row.k, row.title);
}

/** 全量重建。整库 5.3 万行约 15 秒，会长时间持写锁，别在服务高峰跑。 */
export function rebuildReps(database) {
  const t0 = Date.now();
  database.exec('UPDATE videos SET rep = 0');
  database.exec(
    `UPDATE videos SET rep = 1 WHERE id IN (
       SELECT id FROM (
         SELECT v.id AS id,
                ROW_NUMBER() OVER (
                  PARTITION BY COALESCE(v.title_key, v.title)
                  ORDER BY LENGTH(v.title) ASC, v.updated_at DESC, v.id DESC
                ) AS rn
         FROM videos v
       ) WHERE rn = 1
     )`,
  );
  const reps = database.prepare('SELECT COUNT(*) AS n FROM videos WHERE rep = 1').get().n;
  return { reps, ms: Date.now() - t0 };
}
