/**
 * 地区归一 + 地区分组 + 地区索引。
 *
 * 源站的 area 字段是自由填写的字符串：同一个地区有多种写法
 * （「中国大陆」「大陆」「内地」「中国」），还有「英国,美国」「中国大陆 / 中国香港」
 * 这种合拍多值，甚至有被截断的残字（「加拿」「意」「法」）和纯英文写法
 * （「Philippines」「Syria」「USA」）。直接 LIKE '%中国%' 会把港台一起算进来，
 * 按「中国」筛出来的结果不准。
 *
 * 这里分三层处理：
 *
 *   splitRaw()   原始串 → 拆分后的地区片段（清零宽字符、统一分隔符、剥尾部英文）
 *   regionNames() 片段 → 归一后的标准国名（「大陆」→「中国大陆」、「Ru」→「俄罗斯」）
 *   regionsOf()  标准国名 → 分组大类（「英国」→「欧洲」）
 *
 * 最终 video_areas 索引表里存的是**分组大类**，筛选栏直接用；
 * 详情页要显示的原始国名走 regionNames()，不再把脏值直接印给用户。
 */

/** 别名 → 标准国名（可映射到多个，如「日韩」） */
const ALIAS = {
  // 中国大陆
  中国大陆: ['中国大陆'],
  中國大陸: ['中国大陆'],
  大陆: ['中国大陆'],
  内地: ['中国大陆'],
  中国: ['中国大陆'],
  中國: ['中国大陆'],
  国产: ['中国大陆'],
  国剧: ['中国大陆'],
  国产剧: ['中国大陆'],
  内地剧: ['中国大陆'],
  陆剧: ['中国大陆'],
  // 中国香港
  中国香港: ['中国香港'],
  中國香港: ['中国香港'],
  香港: ['中国香港'],
  港: ['中国香港'],
  港剧: ['中国香港'],
  香港剧: ['中国香港'],
  港台: ['中国香港', '中国台湾'],
  // 中国澳门
  中国澳门: ['中国澳门'],
  中國澳門: ['中国澳门'],
  澳门: ['中国澳门'],
  澳門: ['中国澳门'],
  // 中国台湾
  中国台湾: ['中国台湾'],
  中國台灣: ['中国台湾'],
  中国台灣: ['中国台湾'],
  台湾: ['中国台湾'],
  台灣: ['中国台湾'],
  台剧: ['中国台湾'],
  台湾剧: ['中国台湾'],
  // 日韩
  日本: ['日本'],
  日剧: ['日本'],
  日本剧: ['日本'],
  韩国: ['韩国'],
  韩剧: ['韩国'],
  韩国剧: ['韩国'],
  日韩: ['日本', '韩国'],
  // 美国
  美国: ['美国'],
  美剧: ['美国'],
  美国剧: ['美国'],
  美國: ['美国'],
};

/**
 * 原始写法 → 标准国名。
 * 覆盖三类：英文名、源站截断的残字、少数异体写法。
 */
