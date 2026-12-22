/**
 * 全站时间统一成北京时间（UTC+8），不再依赖容器 /etc/localtime 或 TZ 环境变量。
 *
 * 之前出现过一次：容器时区配置被重置后，SQLite 的 datetime('now','localtime')
 * 退回 UTC，页面/后台显示的时间比北京时间整整早 8 小时。这里在进程最早期
 * 固定 process.env.TZ，并且对外输出的时间戳本身就带 +08:00，
 * 即使运行环境连 TZ 都没生效，显示出来的也仍是北京时间。
 */
export const TZ = 'Asia/Shanghai';
if (process.env.TZ !== TZ) process.env.TZ = TZ;

const OFFSET_MS = 8 * 60 * 60 * 1000;

/** 'YYYY-MM-DD HH:mm:ss'（北京时间），用于人读的场景 */
export function localStamp(d = new Date()) {
  return new Date(d.getTime() + OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

/** 'YYYY-MM-DDTHH:mm:ss+08:00'（北京时间 ISO），前端 new Date() 可正确解析 */
export function localIso(d = new Date()) {
  return localStamp(d).replace(' ', 'T') + '+08:00';
}
