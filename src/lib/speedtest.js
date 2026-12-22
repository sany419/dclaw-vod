/**
 * 采集源测速。
 *
 * 只记录每个源的响应时间（latency_ms）供参考，**绝不自动停用源**——
 * 源的启用/停用完全由用户手动控制（用户明确要求：系统不得自动判定停用）。
 */
export const SLOW_MS = 2500; // 响应时间超过它即视为不可用
export const TEST_TIMEOUT_MS = 8000;
/** 直链判定阈值：首字节低于它才算「快源」 */
export const FAST_MS = 800;

/**
 * 直链 = 拿回来就能直接丢给播放器的地址（.m3u8 / .mp4）。
 * 非直链一般是「云播」解析页（ryplayer.com、/?url=… 之类），
 * 需要网页播放器再解析一次，电视端和本站播放器都播不了。
 */
const DIRECT_RE = /^https?:\/\/[^\s#]+?\.(m3u8|mp4)(\?[^\s#]*)?$/i;
const PARSER_HINTS = ['ryplayer.com', '/?url=', 'jx.', 'parse', 'player.php', '?url=http'];

/** 从一条影片的 vod_play_url 里数出直链 / 总集数，以及直链线路 / 总线路 */
export function analyzePlayLinks(playUrl) {
  const field = String(playUrl || '');
  let direct = 0;
  let links = 0;
  let parser = false;
  let lines = 0; // 线路（vod_play_url 里用 $$$ 分隔的组）
  let directLines = 0; // 至少有一条直链地址的线路
  if (!field) return { direct, links, parser, lines, directLines };
  for (const group of field.split('$$$')) {
    let lineLinks = 0;
    let lineDirect = 0;
    for (const seg of group.split('#')) {
      const s = seg.trim();
      if (!s) continue;
      const i = s.indexOf('$');
      const u = (i >= 0 ? s.slice(i + 1) : s).trim();
      if (!u.startsWith('http')) continue;
      links += 1;
      lineLinks += 1;
      if (DIRECT_RE.test(u)) {
        direct += 1;
        lineDirect += 1;
      } else if (PARSER_HINTS.some((h) => u.includes(h))) parser = true;
    }
    if (lineLinks > 0) {
      lines += 1;
      if (lineDirect > 0) directLines += 1;
    }
  }
  return { direct, links, parser, lines, directLines };
}

/**
 * 取该源的播放地址样本，统计直链数量。
 * 只取第一页 20 条，够看比例了，不拖慢测速。
 */
export async function probeLinks(base, { timeoutMs = TEST_TIMEOUT_MS, sample = 20 } = {}) {
  try {
    const d = await fetchDetail(base, timeoutMs);
    if (d.ms < 0 || !d.json) return { direct: 0, links: 0, parser: false, lines: 0, directLines: 0, sampled: 0 };
    const r = sumLinks(d.json.list, sample);
    return { ...r, sampled: Array.isArray(d.json.list) ? d.json.list.length : 0 };
  } catch {
    return { direct: 0, links: 0, parser: false, lines: 0, directLines: 0, sampled: 0 };
  }
}

/** 建 sources 的测速 / 直链统计列 */
export function ensureLatencyColumn(database) {
  const cols = database.prepare('PRAGMA table_info(sources)').all();
  const has = (n) => cols.some((c) => c.name === n);
  if (!has('latency_ms')) database.exec('ALTER TABLE sources ADD COLUMN latency_ms INTEGER DEFAULT -1');
  // 集数口径：direct_count 为样本里的直链集数，link_total 为样本总集数
  if (!has('direct_count')) database.exec('ALTER TABLE sources ADD COLUMN direct_count INTEGER DEFAULT -1');
  if (!has('link_total')) database.exec('ALTER TABLE sources ADD COLUMN link_total INTEGER DEFAULT 0');
  // 线路口径（后台展示用的是这一组）：line_direct 为样本里的直链线路数，line_total 为样本总线路数
  if (!has('line_direct')) database.exec('ALTER TABLE sources ADD COLUMN line_direct INTEGER DEFAULT -1');
  if (!has('line_total')) database.exec('ALTER TABLE sources ADD COLUMN line_total INTEGER DEFAULT 0');
  return true;
}

/**
 * 拉一条源的详情页；顺便返回解析好的 JSON，供直链统计复用。
 */
async function fetchDetail(base, timeoutMs) {
  const t0 = Date.now();
  const u = new URL(base);
  u.searchParams.set('ac', 'detail');
  u.searchParams.set('pg', '1');
  const res = await fetch(u.toString(), {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json,text/plain,*/*' },
  });
  const cost = Date.now() - t0;
  if (!res.ok) return { ms: -1, json: null };
  const j = JSON.parse(await res.text());
  if (!j || typeof j !== 'object') return { ms: -1, json: null };
  return { ms: cost, json: j };
}

/** 把一批影片的播放地址汇总成直链统计 */
function sumLinks(list, sample = 20) {
  let direct = 0;
  let links = 0;
  let parser = false;
  let lines = 0;
  let directLines = 0;
  for (const it of (Array.isArray(list) ? list : []).slice(0, sample)) {
    const r = analyzePlayLinks(it?.vod_play_url);
    direct += r.direct;
    links += r.links;
    parser = parser || r.parser;
    lines += r.lines;
    directLines += r.directLines;
  }
  return { direct, links, parser, lines, directLines };
}

/**
 * 单个源测速：跑 rounds 次取最快的一次（偶发抖动不该误杀源）。
 *
 * 先用搜索接口（`ac=videolist&wd=测速`）测——它最轻。
 * 但很多源直接明文回「暂不支持搜索」，这时候不能判死刑：
 * 退回详情接口（`ac=detail`）再测一次，顺便就用这份数据算直链，省一次请求。
 *
 * 返回 { ms, ok, error, direct, links, parser }，ms 为 -1 表示真的连不上。
 */
export async function measureSource(src, { rounds = 2, timeoutMs = TEST_TIMEOUT_MS, withLinks = true } = {}) {
  // 兼容两种字段名：SELECT * 出来是 api_url，AS 别名出来是 apiUrl
  const base = src && (src.apiUrl || src.api_url);
  if (!base) {
    return {
      ms: -1, ok: false, error: '源地址为空',
      direct: 0, links: 0, parser: false, lines: 0, directLines: 0,
    };
  }
  let best = -1;
  let lastErr = '';
  for (let i = 0; i < rounds; i += 1) {
    const t0 = Date.now();
    try {
      const u = new URL(base);
      u.searchParams.set('ac', 'videolist');
      u.searchParams.set('wd', '测速');
      const res = await fetch(u.toString(), {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Accept: 'application/json,text/plain,*/*' },
      });
      const text = await res.text();
      const cost = Date.now() - t0;
      if (!res.ok) {
        lastErr = `HTTP ${res.status}`;
        continue;
      }
      try {
        const j = JSON.parse(text);
        if (!j || typeof j !== 'object') throw new Error('bad json');
      } catch {
        lastErr = '不支持关键词搜索';
        continue;
      }
      if (best < 0 || cost < best) best = cost;
    } catch (err) {
      lastErr = String(err && err.message ? err.message : err).slice(0, 40);
    }
  }

  const out = { ms: best, ok: best >= 0, error: lastErr, direct: 0, links: 0, parser: false, lines: 0, directLines: 0 };

  // 搜索测不出来 → 退回详情接口。能拿到详情就说明源是活的，只是不支持搜索。
  if (best < 0) {
    try {
      const d = await fetchDetail(base, timeoutMs);
      if (d.ms >= 0) {
        out.ms = d.ms;
        out.ok = true;
        out.error = '';
        out.viaDetail = true;
        if (withLinks && d.json) Object.assign(out, sumLinks(d.json.list));
        return out;
      }
    } catch {
      /* 详情也失败，维持不可用 */
    }
    return out;
  }

  // 能连上才值得花一次请求去看它的播放地址是不是直链
  if (withLinks) {
    const r = await probeLinks(base, { timeoutMs });
    out.direct = r.direct;
    out.links = r.links;
    out.parser = r.parser;
    out.lines = r.lines;
    out.directLines = r.directLines;
    out.sampled = r.sampled;
  }
  return out;
}

/** 直链情况的一句话描述（线路口径），后台列表直接显示这个 */
export function linkLabel(directLines, lineTotal, parser) {
  if (directLines == null || lineTotal == null || lineTotal <= 0) return { text: '未统计', cls: 'muted' };
  if (directLines <= 0) return { text: '仅云播 · 不入库', cls: 'err' };
  const pct = Math.round((directLines / lineTotal) * 100);
  if (pct >= 99) return { text: `直链线路 ${directLines}/${lineTotal}`, cls: 'ok' };
  return {
    text: `直链线路 ${directLines}/${lineTotal}（${pct}%）${parser ? ' · 含云播线路' : ''}`,
    cls: pct >= 50 ? 'ok' : 'warn',
  };
}

/**
 * 对所有启用源并发测速，并统计每个源的直链数量。
 * 无论 apply 与否都不会停用任何源（用户明确要求：启停只能手动）。
 * apply 只影响返回值里的 applied 字段，历史行为保留以兼容老调用。
 */
export async function runSpeedTest(database, { apply = false, thresholdMs = SLOW_MS } = {}) {
  ensureLatencyColumn(database);
  const sources = database
    .prepare('SELECT id, name, api_url AS apiUrl FROM sources WHERE enabled = 1 ORDER BY id')
    .all();

  // 必须小批量测：二三十个源一起打会互相抢带宽，测出来的是「拥堵后的时间」而不是源的真实速度，
  // 实测全并发会把所有源都测成超时，全被误杀。
  const CONCURRENCY = 4;
  const measured = new Array(sources.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(CONCURRENCY, sources.length)) }, async () => {
      while (cursor < sources.length) {
        const i = cursor;
        cursor += 1;
        const s = sources[i];
        measured[i] = { id: s.id, name: s.name, ...(await measureSource(s)) };
      }
    }),
  );

  const slow = measured.filter((m) => !m.ok || m.ms > thresholdMs);

  // 安全阀：如果多数源都连不上，那是本机/出口网络出问题，不是这些源不行。
  // 这时候照常停用会把一批好源一次性全废掉（踩过：一次抖动后 24 个源里 19 个被误停）。
  const down = measured.filter((m) => !m.ok).length;
  const netBroken = measured.length > 0 && down > measured.length / 2;
  if (apply && netBroken) {
    return {
      thresholdMs,
      checked: measured.length,
      slow: slow.map((m) => ({ id: m.id, name: m.name, ms: m.ms, error: m.error })),
      kept: [],
      applied: false,
      refused: `网络异常：${measured.length} 个源里有 ${down} 个连不上，已放弃本次停用（数据未改动）`,
    };
  }

  // 测速结果与直链统计始终落库：它们只是展示信息，从不影响源的启停，
  // 所以「预览测速」也写，用户点一次测速就能在列表里看到延迟和直链情况。
  // 唯一的例外是上面 netBroken 那种整体断网，写进去会把好源全标成不可用。
  if (!netBroken) {
    const setLatency = database.prepare(
      'UPDATE sources SET latency_ms = ?, direct_count = ?, link_total = ?, line_direct = ?, line_total = ? WHERE id = ?',
    );
    for (const m of measured) {
      setLatency.run(
        m.ok ? m.ms : -1,
        m.ok ? m.direct : -1,
        m.ok ? m.links : 0,
        m.ok ? (m.directLines ?? 0) : -1,
        m.ok ? (m.lines ?? 0) : 0,
        m.id,
      );
    }
  }

  return {
    thresholdMs,
    checked: measured.length,
    slow: slow.map((m) => ({ id: m.id, name: m.name, ms: m.ms, error: m.error })),
    kept: measured
      .filter((m) => m.ok && m.ms <= thresholdMs)
      .map((m) => ({
        id: m.id,
        name: m.name,
        ms: m.ms,
        direct: m.direct,
        links: m.links,
        directLines: m.directLines,
        lines: m.lines,
      })),
    applied: !!apply,
  };
}

/**
 * 采集 / 补采集时是否使用该源。
 * 系统不再按测速判定（用户要求：源的启用/排除只能手动控制），
 * 故恒为 true——只要源是启用状态就会被采集，慢源是否停用由用户自己决定。
 */
export function fastEnough(row, thresholdMs = SLOW_MS) {
  return true;
}