const STANDARD = {
  // ── 英文名 ──
  Philippines: '菲律宾',
  India: '印度',
  Indonesia: '印度尼西亚',
  Thailand: '泰国',
  Vietnam: '越南',
  Malaysia: '马来西亚',
  Singapore: '新加坡',
  Myanmar: '缅甸',
  Cambodia: '柬埔寨',
  Laos: '老挝',
  Mongolia: '蒙古',
  'South Korea': '韩国',
  Korea: '韩国',
  Japan: '日本',
  China: '中国大陆',
  'Hong Kong': '中国香港',
  Taiwan: '中国台湾',
  Macau: '中国澳门',
  Syria: '叙利亚',
  Israel: '以色列',
  Turkey: '土耳其',
  Saudi: '沙特阿拉伯',
  'Saudi Arabia': '沙特阿拉伯',
  Dubai: '阿联酋',
  USA: '美国',
  America: '美国',
  UK: '英国',
  'United Kingdom': '英国',
  England: '英国',
  Scotland: '英国',
  Wales: '英国',
  France: '法国',
  Fr: '法国',
  Germany: '德国',
  Italy: '意大利',
  It: '意大利',
  Spain: '西班牙',
  Russia: '俄罗斯',
  Ru: '俄罗斯',
  Australia: '澳大利亚',
  Austria: '奥地利',
  Mexico: '墨西哥',
  Brazil: '巴西',
  Canada: '加拿大',
  Netherlands: '荷兰',
  Belgium: '比利时',
  Denmark: '丹麦',
  Sweden: '瑞典',
  Norway: '挪威',
  Poland: '波兰',
  Greece: '希腊',
  Portugal: '葡萄牙',
  Nigeria: '尼日利亚',
  Kenya: '肯尼亚',
  Egypt: '埃及',
  Morocco: '摩洛哥',
  Tunisia: '突尼斯',
  Senegal: '塞内加尔',
  SouthAfrica: '南非',
  'South Africa': '南非',
  Algeria: '阿尔及利亚',
  Libya: '利比亚',
  Yemen: '也门',
  Ethiopia: '埃塞俄比亚',
  Congo: '刚果',
  Qatar: '卡塔尔',
  Kuwait: '科威特',
  Lebanon: '黎巴嫩',
  Jordan: '约旦',
  Iraq: '伊拉克',
  Iran: '伊朗',
  Afghanistan: '阿富汗',
  Bahamas: '巴哈马',
  CostaRica: '哥斯达黎加',
  'Costa Rica': '哥斯达黎加',
  Liechtenstein: '列支敦士登',
  Greenland: '格陵兰',
  Georgia: '格鲁吉亚',
  Croatia: '克罗地亚',
  Serbia: '塞尔维亚',
  Slovakia: '斯洛伐克',
  Czech: '捷克',
  'Czech Republic': '捷克',
  Hungary: '匈牙利',
  Romania: '罗马尼亚',
  Bulgaria: '保加利亚',
  Ukraine: '乌克兰',
  Finland: '芬兰',
  Iceland: '冰岛',
  Switzerland: '瑞士',
  NewZealand: '新西兰',
  'New Zealand': '新西兰',
  Argentina: '阿根廷',
  Chile: '智利',
  Colombia: '哥伦比亚',
  Peru: '秘鲁',
  Venezuela: '委内瑞拉',
  Uruguay: '乌拉圭',
  Paraguay: '巴拉圭',
  Ecuador: '厄瓜多尔',
  Dominican: '多米尼加',
  Panama: '巴拿马',
  PuertoRico: '波多黎各',
  'Puerto Rico': '波多黎各',
  Cuba: '古巴',
  NorthKorea: '朝鲜',
  'North Korea': '朝鲜',
  Bangladesh: '孟加拉国',
  Pakistan: '巴基斯坦',
  SriLanka: '斯里兰卡',
  'Sri Lanka': '斯里兰卡',
  Nepal: '尼泊尔',
  UAE: '阿联酋',
  'United Arab Emirates': '阿联酋',

  // ── 源站截断的残字（area 字段被截到 1~3 个字）──
  加拿: '加拿大',
  意: '意大利',
  法: '法国',
  英: '英国',
  美: '美国',
  比: '比利时',
  比利: '比利时',
  沙: '沙特阿拉伯',
  沙特阿拉: '沙特阿拉伯',
  印地: '印度',
  科特: '科特迪瓦',
  厄: '厄瓜多尔',
  斯洛: '斯洛伐克',
  塞尔维: '塞尔维亚',
  克罗地: '克罗地亚',
  菲利兵: '菲律宾',
  中国大: '中国大陆',
  刚果: '刚果',
  阿鲁巴: '阿尔巴尼亚',
  乍得: '乍得',
  毛里塔尼亚: '毛里塔尼亚',
  巴哈马: '巴哈马',
  哥斯达黎加: '哥斯达黎加',
  列支敦士登: '列支敦士登',
  格陵兰: '格陵兰',
  格鲁吉亚: '格鲁吉亚',
  埃塞俄比亚: '埃塞俄比亚',
  利比亚: '利比亚',
  也门: '也门',
  阿富汗: '阿富汗',
  菲律宾语: '菲律宾',
};

