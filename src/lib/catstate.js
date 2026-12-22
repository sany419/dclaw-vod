/**
 * 分类状态（禁用 / 停用采集）的公共判定。
 *
 * 「禁用分类」和「停用采集」是两件事：
 *   - 禁用分类（disabled=1）：前台彻底看不到这个分类及它下面的影片（分类入口、列表、首页、搜索都不出现），
 *     库里的数据和采集都不动，随时能启用回来。
 *   - 停用采集（collect_off=1）：只是不再往这个分类写新影片，已有内容照常展示。
 * 两者都沿 parent_id 向下继承：停/禁主分类，等于整枝停/禁。
 */

/**
 * 已禁用的分类 id 列表（含被禁分类的全部子孙）。
 * 分类表很小（几十行），每次现算比维护缓存省心，改完立即生效。
 */
export function disabledCategoryIds(database) {
  let rows = [];
  try {
    rows = database.prepare('SELECT id, parent_id AS parentId, disabled FROM categories').all();
  } catch {
    return [];
  }
  const kids = new Map();
  for (const r of rows) {
    if (r.parentId == null) continue;
    if (!kids.has(r.parentId)) kids.set(r.parentId, []);
    kids.get(r.parentId).push(r.id);
  }
  const out = new Set();
  for (const r of rows) {
    if (!Number(r.disabled)) continue;
    const stack = [r.id];
    while (stack.length) {
      const id = stack.pop();
      if (out.has(id)) continue;
      out.add(id);
      for (const k of kids.get(id) || []) stack.push(k);
    }
  }
  return [...out];
}

/**
 * 生成 SQL 片段与参数：` AND v.category_id NOT IN (?,?,…)`。
 * ids 为空时返回空串，调用方直接拼上去即可。
 */
export function hideDisabledSql(ids, column = 'v.category_id') {
  if (!ids || !ids.length) return { sql: '', params: [] };
  return {
    sql: ` AND ${column} NOT IN (${ids.map(() => '?').join(',')})`,
    params: [...ids],
  };
}

/**
 * 某个分类<b>及其全部子孙分类</b>的 id 列表（含自身，递归任意层级）。
 *
 * <p>为什么必须有它：采集入库时影片只挂到<b>最末级</b>分类上
 * （「电影 / 动作片」→ category_id = 动作片），顶级分类「电影」自己一条影片都没有。
 * 所以后台按分类筛选 / 统计 / 批量清理时，选「电影」必须展开成
 * 「电影 + 动作片 + 喜剧片 + …」，否则查到 0 条 ——
 * 这就是「只能选里面的子分类才清理得掉」的原因。
 *
 * <p>前台 `public.js` 的 resolveCategory 也是同样的口径（但它只下一层，
 * 这里的递归版对多级分类同样正确）。分类表只有几十行，每次现算即可。
 *
 * @returns {number[]} 分类 id 列表；rootId 非法或分类不存在时返回空数组
 */
export function categorySubtreeIds(database, rootId) {
  const id = Number.parseInt(rootId, 10);
  if (!Number.isFinite(id) || id <= 0) return [];
  let rows = [];
  try {
    rows = database.prepare('SELECT id, parent_id AS parentId FROM categories').all();
  } catch {
    return [];
  }
  if (!rows.some((r) => Number(r.id) === id)) return [];
  const kids = new Map();
  for (const r of rows) {
    if (r.parentId == null) continue;
    const p = Number(r.parentId);
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(Number(r.id));
  }
  const out = [];
  const seen = new Set();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue; // 防御：脏数据成环时不会死循环
    seen.add(cur);
    out.push(cur);
    for (const k of kids.get(cur) || []) stack.push(k);
  }
  return out;
}
