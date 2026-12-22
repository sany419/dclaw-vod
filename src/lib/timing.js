/**
 * 全链路超时 / 并发 / 缓存常量 —— 服务端唯一真源。
 *
 * 以前这些数字散落在 livefeed.js / feed.js / refresh.js / CmsRepo.java 里各写一份，
 * 改了一处忘了另一处就长出了「探测循环外层 6s 兜底 vs 内层 12s 预算」这种自相矛盾的
 * 超时（最坏一次点击等 20 秒以上）。现在统一到这张表，所有请求共享同一个总死线。
 *
 * 对齐业界做法（LibreTV / MoonTV）：单源短超时 + 并行扇出 + 一次请求的**总死线**，
 * 到点把在飞请求一起 abort，已经回来的结果照常出画，慢源不拖垮整次浏览。
 *
 * 网络版 Java 侧对应 `net/Timing.java`，数值保持一致。
 */
export const TIMING = {
  // ── 请求级 ──
  REQ_TIMEOUT_MS: 6000,             // 单个源单次请求超时
  FEED_PROBE_DEADLINE_MS: 8000,     // 一次浏览探测的**总**死线（所有轮次共享）
  FEED_PAGE_BUDGET_MS: 8000,        // 单轮拉页预算上限（不得超过总死线）
  TREE_TIMEOUT_MS: 3500,            // 源站栏目树 ac=list（只是过滤辅助信息）
  SEARCH_TIMEOUT_MS: 6000,          // 搜索补源单源超时（后台跑，可以稍短）
  ART_LIST_TIMEOUT_MS: 10000,       // 文章接口 ac=list：实测 6s 不够（量子 art 要 8s+）
  ART_PAGE_TIMEOUT_MS: 12000,       // 文章接口 ac=detail：带正文与图片，单页体积大
  ART_SAMPLE_CLASSES: 5,            // 探测时最多抽几个分类做内容形态判断

  // ── 并发 ──
  MAX_CONCURRENT: 6,                // 一页最多并发几个 (源, 栏目) 组合
  MAX_TARGETS: 24,                  // 单个分类最多几组映射
  SEARCH_CONCURRENCY: 6,            // 搜索补源并行扇出数
  MAX_SEARCH_SOURCES: 10,           // 一次补源最多动用几个源
  MAX_PER_SOURCE: 5,                // 单源一次最多入库几部

  // ── 收口 ──
  EMPTY_STOP: 8,                    // 连续空页安全闸：连续几页全空才判到底

  // ── 关键词补采 ──
  KW_BUDGET_MS: 4500,               // 补采一轮总预算
  KW_BATCH_BUDGET_MS: 3500,         // pullKeywordBatch 默认预算
  KW_RESET_MS: 6 * 60 * 60 * 1000, // 补采翻完后多久重扫
  KW_PAUSE_MS: 10 * 60 * 1000,     // 连续空手后的冷却
  KW_ZERO_LIMIT: 3,
  KW_PAUSE_PREFIX: 'feedkwpause:',
  KW_CURSOR_PREFIX: 'feedkw:',

  // ── 缓存 / 熔断 ──
  TYPE_TTL_MS: 30 * 60 * 1000,      // 源站栏目树缓存
  FAIL_COOL_MS: 5 * 60 * 1000,      // 慢源熔断冷却
  SEARCH_THROTTLE_MS: 5 * 60 * 1000,// 同一关键词补源节流
  FIRST_SCREEN_CACHE_S: 30,         // /feed 首屏本地快照的浏览器缓存秒数
  MAPPED_DEAD_TTL_MS: 5 * 60 * 1000,// 「映射栏目已到底」记忆

  // ── 后台刷新 ──
  REFRESH_DELAY_MS: 1200,           // 首屏返回后延后多久再回源（避开用户连续点击）
  REFRESH_MIN_INTERVAL_MS: 3 * 60 * 1000, // 同一分类两次刷新最小间隔
  REFRESH_STALE_MS: 10 * 60 * 1000, // 本地快照在此时间内更新过就不必回源
  REFRESH_BATCH: 40,                // 分批入库，避免同步写阻塞事件循环

  // ── 下拉深采 /feed/scan ──
  SCAN_CURSOR_PREFIX: 'feedscan:',
  SCAN_DEFAULT_PAGES: 10,
  SCAN_MAX_PAGES: 50,
  SCAN_PAGE_SIZE: 60,
  SCAN_CONCURRENCY: 10,
  SCAN_BUDGET_MS: 30000,
  SCAN_BATCH: 40,
  SCAN_BATCH_GAP_MS: 60,
};

/**
 * 组合「单请求超时」和「整体死线」：任一触发即 abort。
 * AbortSignal.any 在 Node 20+ / 现代浏览器都有；老环境退化成只看自己的超时。
 */
export function deadlineSignal(ms, outer) {
  const own = AbortSignal.timeout(Math.max(1, ms));
  if (!outer) return own;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([own, outer]) : own;
}

/**
 * 一次浏览的总闸门：所有探测轮次、所有在飞请求共享同一个 controller。
 * 到点统一 abort，已经回来的片照常入库出画。
 */
export function makeDeadline(ms) {
  const controller = new AbortController();
  const start = Date.now();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    signal: controller.signal,
    left: () => Math.max(0, ms - (Date.now() - start)),
    aborted: () => controller.signal.aborted,
    close: () => clearTimeout(timer),
  };
}
