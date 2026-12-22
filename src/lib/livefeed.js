/**
 * 实时取数（浏览即回源）统一管线 —— 一套逻辑到底，网络版 / 网页版 / 局域网版共用。
 *
 * 【唯一规则，对全部分类一视同仁，主/子、内置/自定义无任何分支】
 *   分类行 → 指定采集源（categories.source_ids）
 *          → 手动分类映射（sources.category_map，key = 源站真实 type_id，value = 本站分类 id）
 *          → 源站 ac=videolist&t=<type_id>&pg=<page>
 *
 * 候选源集合一次确定，之后只按「有没有映射」筛选：
 *   ① 分类行【指定了】采集源 → 只在这些源里反查；指定的源被删/停用/一个都没映射 → 返回空，
 *      绝不回退主源、绝不退化全站最新。（对齐网络版 CmsRepo.sourcesFor 非空分支）
 *   ② 分类行【没指定】→ 默认源集合 = 固定主源单个（对齐网络版 videos() 浏览态：
 *      Sources.primary(c)，仅「聚合」模式才取前 4 源；网页/局域网列表是单源浏览态）。
 *   ③ 任何来源的候选源都统一过 blockedSource 合规过滤，指定源也不例外。
 *
 * 硬约束：
 *   - 不做名称猜测 / 模糊包含 / 自动建类 / 全站最新兜底；
 *   - 不区分内置 / 自定义、主分类 / 子分类；以后新增任何分类都不用改这里的代码，
 *     只要在后台把「指定采集源 + 分类映射」配好。
 */
import { categorySubtreeIds, disabledCategoryIds } from './catstate.js';
import { primarySource, blockedSource } from './primary.js';
import { TIMING, deadlineSignal } from './timing.js';

// 超时 / 并发全部来自唯一真源 lib/timing.js，别在这里另写数字
const { REQ_TIMEOUT_MS, MAX_CONCURRENT, MAX_TARGETS, FEED_PAGE_BUDGET_MS } = TIMING;

/**
 * 每个 (源, 栏目) 组合一次拉几条：把一屏 size 摊给所有命中组合，且不低于 4 条。
 * 路由侧要按同一个数算「本地已覆盖到源站第几页」，所以导出共用，别各写一份。
 */
export function feedPerSize(size, targetCount) {
  const n = Math.max(1, Number(targetCount) || 1);
  return Math.max(4, Math.ceil((Number(size) || 24) / n));
}

