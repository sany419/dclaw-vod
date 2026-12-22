import { getSetting, setSetting } from '../db/index.js';

/**
 * 固定主采集源。
 *
 * 需求：全站只认一个「速度最快的主采集源」，测一次速固定下来就长期复用；
 * 之后每次打开视频都不再测速、不再跨源搜索，只加载这个源，播放直接播主源，
 * 切换源完全由用户手动完成。
 *
 * 主源存在 settings.primary_source_id：
 *   - 有值且该源仍启用 → 直接返回（固定，不再随每次测速漂移）
 *   - 没固定过 / 固定源被停用 → 按已测速 latency_ms 升序挑最快的启用源
 *   - 全都没测过速 → 退化为第一个启用源（保证永远有一个可播的主源）
 */

export const PRIMARY_KEY = 'primary_source_id';

/** 内容合规：成人站点一律排除，不得成为主源，也不得出现在任何客户端的换源列表里 */
const BLOCKED_SOURCE_RE = /^AV-|AV-色|成人|伦理片|福利片|里番|无码|有码|18禁|情色/i;
export function blockedSource(name) {
  return BLOCKED_SOURCE_RE.test(String(name || ''));
}

function enabledSources(database) {
  let rows;
  try {
    rows = database
      .prepare(
        `SELECT s.id, s.name, s.latency_ms AS latencyMs, s.direct_count AS directCount,
                s.line_direct AS lineDirect, s.line_total AS lineTotal,
                (SELECT COUNT(*) FROM videos v WHERE v.source_id = s.id) AS videoCount
         FROM sources s WHERE s.enabled = 1 ORDER BY s.id ASC`,
      )
      .all();
  } catch {
    // 老库还没补测速列（ensureLatencyColumn 未跑）时也要能工作
    rows = database
      .prepare(
        `SELECT s.id, s.name, -1 AS latencyMs, -1 AS directCount, -1 AS lineDirect,
                0 AS lineTotal,
                (SELECT COUNT(*) FROM videos v WHERE v.source_id = s.id) AS videoCount
         FROM sources s WHERE s.enabled = 1 ORDER BY s.id ASC`,
      )
      .all();
  }
  return rows.filter((r) => !blockedSource(r.name));
}

const msOf = (r) => (Number.isFinite(r?.latencyMs) && r.latencyMs >= 0 ? r.latencyMs : Number.MAX_SAFE_INTEGER);

export function primarySource(database) {
  const rows = enabledSources(database);
  if (!rows.length) return null;
  const pinned = Number.parseInt(String(getSetting(PRIMARY_KEY, '') || '0'), 10);
  let hit = rows.find((r) => r.id === pinned);
  const fixed = !!hit;
  if (!hit) {
    // 有片 > 延迟低 > 库存大 > id 小：避免把「响应快但库是空的」源固定成主源
    hit = [...rows].sort(
      (a, b) =>
        (a.videoCount > 0 ? 0 : 1) - (b.videoCount > 0 ? 0 : 1) ||
        msOf(a) - msOf(b) ||
        (b.videoCount || 0) - (a.videoCount || 0) ||
        a.id - b.id,
    )[0];
  }
  return {
    id: hit.id,
    sourceId: hit.id,
    name: hit.name,
    latencyMs: Number.isFinite(hit.latencyMs) ? hit.latencyMs : -1,
    videoCount: hit.videoCount || 0,
    fixed,
  };
}

/** 给前台/客户端的精简主源信息（固定字段集，永不缺字段） */
export function publicPrimary(database) {
  const p = primarySource(database);
  return p
    ? { sourceId: p.id, name: p.name, latencyMs: p.latencyMs, fixed: p.fixed }
    : { sourceId: 0, name: '', latencyMs: -1, fixed: false };
}

export function setPrimarySource(id) {
  setSetting(PRIMARY_KEY, String(Number(id) || ''));
}

export function clearPrimarySource() {
  setSetting(PRIMARY_KEY, '');
}

/**
 * 一次性测速 → 选出最快且能直连的源 → 固定为主源。
 * 只在管理员显式点「测速并固定主源」时调用，播放链路绝不调用。
 */
export async function pickFastestPrimary(database, runSpeedTest) {
  const report = await runSpeedTest(database, { apply: false });
  const rows = enabledSources(database);
  const scored = rows
    .filter((r) => msOf(r) < Number.MAX_SAFE_INTEGER)
    .sort((a, b) => {
      // 有片 > 有直链 > 响应快 > 库存大：空库源再快也不能当主采集源
      const sa = a.videoCount > 0 ? 0 : 1;
      const sb = b.videoCount > 0 ? 0 : 1;
      const da = a.directCount > 0 || a.lineDirect > 0 ? 0 : 1;
      const db = b.directCount > 0 || b.lineDirect > 0 ? 0 : 1;
      return (
        sa - sb ||
        da - db ||
        msOf(a) - msOf(b) ||
        (b.videoCount || 0) - (a.videoCount || 0) ||
        a.id - b.id
      );
    });
  const best = scored[0] || rows[0] || null;
  if (best) setPrimarySource(best.id);
  return {
    primary: best
      ? { sourceId: best.id, name: best.name, latencyMs: msOf(best) < Number.MAX_SAFE_INTEGER ? best.latencyMs : -1, fixed: true }
      : null,
    candidates: rows.map((r) => ({
      id: r.id,
      name: r.name,
      ms: msOf(r) < Number.MAX_SAFE_INTEGER ? r.latencyMs : -1,
      directCount: r.directCount,
      lineDirect: r.lineDirect,
      lineTotal: r.lineTotal,
    })),
    checked: report.checked ?? 0,
    refused: report.refused || '',
  };
}
