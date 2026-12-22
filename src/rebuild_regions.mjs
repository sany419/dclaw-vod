/**
 * 重建 video_areas 地区索引。
 *
 * 运行中的服务持有 SQLite 写锁，DDL/DML 都会 "database is locked"，
 * 所以必须在容器停止时执行：
 *
 *   docker stop dclaw-vod
 *   docker cp rebuild_regions.mjs dclaw-vod:/tmp/
 *   docker start dclaw-vod   # 容器停了无法 exec → 用 docker run 挂同一个数据卷执行
 *
 * 实际部署用 deploy_rebuild.sh 完成「停 → 执行 → 起」。
 */
import { DatabaseSync } from 'node:sqlite';
import { regionsOf, regionNames } from '../src/lib/regions.js';

const db = new DatabaseSync('/app/data/dclaw-vod.db');

const rows = db
  .prepare("SELECT id, area FROM videos WHERE area IS NOT NULL AND TRIM(area) <> ''")
  .all();

db.exec('DELETE FROM video_areas');
const ins = db.prepare('INSERT OR IGNORE INTO video_areas (video_id, area) VALUES (?, ?)');

let indexed = 0;
let noArea = 0;
const groups = new Map();

db.exec('BEGIN');
for (const r of rows) {
  const areas = regionsOf(r.area);
  if (!areas.length) {
    noArea += 1;
    continue;
  }
  indexed += 1;
  for (const a of areas) {
    ins.run(r.id, a);
    groups.set(a, (groups.get(a) || 0) + 1);
  }
}
db.exec('COMMIT');

console.log(`扫描 ${rows.length} 条，归类成功 ${indexed} 条，无可用地区 ${noArea} 条`);
console.log('分组分布：');
for (const [g, n] of [...groups.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${g.padEnd(12)} ${n}`);
}
const st = db.prepare('SELECT COUNT(*) c, COUNT(DISTINCT area) a FROM video_areas').get();
console.log(`索引表共 ${st.c} 行 / ${st.a} 种地区值`);

console.log('\n抽样核对（前 15 条）：');
for (const r of rows.slice(0, 15)) {
  const names = regionNames(r.area);
  console.log(
    `  原始=${JSON.stringify(r.area).padEnd(34)} → 标准=${(names.join('/') || '(空)').padEnd(28)} → 分组=${regionsOf(r.area).join('/') || '(空)'}`,
  );
}

db.close();