/** 分类行的「指定采集源」：JSON 数组；空 = 不指定（跟随固定主源） */
export function parseSourceIds(raw) {
  try {
    const a = JSON.parse(String(raw || '[]'));
    if (!Array.isArray(a)) return [];
    return [...new Set(a.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  } catch {
    return [];
  }
}

/** 后台写入前的规整：只留正整数 id，序列化成稳定的 JSON 数组字符串 */
export function serializeSourceIds(value) {
  const a = Array.isArray(value) ? value : [];
  return JSON.stringify([...new Set(a.map(Number).filter((n) => Number.isFinite(n) && n > 0))]);
}

/** slug 或 id → 分类行 */
export function findCategory(database, raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  const asId = Number.parseInt(v, 10);
  const row = Number.isFinite(asId) && String(asId) === v
    ? database.prepare('SELECT * FROM categories WHERE id = ?').get(asId)
    : database.prepare('SELECT * FROM categories WHERE slug = ?').get(v);
  return row || null;
}

/**
 * 一个分类允许「实时取数」的 (源, type_id, 目标分类 id) 三元组列表。
 * 返回空数组就是「保持空」——调用方不得回填全站最新。
 *
 * 子分类：本分类的整棵子树都算进来，所以「电影」也能显示配到「动作片」的源站栏目
 * （同一条规则，不因主/子分类分叉）。分类映射反查：category_map 存的就是
 * { 源站 type_id: 本站分类 id }，按 value 反查 key 即拿到真实 type_id，不猜名字。
 */
export function feedTargets(database, categoryRow) {
  if (!categoryRow) return [];
  const disabled = new Set(disabledCategoryIds(database));
  if (disabled.has(Number(categoryRow.id))) return [];

  const catIds = new Set(categorySubtreeIds(database, categoryRow.id));
  for (const id of catIds) if (disabled.has(id)) catIds.delete(id);
  if (!catIds.size) return [];

  const candidates = candidateSources(database, categoryRow);
  if (!candidates.length) return [];

  const out = [];
  const seen = new Set();
  for (const source of candidates) {
    let map = null;
    try {
      map = JSON.parse(source.category_map || '{}');
    } catch {
      map = null;
    }
    if (!map || typeof map !== 'object') continue;
    for (const [tid, cid] of Object.entries(map)) {
      const catId = Number(cid);
      if (!Number.isFinite(catId) || !catIds.has(catId)) continue;
      // 只认源站真实 type_id（后台映射 UI 存的就是数字 type_id）。
      // 老数据里按「分类名」配的字符串 key 无法还原成 type_id，不猜测、直接跳过。
      const t = String(tid).trim();
      const typeId = Number.parseInt(t, 10);
      if (!Number.isFinite(typeId) || typeId <= 0 || String(typeId) !== t) continue;
      const key = `${source.id}:${typeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ source, typeId, categoryId: catId });
      if (out.length >= MAX_TARGETS) return out;
    }
  }
  return out;
}

/**
 * 分类可用的候选采集源（关键词补采与映射取数共用同一个集合，口径不分叉）：
 *   ① 分类行【指定了】采集源 → 只在这些源里找；被删/停用 → 空，绝不回退主源；
 *   ② 没指定 → 固定主源单个；
 *   ③ 两种来源统一过 blockedSource 合规过滤。
 */
export function candidateSources(database, categoryRow) {
  if (!categoryRow) return [];
  const pinned = parseSourceIds(categoryRow.source_ids);
  const all = database
    .prepare("SELECT * FROM sources WHERE enabled = 1 AND type = 'apple_cms' ORDER BY id")
    .all();
  let candidates;
  if (pinned.length) {
    const pin = new Set(pinned);
    candidates = all.filter((s) => pin.has(Number(s.id)));
  } else {
    const primary = primarySource(database);
    candidates = primary ? all.filter((s) => Number(s.id) === Number(primary.id)) : [];
  }
  return candidates.filter((s) => !blockedSource(s.name));
}

/**
 * 单 (源, 栏目, 页码) 组合拉一页。导出给 /feed/scan 深采路由复用，避免另写一份取数逻辑。
 * opts.signal：一次浏览的总死线，到点连同其它在飞请求一起 abort（对齐 LibreTV 的单源总死线）。
 */
export async function pullOne(target, page, size, opts = {}) {
  const url = new URL(target.source.api_url);
  url.searchParams.set('ac', 'videolist');
  // 每个目标可以有自己的起始页：本地这个源已经采过前 N 页时直接从 N+1 页拉，
  // 不再重复拉第 1 页（那页的片必然已在本地，会被去重全丢 → 误判成「源站没货」）。
  const pg = Number(target.page) > 0 ? Number(target.page) : page;
  url.searchParams.set('pg', String(pg));
  url.searchParams.set('t', String(target.typeId));
  url.searchParams.set('pagesize', String(Math.min(60, Math.max(1, size))));
  const res = await fetch(url.toString(), {
    signal: deadlineSignal(REQ_TIMEOUT_MS, opts.signal),
    headers: { Accept: 'application/json,text/plain,*/*' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const payload = JSON.parse(await res.text());
  const list = Array.isArray(payload?.list) ? payload.list : [];
  const pageCount = Number(payload?.pagecount) || 0;
  return list.map((item) => ({ ...target, item, pageCount }));
}

/**
 * 并发受限地拉一页；单个源失败不影响其它源，结果按 targets 顺序稳定合并。
 * 组合多时把每组的 pagesize 摊薄，控制单页总量又让每组都参与、都不漏片。
 * 加总时间预算：慢源/超时源到点即放弃，返回已完成部分（不判死，交给空页闸）。
 */
export async function pullFeedPage(targets, page, size, opts = {}) {
  if (!targets.length) return { rows: [], pageCount: 0, failures: [], timedOut: false, per: size };
  const per = feedPerSize(size, targets.length);
  const results = new Array(targets.length);
  const failures = [];
  let cursor = 0;
  const signal = opts.signal;
  // 外部给了总死线剩余时间就取较小值，绝不比外层活得久（修掉「内层 12s / 外层 6s」打架）
  const budgetMs = Math.max(1, Math.min(FEED_PAGE_BUDGET_MS, opts.budgetMs ?? FEED_PAGE_BUDGET_MS));
  const workers = Array.from({ length: Math.min(MAX_CONCURRENT, targets.length) }, async () => {
    for (;;) {
      if (signal?.aborted) return;
      const i = cursor++;
      if (i >= targets.length) return;
      try {
        results[i] = await pullOne(targets[i], page, per, { signal });
      } catch (e) {
        results[i] = [];
        failures.push(`${targets[i].source.name}#${targets[i].typeId}: ${e.message}`);
      }
    }
  });
  let timedOut = false;
  await Promise.race([
    Promise.all(workers),
    new Promise((resolve) => {
      const t = setTimeout(() => { timedOut = true; resolve(); }, budgetMs);
      if (typeof t.unref === 'function') t.unref();
      // 总死线一到，所有在飞请求一起 abort，立刻结束本轮而不是继续等
      if (signal) {
        signal.addEventListener('abort', () => {
          clearTimeout(t);
          timedOut = true;
          resolve();
        }, { once: true });
      }
    }),
  ]);

  const rows = [];
  let pageCount = 0;
  for (const part of results) {
    if (!part) continue; // 超时还没拉完的组合当作空页，不判死
    rows.push(...part);
    for (const r of part) pageCount = Math.max(pageCount, r.pageCount);
  }
  return { rows, pageCount, failures, timedOut, per };
}

