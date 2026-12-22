/**
 * 文字海报生成器（v3 风格 1「标题」）。
 *
 * 用途：源站图床挂掉、同片其它源也没图、豆瓣还查不到时（短剧/新片/成人源尤其常见），
 * 列表里会出现一堆灰块。这里按片名生成一张「像样」的深色海报：片名撑满上半卡、
 * 左对齐、下方一道短色线、年份收在左下——和 App 端 PosterArt 的风格 1 完全一致。
 *
 * 观感原则（踩过坑，别再退回旧版）：
 *   - 一卡一重心，元素别堆满；旧的「渐变水印+首字+色条+居中片名」太满，像测试图；
 *   - 片名放左下/左对齐，不要居中（居中像错误提示）；
 *   - 底色是同色系极轻的纵向渐变，不要彩色斜向渐变；
 *   - 同一个片名永远同一张（色相由片名哈希决定），不随刷新变色。
 *
 * 纯字符串拼接，无第三方依赖；输出 300×420（2:3），约 1.5KB，可长缓存。
 */

const W = 300;
const H = 420;

/** XML 转义：片名里出现 & < > " ' 时不能直接把 SVG 弄坏 */
function esc(s) {
  return String(s == null ? '' : s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/** 稳定的字符串哈希（FNV-1a），只用来挑色相，不要求密码学强度 */
function hueOf(s) {
  let h = 2166136261;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 360;
}

/* ---------------------------------------------------------------- 折行与字号 */

/** 单字符宽度（em）：中文 1.0 / 西文 0.56 / 空格 0.30 */
function width(cp) {
  if (cp === 32) return 0.30;
  if (cp < 0x2e80) return 0.56;
  return 1.0;
}
function isLatin(cp) {
  return cp < 0x2e80;
}
function isDigit(cp) {
  return cp >= 0x30 && cp <= 0x39;
}
function isPunct(cp) {
  return '，。、；：？！）」』】》,.;:?!)]}'.indexOf(String.fromCodePoint(cp)) >= 0;
}
function measure(s, size) {
  let w = 0;
  for (const ch of s) w += width(ch.codePointAt(0)) * size;
  return w;
}
function lastCp(s) {
  if (!s) return 0;
  return Array.from(s).slice(-1)[0].codePointAt(0);
}

/**
 * 贪心折行，不设行数上限，返回完整行数组。
 * 规则：中文按 em 估宽；中文之间的空格当硬换行；数字串另起一行；
 * 标点不放行首；西文长词（≤12 字符）整体换行不硬拆。
 */
function layout(t, usable, size) {
  const cps = Array.from(String(t || ''));
  const out = [];
  let line = '';
  let cw = 0;
  let i = 0;
  const n = cps.length;
  while (i < n) {
    const ch = cps[i];
    const cp = ch.codePointAt(0);
    let forceBreak = false;
    if (line.length > 0) {
      const prev = lastCp(line);
      if (isDigit(cp) && !isDigit(prev)) forceBreak = true;
      if (isPunct(cp)) forceBreak = false;
    }
    // 中文字之间的空格：硬换行且不留在行内（否则「死神 千年血战篇」会折成「死神 千 / 年血战 / 篇」）
    if (cp === 32 && line.length > 0) {
      const prev = lastCp(line);
      const next = i + 1 < n ? cps[i + 1].codePointAt(0) : 0;
      if (next !== 0 && !isLatin(prev) && !isLatin(next)) {
        const cur = line.trim();
        if (cur) out.push(cur);
        line = '';
        cw = 0;
        i++;
        continue;
      }
    }
    const wch = width(cp) * size;
    if (forceBreak || (cw + wch > usable && line.length > 0)) {
      const cur = line;
      const sp = cur.lastIndexOf(' ');
      if (!forceBreak && sp > 0 && isLatin(cp) && cur.length - sp <= 12) {
        out.push(cur.substring(0, sp));
        line = cur.substring(sp + 1);
        cw = measure(line, size);
        line += ch;
        cw += wch;
      } else {
        out.push(cur);
        line = ch;
        cw = wch;
      }
    } else {
      line += ch;
      cw += wch;
    }
    i++;
  }
  if (line.length > 0) out.push(line);
  if (!out.length) out.push(String(t || ''));
  return out;
}

/** 避孤字：末行只剩一个字时，从上一行借一个下来（只处理中文，不改行数） */
function balance(arr, usable, size) {
  const a = arr.slice();
  const n = a.length;
  if (n < 2) return a;
  for (let g = 0; g < 3; g++) {
    const last = a[n - 1];
    const prev = a[n - 2];
    if (Array.from(last).length !== 1) break;
    const pc = Array.from(prev).length;
    if (pc < 3) break;
    const moved = Array.from(prev).slice(-1)[0];
    if (isLatin(moved.codePointAt(0))) break;
    const candidate = moved + last;
    if (measure(candidate, size) > usable) break;
    a[n - 2] = prev.substring(0, prev.length - moved.length);
    a[n - 1] = candidate;
  }
  return a;
}

/** 折行并压到 max 行以内，超出末行补「…」；未截断时做一次避孤字 */
function wrap(t, usable, size, max) {
  const all = layout(t, usable, size);
  const truncated = all.length > max;
  const keep = Math.min(all.length, max);
  const arr = all.slice(0, keep);
  if (truncated) {
    const s = arr[keep - 1];
    arr[keep - 1] = Array.from(s).length > 1 ? Array.from(s).slice(0, -1).join('') + '…' : s + '…';
  } else {
    return balance(arr, usable, size);
  }
  return arr;
}

/** 反解最大可用字号：线性扫描（wrap 对 size 不连续，不用二分） */
function fitSize(t, usable, maxH, maxLines, maxPx) {
  const step = Math.max(0.5, maxPx * 0.02);
  for (let s = maxPx; s > maxPx * 0.25; s -= step) {
    const lines = layout(t, usable, s);
    if (lines.length > maxLines) continue;
    if (lines.length * s * 1.18 + s * 0.30 > maxH) continue;
    let widest = 0;
    for (const ln of lines) widest = Math.max(widest, measure(ln, s));
    if (widest > usable) continue;
    return s;
  }
  return maxPx * 0.26;
}

/* ---------------------------------------------------------------- 主函数 */

/**
 * @param {string} title 片名
 * @param {string|number} [year] 年份（可选）
 * @param {string} [sub] 副标题（可选，拼在年份后）
 * @returns {Buffer} SVG
 */
export function posterSvg(title, year, sub) {
  const raw = String(title || '未知影片').trim() || '未知影片';
  const h = hueOf(raw);

  const p = Math.min(W, H) * 0.08; // 24
  const usable = W - p * 2; // 252
  const availH = H * 0.68; // 285.6
  const cap = Math.min(W, H) * 0.34; // 102

  // 短片名（≤4 字）优先单行：像「长生猫」「三体」折成「长生 / 猫」很难看。
  const flat = raw.replace(/ /g, '');
  const chars = Array.from(flat).length;
  let size;
  let lines;
  if (chars <= 4) {
    const one = fitSize(raw, usable, availH, 1, cap);
    if (one >= cap * 0.55) {
      size = one;
      lines = wrap(raw, usable, one, 1);
    } else {
      size = fitSize(raw, usable, availH, 2, cap);
      lines = wrap(raw, usable, size, 2);
    }
  } else {
    size = fitSize(raw, usable, availH, 3, cap);
    lines = wrap(raw, usable, size, 3);
  }

  const lh = size * 1.18;
  const bottom = H * (lines.length === 1 ? 0.560 : 0.615);
  let first = bottom - (lines.length - 1) * lh;
  const minTop = p + size * 0.86;
  if (first < minTop) first = minTop;

  // 片名：左对齐、粗体、极紧字距。SVG text 的 y 即基线，与 Android drawText 一致。
  const titleText = lines
    .map(
      (ln, i) =>
        `<text x="${p.toFixed(1)}" y="${(first + i * lh).toFixed(1)}" fill="#f8f9fb" ` +
        `font-size="${size.toFixed(1)}" font-weight="800" ` +
        `font-family="Microsoft YaHei,PingFang SC,Noto Sans CJK SC,sans-serif" ` +
        `letter-spacing="${(-size * 0.015).toFixed(2)}">${esc(ln)}</text>`,
    )
    .join('\n  ');

  // 下方短色线：跟随末行，夹在卡片内
  let yLine = first + (lines.length - 1) * lh + size * 0.44;
  yLine = Math.min(yLine, H - p - size * 0.72);
  const rw = (usable * 0.30).toFixed(1);
  const rh = Math.max(2, H * 0.0055).toFixed(2);

  // 年份 / 副标题：左下角小字、宽字距、半透明白
  const footText = [year ? String(year) : '', sub || ''].filter(Boolean).join(' · ');
  const yearSize = (Math.min(W, H) * 0.052).toFixed(1);
  const yearLs = (Math.min(W, H) * 0.010).toFixed(1);
  const foot = footText
    ? `<text x="${p.toFixed(1)}" y="${(H - p * 0.85).toFixed(1)}" fill="#ffffff" fill-opacity="0.52" ` +
      `font-size="${yearSize}" font-family="Microsoft YaHei,PingFang SC,sans-serif" ` +
      `letter-spacing="${yearLs}">${esc(footText)}</text>`
    : '';

  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420" viewBox="0 0 300 420">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="hsl(${h}, 16%, 14.5%)"/>
      <stop offset="1" stop-color="hsl(${h}, 22%, 4.8%)"/>
    </linearGradient>
    <linearGradient id="scrim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#000" stop-opacity="0"/>
      <stop offset="1" stop-color="#000" stop-opacity="0.72"/>
    </linearGradient>
  </defs>
  <rect width="300" height="420" fill="url(#bg)"/>
  <rect x="0" y="126" width="300" height="294" fill="url(#scrim)"/>
  ${titleText}
  <rect x="${p.toFixed(1)}" y="${yLine.toFixed(1)}" width="${rw}" height="${rh}" fill="hsl(${h}, 66%, 60%)" fill-opacity="0.95"/>
  ${foot}
</svg>`,
  );
}
