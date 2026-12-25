/**
 * 搜索全文索引（FTS5 + trigram 分词）。
 *
 * 原来搜索是 `title LIKE '%kw%' OR actors LIKE ...` 全表扫描，片库几万条时
 * 一次几百毫秒，还会卡住事件循环（node:sqlite 是同步 API），连带播放代理一起抖。
 * trigram 分词支持中文子串匹配（≥3 字），正好覆盖标题/演员/导演搜索；
 * 短关键词（<3 字）trigram 查不了，调用方自动退回 LIKE。
 *
 * 外部内容表（content='videos'）不重复存文本，靠触发器与 videos 表同步；
 * 首次创建时 rebuild 一次。任何失败都静默降级为 LIKE，绝不影响启动。
 * FTS_DISABLE=1 可关闭。
 */
let ftsReady = false;

export function ensureFts(db, log) {
  if (process.env.FTS_DISABLE === '1') return false;
  try {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='videos_fts'")
      .get();
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS videos_fts USING fts5(
        title, sub_title, actors, director,
        content='videos', content_rowid='id', tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS videos_fts_ai AFTER INSERT ON videos BEGIN
        INSERT INTO videos_fts(rowid, title, sub_title, actors, director)
        VALUES (new.id, new.title, new.sub_title, new.actors, new.director);
      END;
      CREATE TRIGGER IF NOT EXISTS videos_fts_ad AFTER DELETE ON videos BEGIN
        INSERT INTO videos_fts(videos_fts, rowid, title, sub_title, actors, director)
        VALUES ('delete', old.id, old.title, old.sub_title, old.actors, old.director);
      END;
      CREATE TRIGGER IF NOT EXISTS videos_fts_au AFTER UPDATE ON videos BEGIN
        INSERT INTO videos_fts(videos_fts, rowid, title, sub_title, actors, director)
        VALUES ('delete', old.id, old.title, old.sub_title, old.actors, old.director);
        INSERT INTO videos_fts(rowid, title, sub_title, actors, director)
        VALUES (new.id, new.title, new.sub_title, new.actors, new.director);
      END;
    `);
    if (!exists) {
      const t0 = Date.now();
      db.exec("INSERT INTO videos_fts(videos_fts) VALUES('rebuild')");
      const n = db.prepare('SELECT COUNT(*) AS n FROM videos').get().n;
      log?.info?.(`搜索 FTS5 索引已建立（${n} 部影片，耗时 ${Date.now() - t0}ms）`);
    }
    ftsReady = true;
    return true;
  } catch (err) {
    ftsReady = false;
    log?.warn?.('搜索 FTS5 索引建立失败，退回 LIKE 搜索：' + (err && err.message));
    return false;
  }
}

export function ftsAvailable() {
  return ftsReady;
}

/**
 * 关键词能否走 FTS：trigram 需要至少 3 个字符；
 * 含 FTS 语法字符时用引号包成短语匹配，内部双引号转义。
 * 返回 MATCH 参数，null 表示应退回 LIKE。
 */
export function ftsMatchParam(keyword) {
  const q = String(keyword || '').trim();
  if (!ftsReady || [...q].length < 3) return null;
  return '"' + q.replace(/"/g, '""') + '"';
}