/* ═══════════════════════════════════════════════════════════════════════
 * 关键词补采（跨源搜索兜底）
 *
 * 为什么需要：分类映射只能拿到「源站某个栏目」里的片，而源站栏目总数是硬上限
 * （实测「灾难片」栏目在 8 个源里只有 2 个存在，两者 total 都是 13 且内容镜像）。
 * 用户要的是「这个分类还能往下滚」，那就只能换一种取数方式：拿分类名当关键词，
 * 走源站搜索接口 ac=videolist&wd=，跨源把片名匹配的片子捞回来。
 *
 * 噪声与口径（实测 8 源 wd=灾难）：
 *   - 返回里混着「电影解说」「日本动漫」「欧美剧」「综艺」，直接入库会把分类搞脏；
 *   - 所以每条都要过两道闸：① 片名必须含关键词；② 源站栏目类型必须是「电影正片」。
 *     栏目类型靠 ac=list 的 type_id → type_name 反查，不猜、不看片名语义。
 *   - 拿不到栏目树的源（ac=list 超时/被墙）**不参与补采**，宁可少补也不脏库。
 *
 * 触发时机：只有「分类映射的栏目已经翻到底」之后才补，前几屏永远是干净的映射结果。
 * 入库：只新建、不覆盖（onlyNew），免得把已经归到别的分类的片子抢过来。
 * ═══════════════════════════════════════════════════════════════════════ */

/** 分类名里的泛化词：'灾难片' → '灾难'，'动作片' → '动作' */
const NAME_TAIL_RE = /(片|剧|电影|电视剧|动漫|动画|综艺|纪录片|记录片|视频|专区|频道)$/;

/** 泛到没有检索价值、不该拿来搜的分类名（主分类聚合用，补采会捞进一大堆无关片） */
const GENERIC_NAMES = new Set([
  '电影', '电视剧', '连续剧', '动漫', '动画', '综艺', '纪录片', '记录片',
  '全部', '体育', '赛事', '短剧', '伦理', '福利', '其他', '最新', '推荐',
]);

/**
 * 内容合规：成人分类绝不做关键词补采。
 * 补采会拿着分类名去**正常采集源**搜索，等于把成人词打到公开源上；
 * 就算结果被栏目类型闸挡掉也绝不能发起。分类自身名 + 父分类名一起判。
 */
const ADULT_CAT_RE =
  /成人|伦理|福利|写真|三级|里番|无码|有码|18禁|情色|性爱|偷拍|自拍|调教|女同|男同|sm|cosplay|主播|🔞|门事件|糖心|swag|av/i;