/** 标准国名 → 分组（筛选栏用的大类） */
const GROUP = {
  // ── 欧洲：欧美除美国以外的都收进来 ──
  英国: '欧洲',
  英格兰: '欧洲',
  苏格兰: '欧洲',
  威尔士: '欧洲',
  北爱尔兰: '欧洲',
  爱尔兰: '欧洲',
  法国: '欧洲',
  德国: '欧洲',
  西班牙: '欧洲',
  意大利: '欧洲',
  俄罗斯: '欧洲',
  俄国: '欧洲',
  苏联: '欧洲',
  西德: '欧洲',
  东德: '欧洲',
  波兰: '欧洲',
  波蘭: '欧洲',
  丹麦: '欧洲',
  比利时: '欧洲',
  荷兰: '欧洲',
  瑞典: '欧洲',
  挪威: '欧洲',
  芬兰: '欧洲',
  冰岛: '欧洲',
  奥地利: '欧洲',
  瑞士: '欧洲',
  捷克: '欧洲',
  捷克斯洛伐克: '欧洲',
  匈牙利: '欧洲',
  葡萄牙: '欧洲',
  希腊: '欧洲',
  罗马尼亚: '欧洲',
  保加利亚: '欧洲',
  塞尔维亚: '欧洲',
  南斯拉夫: '欧洲',
  克罗地亚: '欧洲',
  斯洛伐克: '欧洲',
  斯洛文尼亚: '欧洲',
  乌克兰: '欧洲',
  白俄罗斯: '欧洲',
  立陶宛: '欧洲',
  拉脱维亚: '欧洲',
  爱沙尼亚: '欧洲',
  阿尔巴尼亚: '欧洲',
  摩尔多瓦: '欧洲',
  卢森堡: '欧洲',
  马耳他: '欧洲',
  塞浦路斯: '欧洲',
  摩纳哥: '欧洲',
  波黑: '欧洲',
  北马其顿: '欧洲',
  黑山: '欧洲',
  科特迪瓦: '欧洲',
  刚果: '欧洲',
  乍得: '欧洲',
  阿尔及利亚: '欧洲',
  毛里塔尼亚: '欧洲',
  巴哈马: '欧洲',
  哥斯达黎加: '欧洲',
  列支敦士登: '欧洲',
  格陵兰: '欧洲',
  埃塞俄比亚: '欧洲',
  利比亚: '欧洲',
  厄瓜多尔: '欧洲',

  // 西方其它国家 + 美洲 + 非洲（华语区习惯统称「欧美片」）
  加拿大: '欧洲',
  澳大利亚: '欧洲',
  澳洲: '欧洲',
  新西兰: '欧洲',
  墨西哥: '欧洲',
  阿根廷: '欧洲',
  巴西: '欧洲',
  智利: '欧洲',
  哥伦比亚: '欧洲',
  秘鲁: '欧洲',
  委内瑞拉: '欧洲',
  乌拉圭: '欧洲',
  巴拉圭: '欧洲',
  多米尼加: '欧洲',
  巴拿马: '欧洲',
  波多黎各: '欧洲',
  古巴: '欧洲',
  南非: '欧洲',
  埃及: '欧洲',
  摩洛哥: '欧洲',
  突尼斯: '欧洲',
  尼日利亚: '欧洲',
  塞内加尔: '欧洲',
  肯尼亚: '欧洲',
  欧美: '欧洲',
  欧美地区: '欧洲',
  欧美其他: '欧洲',
  欧美剧: '欧洲',
  西方: '欧洲',

  // ── 亚洲其它：除中日韩与中国地区以外的亚洲 ──
  印度: '亚洲其它',
  泰国: '亚洲其它',
  泰剧: '亚洲其它',
  菲律宾: '亚洲其它',
  越南: '亚洲其它',
  马来西亚: '亚洲其它',
  新加坡: '亚洲其它',
  印度尼西亚: '亚洲其它',
  印尼: '亚洲其它',
  缅甸: '亚洲其它',
  柬埔寨: '亚洲其它',
  老挝: '亚洲其它',
  孟加拉国: '亚洲其它',
  巴基斯坦: '亚洲其它',
  斯里兰卡: '亚洲其它',
  尼泊尔: '亚洲其它',
  蒙古: '亚洲其它',
  朝鲜: '亚洲其它',
  朝鲜民主主义人民共和国: '亚洲其它',
  土耳其: '亚洲其它',
  以色列: '亚洲其它',
  伊朗: '亚洲其它',
  伊拉克: '亚洲其它',
  叙利亚: '亚洲其它',
  黎巴嫩: '亚洲其它',
  约旦: '亚洲其它',
  沙特阿拉伯: '亚洲其它',
  沙特: '亚洲其它',
  阿联酋: '亚洲其它',
  卡塔尔: '亚洲其它',
  科威特: '亚洲其它',
  阿富汗: '亚洲其它',
  乌兹别克斯坦: '亚洲其它',
  哈萨克斯坦: '亚洲其它',
  吉尔吉斯斯坦: '亚洲其它',
  塔吉克斯坦: '亚洲其它',
  土库曼斯坦: '亚洲其它',
  格鲁吉亚: '亚洲其它',
  也门: '亚洲其它',
};

/** 筛选栏里分组的固定顺序（中国地区在前，欧美/亚洲在后） */
export const REGION_ORDER = [
  '中国大陆',
  '中国香港',
  '中国澳门',
  '中国台湾',
  '日本',
  '韩国',
  '美国',
  '欧洲',
  '亚洲其它',
];

