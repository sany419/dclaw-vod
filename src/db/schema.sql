PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

-- ── 站点设置 ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ── 后台账号 ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS admins (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  nickname      TEXT,
  role          TEXT NOT NULL DEFAULT 'admin',
  last_login_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ── 分类（支持多级：parent_id 为空即顶级）──────────────────
CREATE TABLE IF NOT EXISTS categories (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  slug         TEXT NOT NULL UNIQUE,
  parent_id    INTEGER REFERENCES categories(id) ON DELETE CASCADE,
  sort         INTEGER NOT NULL DEFAULT 0,
  icon         TEXT,
  description  TEXT,
  show_on_home INTEGER NOT NULL DEFAULT 1,
  collect_off  INTEGER NOT NULL DEFAULT 0,
  disabled     INTEGER NOT NULL DEFAULT 0,
  source_ids   TEXT,   -- JSON 数组：本栏目「指定采集源」的 sources.id；空 = 所有启用源
  feed_keywords TEXT,  -- 关键词补采词表（逗号分隔）；空 = 按分类名自动推导，'-' = 关闭
  kind         TEXT NOT NULL DEFAULT 'video', -- video | gallery | novel | article（决定采集接口与前台呈现）
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_categories_parent ON categories(parent_id, sort);

-- ── 影片 ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS videos (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id  INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  title        TEXT NOT NULL,
  sub_title    TEXT,
  year         INTEGER,
  area         TEXT,
  lang         TEXT,
  remarks      TEXT,
  poster       TEXT,
  backdrop     TEXT,
  description  TEXT,
  actors       TEXT,
  director     TEXT,
  duration     INTEGER,
  rating       REAL,
  tags         TEXT,
  status       TEXT NOT NULL DEFAULT 'published', -- published | draft | hidden
  is_recommend INTEGER NOT NULL DEFAULT 0,
  is_slider    INTEGER NOT NULL DEFAULT 0,
  views        INTEGER NOT NULL DEFAULT 0,
  source_id    INTEGER,
  source_key   TEXT,   -- 采集源内的唯一 ID，用于去重与增量更新
  extra        TEXT,   -- 采集接口原始 JSON
  -- 下面两列原来只靠 migrate() 给老库 ALTER 补，新建库会因下面的索引先于列而建库失败；
  -- 建表语句里写全，老库不受影响（CREATE TABLE IF NOT EXISTS 会跳过）。
  title_key    TEXT,   -- 归一标题键，同一部片多源只显示一张卡
  rep          INTEGER NOT NULL DEFAULT 0, -- 列表去重的「代表行」标记
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_source
  ON videos(source_id, source_key) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_videos_cat ON videos(category_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_title ON videos(title);
-- 前台列表/首页按归一标题去重（同一部片多源只显示一张卡），没有这个索引时 5 万条要全表排序
CREATE INDEX IF NOT EXISTS idx_videos_title_key ON videos(title_key);
CREATE INDEX IF NOT EXISTS idx_videos_updated ON videos(status, updated_at DESC);
-- 首页「轮播 / 推荐」区块：按 is_slider / is_recommend 筛选 + 排序。
-- 这两个标志命中极少（常为 0 行），没有索引时会扫全表 rep=1 再过滤，冷首页分别 ~0.5s；
-- 改成等值前缀 + 索引序，命中 0 行也能瞬间返回。
CREATE INDEX IF NOT EXISTS idx_videos_slider ON videos(status, rep, is_slider, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_recommend ON videos(status, rep, is_recommend, rating DESC, updated_at DESC);

-- ── 播放线路与集数（苹果CMS 的 vod_play_from / vod_play_url）──
CREATE TABLE IF NOT EXISTS play_lines (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  flag     TEXT NOT NULL,           -- m3u8 / mp4 / 线路标识
  name     TEXT NOT NULL,           -- 显示名：线路一 / 高清
  sort     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lines_video ON play_lines(video_id, sort);

CREATE TABLE IF NOT EXISTS episodes (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  line_id INTEGER NOT NULL REFERENCES play_lines(id) ON DELETE CASCADE,
  name   TEXT NOT NULL,
  url    TEXT NOT NULL,
  sort   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_episodes_line ON episodes(line_id, sort);
-- 外网门禁要按 url 精确判断「是不是本站片库的播放地址」，没有这个索引就是全表扫
CREATE INDEX IF NOT EXISTS idx_episodes_url ON episodes(url);

-- ── 采集源 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sources (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL,
  type             TEXT NOT NULL DEFAULT 'apple_cms', -- apple_cms | html
  api_url          TEXT NOT NULL,
  art_api          TEXT,   -- 文章/图库/小说接口（provide/art）；空 = 由 api_url 推导
  category_map     TEXT,   -- JSON: { 源分类ID/名称: 本站分类ID }
  config           TEXT,   -- JSON: HTML 规则等额外配置
  enabled          INTEGER NOT NULL DEFAULT 1,
  auto_collect     INTEGER NOT NULL DEFAULT 0,
  interval_minutes INTEGER NOT NULL DEFAULT 360,
  last_run_at      TEXT,
  last_status      TEXT,   -- success | partial | failed
  last_message     TEXT,
  collect_cursor   INTEGER NOT NULL DEFAULT 1, -- 补历史采集：下一轮从第几页往后翻
  created_at       TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ── 图文内容：图库 / 小说 / 文章 ──────────────────────────
-- 与 videos 分表存放：这类内容没有播放地址，塞进 videos 会被 upsertCollected
-- 的 no_direct 闸门挡掉，也会污染 feed/代表行/标签等影视管线。
CREATE TABLE IF NOT EXISTS articles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  kind        TEXT NOT NULL DEFAULT 'article', -- gallery(图集) | novel(小说) | article(图文)
  title       TEXT NOT NULL,
  sub_title   TEXT,
  author      TEXT,
  poster      TEXT,
  summary     TEXT,
  body        TEXT,   -- 正文（小说/文章，已去标签的纯文本，段落用 \n 分隔）
  images      TEXT,   -- JSON 数组：图集图片地址
  word_count  INTEGER,
  tags        TEXT,
  status      TEXT NOT NULL DEFAULT 'published',
  views       INTEGER NOT NULL DEFAULT 0,
  source_id   INTEGER,
  source_key  TEXT,   -- 源站 art_id，去重用
  extra       TEXT,   -- 原始 JSON
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_source ON articles(source_id, source_key);
CREATE INDEX IF NOT EXISTS idx_articles_cat ON articles(category_id, status, id DESC);

CREATE TABLE IF NOT EXISTS collect_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id  INTEGER REFERENCES sources(id) ON DELETE SET NULL,
  level      TEXT NOT NULL DEFAULT 'info', -- info | warn | error
  message    TEXT NOT NULL,
  stats      TEXT, -- JSON: { fetched, created, updated, skipped, failed }
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_collect_logs ON collect_logs(created_at DESC);

-- ── 客户端的播放记录与收藏（无需登录，用设备 ID）───────────
CREATE TABLE IF NOT EXISTS watch_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id     TEXT NOT NULL,
  video_id      INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  line_index    INTEGER NOT NULL DEFAULT 0,
  episode_index INTEGER NOT NULL DEFAULT 0,
  position      REAL NOT NULL DEFAULT 0,
  duration      REAL,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(device_id, video_id)
);

CREATE TABLE IF NOT EXISTS favorites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id  TEXT NOT NULL,
  video_id   INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(device_id, video_id)
);