/** 内置同义词：分类核心词 → 更好搜、更贴题的检索词（没有就只用核心词本身） */
const SYNONYMS = {
  灾难: ['末日', '海啸', '地震', '飓风', '龙卷风', '火山', '洪水', '陨石', '末世', '天崩地裂'],
  科幻: ['星际', '太空', '宇宙', '外星', '未来世界'],
  战争: ['战役', '二战', '抗战', '战火'],
  武侠: ['江湖', '侠客', '剑客', '武林'],
  犯罪: ['黑帮', '缉毒', '悬案', '罪案'],
  恐怖: ['惊悚', '恶灵', '怨灵', '诅咒'],
  悬疑: ['谜案', '疑云', '推理', '真相'],
  冒险: ['探险', '寻宝', '秘境'],
  爱情: ['恋恋', '初恋', '暗恋'],
  喜剧: ['爆笑', '搞笑', '囧'],
  动作: ['激战', '硬汉', '特工'],
};

/** 一条关键词最多展开成几个词（每个词每轮打一次请求，别爆量） */
const MAX_WORDS = 6;

export function parseKeywords(raw) {
  const out = [];
  const seen = new Set();
  for (const part of String(raw || '').split(/[,，、;；\s]+/)) {
    const w = part.trim();
    if (w.length < 2 || w.length > 12) continue;
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= MAX_WORDS) break;
  }
  return out;
}

/** 分类名 → 检索词表：核心词排在第一位，后面跟内置同义词 */
function autoKeywords(categoryRow, parentName) {
  const name = String(categoryRow?.name || '').trim();
  const core = name.replace(NAME_TAIL_RE, '').trim();
  if (!core || GENERIC_NAMES.has(core) || GENERIC_NAMES.has(name)) return [];
  // 自动补采只对「电影」主分类下的子分类开：源站栏目类型闸只放电影正片，
  // 给剧集/动漫/短剧分类自动搜只会白跑请求（结果全被 type 闸挡掉），
  // 那些分类要补采就让用户在后台显式填词。
  if (!/电影|影片/.test(String(parentName || ''))) return [];
  // 核心词太短（1 个字，如「片」）没法搜，直接用原名
  const words = core.length >= 2 ? [core] : [name];
  for (const s of SYNONYMS[core] || []) {
    if (words.length >= MAX_WORDS) break;
    words.push(s);
  }
  return words;
}

/**
 * 分类的关键词补采计划。
 *   feed_keywords = '-'      → 关闭
 *   feed_keywords = '末日,海啸' → 用户自定义（任何分类都能用，不再限制父分类）
 *   feed_keywords 空          → 按分类名自动推导（仅「电影」下的子分类启用）
 * 返回 null 表示这个分类不做关键词补采。
 */
export function keywordPlan(database, categoryRow) {
  if (!categoryRow) return null;
  const disabled = new Set(disabledCategoryIds(database));
  if (disabled.has(Number(categoryRow.id))) return null;
  const raw = String(categoryRow.feed_keywords ?? '').trim();
  if (raw === '-') return null;
  // 父分类名要用来判两件事：是否「电影」下的子分类（自动启用），以及成人内容排除
  const pid = Number(categoryRow.parent_id);
  const parent = Number.isFinite(pid) && pid > 0
    ? database.prepare('SELECT name FROM categories WHERE id = ?').get(pid)
    : null;
  const parentName = String(parent?.name || '');
  if (ADULT_CAT_RE.test(String(categoryRow.name || '')) || ADULT_CAT_RE.test(parentName)) return null;
  let words;
  if (raw) {
    words = parseKeywords(raw);
    if (words.some((w) => ADULT_CAT_RE.test(w))) return null; // 手填的成人词同样不搜
  } else {
    words = autoKeywords(categoryRow, parentName);
  }
  if (!words.length) return null;
  const sources = candidateSources(database, categoryRow);
  if (!sources.length) return null;
  return { words, sources, categoryId: Number(categoryRow.id) };
}

/** 源站栏目树：type_id → type_name。缓存 30 分钟，补采每轮都要用，不能次次打源站 */
const TYPE_CACHE = new Map();
const { TYPE_TTL_MS, TREE_TIMEOUT_MS, FAIL_COOL_MS, KW_BATCH_BUDGET_MS } = TIMING;

/**
 * 慢源熔断：实测 8 个源里有源站搜索接口常年超时 / 403（豪华资源 wd 超时、无尽资源 403）。
 * 每轮都陪它们等满超时会把一次点击拖到 8 秒以上，所以失败一次就冷却 5 分钟。
 * 按「能力」分开记：同一个源的栏目树能拿、搜索却超时，不能让两边互相拖累。
 */