/** 明确要丢掉的占位值 / 语言 / 说明文字 */
const DROP = new Set([
  '英语', '日语', '韩语', '泰语', '粤语', '国语', '普通话', '汉语', '汉语普通话', '中文', '外语',
  '印度语', '法语', '德语', '俄语', '意大利语', '西班牙语', '菲律宾语',
  '暂无简介', '未知', '其它', '其他', '不详', '待定', '无',
  '剧', '电影', '电视剧', '综艺', '动漫', '纪录片', '短片',
]);

/** 单个地区 → 分组名；不在表里的原样返回 */
export function regionGroup(name) {
  if (!name) return '';
  if (Object.prototype.hasOwnProperty.call(GROUP, name)) return GROUP[name];
  return name;
}

/** 两端多余的杂符号 */
const EDGE = /^[\s:：;；、|\/\\.,\-—_~"'“”‘’(){}\[\]【】]+|[\s:：;；、|\/\\.,\-—_~"'“”‘’(){}\[\]【】]+$/g;

/**
 * 把源站的原始 area 拆成若干个地区片段。
 * 「英国 / 美国」「英国,美国」「法国.美国.波兰」都能拆开；
 * 纯英文名（United States）不按空格拆，避免拆成两个没用的值。
 */
function splitRaw(raw) {
  let t = String(raw || '');
  // 零宽字符、不换行空格
  t = t.replace(/[\u200b-\u200f\ufeff\u00a0]/g, '');
  // 明确的分隔符统一成逗号
  t = t.replace(/[，,、|/\.;；·・\n\r\t]+/g, ',');
  // 含中文时空白也是分隔符（「中国香港 中国大陆」）
  if (/[\u4e00-\u9fa5]/.test(t)) t = t.replace(/\s+/g, ',');
  const out = [];
  for (const part of t.split(',')) {
    let name = part.trim().replace(EDGE, '');
    if (!name) continue;
    // 中文名后面粘着英文（「叙利亚Syria」「俄罗斯Ru」）→ 只留中文
    if (/[\u4e00-\u9fa5]/.test(name)) name = name.replace(/[A-Za-z]{2,}$/, '');
    name = name.trim().replace(EDGE, '');
    if (name) out.push(name);
  }
  return out;
}

/**
 * 原始 area → 归一后的标准国名列表（详情页显示用）。
 * 「中国大陆 / 中国香港」→ ['中国大陆', '中国香港']；丢占位值与语言名。
 */
export function regionNames(raw) {
  const out = [];
  for (const part of splitRaw(raw)) {
    if (DROP.has(part)) continue;
    // 「西班牙语」这类语言名直接丢
    if (/语$/.test(part) && !ALIAS[part] && !STANDARD[part]) continue;
    let names;
    if (Object.prototype.hasOwnProperty.call(ALIAS, part)) names = ALIAS[part];
    else if (Object.prototype.hasOwnProperty.call(STANDARD, part)) names = [STANDARD[part]];
    else names = [part];
    for (const n of names) {
      if (n && out.indexOf(n) < 0) out.push(n);
    }
  }
  return out;
}

/** 原始 area → 分组大类列表（索引 + 筛选用） */
export function regionsOf(raw) {
  const out = [];
  for (const name of regionNames(raw)) {
    const g = regionGroup(name);
    if (g && out.indexOf(g) < 0) out.push(g);
  }
  return out;
}

/** 单个地区值归一（旧链接里可能传「大陆」「内地」「法国」这类别名/旧国名） */
export function normalizeRegion(raw) {
  const list = regionsOf(raw);
  return list[0] || '';
}

/** 显示用的地区文本（多个用「 / 」连接；归一后为空则回落到原始值） */
export function regionText(raw) {
  const list = regionNames(raw);
  if (!list.length) {
    const t = String(raw || '').trim();
    return t && !DROP.has(t) ? t : '';
  }
  return list.join(' / ');
}

/** 单条影片的地区索引重建 */
export function syncAreas(database, videoId, area) {
  if (!videoId) return;
  try {
    database.prepare('DELETE FROM video_areas WHERE video_id = ?').run(videoId);
    const ins = database.prepare(
      'INSERT OR IGNORE INTO video_areas (video_id, area) VALUES (?, ?)',
    );
    for (const a of regionsOf(area)) ins.run(videoId, a);
  } catch {
    // 索引表还没建好时不能把采集流程带崩
  }
}
