import { getDb } from './db/index.js';

/**
 * 后台维护调度器。
 *
 * 这里**没有定时采集**：分类取数已改为「浏览即实时」（/api/feed 按分类指定源 + 分类映射
 * 回源拉页并入库），所以不需要后台偷偷跑任务把片子囤起来。采集只在用户手动触发时发生：
 * 「采集 / 补历史 / 一键补库 / 按分类补库 / 子分类补库 / 播放页单片回源 / 搜索按需回源」。
 *
 * 数据库轻量维护（每 6 小时一轮）：
 *  - PRAGMA wal_checkpoint(TRUNCATE)：把 WAL 增量合并回主库并截断 WAL 文件，防止长期运行后
 *    WAL 无限增长（SQLite 默认 auto-checkpoint 只合并早期帧、文件不收缩）。比全量 VACUUM 安全
 *    ——不长时间持写锁，不会阻塞采集写入。
 *  - 每 4 轮（约 24h）做一次 PRAGMA optimize：更新统计信息，让 SQLite 选中更好的查询计划。
 * 说明：未做全量 VACUUM。VACUUM 会长时间持写锁重建库文件，大库可能十几秒甚至更久，
 * 会顶掉 busy_timeout(5s) 内的采集写入导致回滚；如需彻底瘦身可在运维窗口手动执行。
 */
let maintainCount = 0;
async function dbMaintain(log) {
  try {
    const database = getDb();
    maintainCount += 1;
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    if (maintainCount % 4 === 0) {
      database.exec('PRAGMA optimize');
      log?.info?.('定时维护：wal_checkpoint + optimize 完成');
    }
  } catch (err) {
    log?.warn?.('定时维护失败：' + err.message);
  }
}

/** 启动后台维护：每 6 小时一轮 checkpoint / optimize */
export function startScheduler(log) {
  const logger = log ?? console;
  setInterval(() => dbMaintain(logger).catch(() => {}), 6 * 3600 * 1000);
  logger.info?.('后台维护已启动（每 6 小时 WAL checkpoint / optimize）——定时采集已取消，取数改为浏览即实时');
}