const FAIL_UNTIL = new Map();
const cooling = (key) => {
  const t = FAIL_UNTIL.get(key);
  if (!t) return false;
  if (t > Date.now()) return true;
  FAIL_UNTIL.delete(key);
  return false;
};
const markFail = (key) => FAIL_UNTIL.set(key, Date.now() + FAIL_COOL_MS);
const markOk = (key) => FAIL_UNTIL.delete(key);

export async function fetchTypeNames(source) {
  const id = Number(source.id);
  const coolKey = `${id}:list`;
  if (cooling(coolKey)) return new Map();
  const hit = TYPE_CACHE.get(id);
  if (hit && Date.now() - hit.at < TYPE_TTL_MS) return hit.types;

  const url = new URL(source.api_url);
  url.searchParams.set('ac', 'list');
  let payload = null;
  try {
    const res = await fetch(url.toString(), {
      signal: AbortSignal.timeout(TREE_TIMEOUT_MS),
      headers: { Accept: 'application/json,text/plain,*/*', 'User-Agent': 'Mozilla/5.0' },
    });
    if (res.ok) payload = JSON.parse(await res.text());
  } catch {
    payload = null;
  }
  const list = payload?.class || payload?.data?.class || payload?.list || [];
  const types = new Map();
  for (const c of Array.isArray(list) ? list : []) {
    const tid = Number(c?.type_id);
    const name = String(c?.type_name || '').trim();
    if (Number.isFinite(tid) && name) types.set(tid, name);
  }
  // 空结果不写缓存：源站只是这次抽风，下次还要再试；但要进冷却，别每轮都陪它等
  if (types.size) {
    TYPE_CACHE.set(id, { at: Date.now(), types });
    markOk(coolKey);
  } else {
    markFail(coolKey);
  }
  return types;
}

/** 栏目名黑名单：这些不是「一部电影正片」，补采时一律不收 */
const TYPE_BLOCK_RE =
  /(解说|预告|花絮|片段|剪辑|混剪|伦理|福利|写真|成人|情色|三级|里番|动漫|动画|漫画|综艺|短剧|微短|体育|足球|篮球|台球|网球|斯诺克|赛事|游戏|少儿|儿歌|资讯|头条|公告|音乐|演唱会)/;

/**
 * 栏目名是否属于「电影正片」。
 * 白名单口径：以「片」结尾（动作片/喜剧片/记录片/灾难片…），或就是「电影/影片/纪录片」。
 * 拿不到栏目名（源站栏目树取不到）→ 一律不收，宁缺勿脏。
 */
function isMovieType(name) {
  const n = String(name || '').trim();
  if (!n) return false;
  if (TYPE_BLOCK_RE.test(n)) return false;
  if (/(片|电影|影片|纪录片|记录片)$/.test(n)) return true;
  return false;
}

/** 单源单页关键词搜索 */
async function pullKeywordOne(source, word, page, size) {
  const url = new URL(source.api_url);
  url.searchParams.set('ac', 'videolist');
  url.searchParams.set('wd', word);
  url.searchParams.set('pg', String(Math.max(1, page)));
  url.searchParams.set('pagesize', String(Math.min(60, Math.max(1, size))));
  const res = await fetch(url.toString(), {
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
    headers: { Accept: 'application/json,text/plain,*/*', 'User-Agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const payload = JSON.parse(await res.text());
  const list = Array.isArray(payload?.list) ? payload.list : [];
  const pageCount = Number(payload?.pagecount) || 0;
  return { list, pageCount };
}

/**
 * 一轮关键词补采：每个源搜一个词、翻一页，返回已过闸的候选。
 *
 * cursor 形如 { [sourceId]: { w: 词下标, p: 页码 } }，由调用方持久化，
 * 用来保证「同一个分类反复滚」时逐页往后走，不会每次都重拉第 1 页。
 * 单个源失败只记账，不影响其它源；到 budgetMs 就把已完成的部分先交出去，
 * 剩下的源下一轮继续（游标已推进，不会漏）。
 */
export async function pullKeywordBatch(plan, cursor, size, budgetMs = KW_BATCH_BUDGET_MS) {
  const per = Math.max(8, Math.min(40, size));
  const words = plan.words;
  // 冷却中的源直接跳过：它们的搜索接口刚失败过，这轮就别再陪等
  const active = plan.sources.filter((s) => !cooling(`${s.id}:wd`));
  const results = new Array(active.length);
  const failures = [];
  let cursorChanged = false;
  let cursor0 = cursor && typeof cursor === 'object' ? { ...cursor } : {};

  let i = -1;
  const worker = async () => {
    for (;;) {
      const idx = ++i;
      if (idx >= active.length) return;
      const source = active[idx];
      const st = cursor0[source.id] || { w: 0, p: 1 };
      if (st.done) { results[idx] = { rows: [], done: true }; continue; }
      const word = words[Math.min(st.w || 0, words.length - 1)];
      try {
        const { list, pageCount } = await pullKeywordOne(source, word, st.p || 1, per);
        // 有些源不认 wd 参数，会「忽略搜索词、直接回全站最新」——返回整页却一条都不含
        // 搜索词。这种源参加补采只会白扫（本轮实测 48 条全被 title 闸挡掉），
        // 直接冷却 5 分钟，别每轮都陪它跑。
        const hit = list.filter((it) => String(it.vod_name || '').includes(word)).length;
        if (list.length >= 5 && hit === 0) {
          markFail(`${source.id}:wd`);
          // 这个源不认 wd，整条补采路对它都无效 → 本分类里直接判它「翻完」，
          // 否则游标停在同一页反复重试，done 永远不成立、末页一直 hasMore=true。
          cursor0 = { ...cursor0, [source.id]: { w: words.length, p: 1, done: true } };
          cursorChanged = true;
          results[idx] = { rows: [], error: 'wd_ignored' };
          failures.push(`${source.name}/${word}: 源站忽略搜索词`);
          continue;
        }
        markOk(`${source.id}:wd`);
        // 这个词翻到头 → 换下一个词、回到第 1 页；所有词都翻完 → 该源收工
        let nextW = st.w || 0;
        let nextP = (st.p || 1) + 1;
        let done = false;
        // 兜底上限：个别源不给 pagecount 又永远返回满页，翻到 50 页就当这个词到底，
        // 不然游标会无限往后跑。
        if (!list.length || (pageCount > 0 && (st.p || 1) >= pageCount) || (st.p || 1) >= 50) {
          nextW += 1;
          nextP = 1;
          if (nextW >= words.length) done = true;
        }
        results[idx] = {
          source,
          rows: list.map((item) => ({ source, item, categoryId: plan.categoryId, keyword: word })),
          done,
        };
        cursor0 = { ...cursor0, [source.id]: { w: nextW, p: nextP, done } };
        cursorChanged = true;
      } catch (e) {
        results[idx] = { rows: [], error: e.message };
        failures.push(`${source.name}/${word}: ${e.message}`);
        markFail(`${source.id}:wd`);
      }
    }
  };
  await Promise.race([
    Promise.all(Array.from({ length: Math.min(8, active.length) }, worker)),
    new Promise((resolve) => {
      const t = setTimeout(resolve, budgetMs);
      if (typeof t.unref === 'function') t.unref();
    }),
  ]);

  const rows = [];
  for (const part of results) if (part?.rows?.length) rows.push(...part.rows);
  // 所有源的所有检索词都翻到头：补采这条路彻底走完了，调用方应据此收口，
  // 否则「翻不动了」的页会一直返回 hasMore=true（前端滚动死循环）。
  const todo = plan.sources.length;
  const doneCount = plan.sources.filter((s) => cursor0[s.id]?.done).length;
  const done = todo > 0 && doneCount >= todo;
  return { rows, failures, cursor: cursor0, cursorChanged, per, done };
}

/**
 * 单条候选是否该收。返回 null 表示收，否则返回丢弃原因（便于日志排查）。
 * types 是「源站 type_id → type_name」映射。
 */
export function keywordVerdict(row, words, types) {
  const title = String(row.item?.vod_name || '').trim();
  if (!title) return 'no_title';
  if (!words.some((w) => title.includes(w))) return 'title_miss';
  if (/解说|预告|花絮/.test(title)) return 'title_extra';
  const typeId = Number(row.item?.type_id);
  const typeName = types.get(typeId) || '';
  if (!typeName) return 'no_type';
  if (!isMovieType(typeName)) return `type:${typeName}`;
  return null;
}

