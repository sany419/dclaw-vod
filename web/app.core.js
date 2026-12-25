'use strict';
  const $app = document.getElementById('app');
  const $siteName = document.getElementById('siteName');
  const $navCats = document.getElementById('navCats');
  const $themeBtn = document.getElementById('themeBtn');
  const $mainCol = document.querySelector('.main-col');

  /* ---------- 主题 ---------- */
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    // 按钮显示「点一下会变成什么」：现在是白天就画太阳，是夜晚就画月亮
    $themeBtn.textContent = t === 'dark' ? '☀' : '☾';
    const tc = document.getElementById('themeColor');
    if (tc) tc.setAttribute('content', t === 'dark' ? '#0B0B0D' : '#FBFAF7');
    localStorage.setItem('theme', t);
  }
  // 默认白天：纸感浅色是站点主视觉，夜晚只是可选
  applyTheme(localStorage.getItem('theme') || 'light');
  $themeBtn.onclick = () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  };

  /* ---------- 配色主题 ----------
     只覆盖 --accent / --accent2 两个强调色变量，明暗底色不受影响，
     所以白天/夜晚可以和任意配色组合。 */
  const ACCENTS = [
    { k: 'iqiyi', label: '爱奇艺', a: '#ff5a4d', b: '#ff8a3d' },
    { k: 'ocean', label: '深海蓝', a: '#3d8bff', b: '#38d6ff' },
    { k: 'forest', label: '森野绿', a: '#22c55e', b: '#8ee06a' },
    { k: 'violet', label: '紫罗兰', a: '#8b5cf6', b: '#e879f9' },
    { k: 'amber', label: '琥珀金', a: '#f59e0b', b: '#fcd34d' },
    { k: 'sakura', label: '樱粉', a: '#ec4899', b: '#fda4af' },
    { k: 'cyan', label: '青碧', a: '#06b6d4', b: '#67e8f9' },
    { k: 'mono', label: '素墨', a: '#64748b', b: '#94a3b8' },
  ];
  function applyAccent(k) {
    const t = ACCENTS.find((x) => x.k === k) || ACCENTS[0];
    const root = document.documentElement;
    root.style.setProperty('--accent', t.a);
    root.style.setProperty('--accent2', t.b);
    root.setAttribute('data-accent', t.k);
    localStorage.setItem('accent', t.k);
    const box = document.getElementById('swatches');
    if (box) {
      box.querySelectorAll('.swatch').forEach((el) => {
        el.classList.toggle('on', el.getAttribute('data-k') === t.k);
      });
    }
  }
  (function initAccent() {
    const box = document.getElementById('swatches');
    const pop = document.getElementById('accentPop');
    const btn = document.getElementById('accentBtn');
    if (!box) return;
    box.innerHTML = ACCENTS.map(
      (t) =>
        `<button class="swatch" data-k="${t.k}" title="${t.label}"><i style="background:linear-gradient(135deg,${t.a},${t.b})"></i><span>${t.label}</span></button>`,
    ).join('');
    box.onclick = (e) => {
      const b = e.target.closest('.swatch');
      if (!b) return;
      applyAccent(b.getAttribute('data-k'));
      pop.classList.remove('open');
    };
    if (btn) btn.onclick = (e) => (e.stopPropagation(), pop.classList.toggle('open'));
    document.addEventListener('click', (e) => {
      if (pop.classList.contains('open') && !pop.contains(e.target) && e.target !== btn)
        pop.classList.remove('open');
    });
    applyAccent(localStorage.getItem('accent') || 'iqiyi');
  })();


  /* ---------- API ----------
     直接请求后端，不做本地离线缓存：拿不到就照实报错，避免前台显示过期数据。 */
  const API_BASE = (window.__DC_API__ || '') + '/api';
  const FETCH_TIMEOUT = 15000; // 局域网易卡：播放时同源连接被视频分片占满，慢请求要给足时间

  // 顺手清掉旧版本留在本机的接口缓存（以前会把返回结果存 localStorage 兜底）
  try {
    Object.keys(localStorage)
      .filter((k) => k.indexOf('dc.cache.') === 0)
      .forEach((k) => localStorage.removeItem(k));
  } catch (e) {}

  /* ---------- 按需加载第三方播放库 ----------
     首页不再同步加载 hls.min.js / mpegts.js（合计 ~630KB），改到打开播放页/直播页时才动态注入，
     首屏 JS 体积从 ~700KB 降到 ~80KB。库带永久缓存，第一次看片后后续即秒开。 */
  const _libs = {};
  function loadScript(src) {
    if (_libs[src]) return _libs[src];
    _libs[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { delete _libs[src]; reject(new Error('load fail: ' + src)); };
      document.head.appendChild(s);
    });
    return _libs[src];
  }

  async function api(path, opt) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), (opt && opt.timeout) || FETCH_TIMEOUT) : null;
    // 稳定只读接口（站点/分类树/筛选候选/榜单/首页）允许浏览器/WebView 走 HTTP 缓存，
    // 重复进入页面不再重新拉取，省流量、提速；其余接口仍 no-store 保证实时。
    // ⚠️ path 不带 /api 前缀（API_BASE 已经含了）；旧正则写成 ^/(api\/site|...) 永远匹配不上，
    //    结果所有请求都走 no-store，稳定接口的缓存形同虚设。这里修正。
    const isStableGet = (!opt || !opt.method || opt.method === 'GET')
      && /^\/(site|categories|facets|rank|home)(\?|$)/.test(path);
    // /feed 首屏是本地快照（毫秒级、30 秒内不变）→ 短缓存；带 snap 的翻页 / 回源混合结果
    // 必须 no-store，否则游标被复用会串页、新片也被挡在 updated_at<=snap 之外。
    const isFirstFeed = /^\/feed\?/.test(path)
      && /[?&]page=1(&|$)/.test(path) && !/[?&]snap=/.test(path);
    const cacheMode = opt && opt.nocache ? 'no-store'
      : (isStableGet || isFirstFeed) ? 'default' : 'no-store';
    try {
      const r = await fetch(API_BASE + path, {
        cache: cacheMode,
        signal: ctrl ? ctrl.signal : undefined,
      });
      let j = null;
      try {
        j = await r.json();
      } catch (e) {
        j = null;
      }
      if (!r.ok || !j || !j.ok) {
        const err = new Error((j && j.error) || (r.ok ? '请求失败' : `HTTP ${r.status}`));
        err.status = r.status;
        throw err;
      }
      return j.data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* ---------- 工具 ---------- */

  /* 所有海报 / 剧照共用一套加载属性（以前 poster() 与播放页详情图各写一份、后者漏了
     decoding / fetchpriority，同源 6 个连接会被没加载完的图占满，把接口挤到队尾）。 */
  const IMG_ATTR = 'loading="lazy" decoding="async" fetchpriority="low"';
  const IMG_EAGER_ATTR = 'loading="eager" decoding="async" fetchpriority="auto"';
  const IMG_HERO_ATTR = 'loading="eager" decoding="async" fetchpriority="high"';

  /* 图片提前加载：原生 lazy 是「快到视口才加载」，滑动时会闪白块。
     用 rootMargin 300px 提前把 loading 切成 eager，海报在进入视口前就已解码完。
     借鉴 p-stream MediaCard 的做法；不支持 IntersectionObserver 的环境自动退回原生 lazy。 */
  const imgObserver = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.loading = 'eager';
          imgObserver.unobserve(e.target);
        }
      }, { rootMargin: '300px 0px' })
    : null;
  // 一处接管所有页面：首页 / 列表 / 收藏 / 播放页只要往 $app 插入节点，
  // 新增的懒加载图就自动进观察队列，不用每个渲染函数各写一遍。
  if (imgObserver && 'MutationObserver' in window) {
    new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'IMG' && n.loading === 'lazy') imgObserver.observe(n);
          else if (n.querySelectorAll) {
            n.querySelectorAll('img[loading="lazy"]').forEach((im) => imgObserver.observe(im));
          }
        }
      }
    }).observe($app, { childList: true, subtree: true });
  }

  /* 通用全屏：不依赖系统全屏 API（飞牛 APK 等 WebView 未实现 onShowCustomView，
     requestFullscreen 会静默失败）。直接用 CSS .fs-fixed 把播放器铺满视口。
     ⚠️ 不再锁横屏：早期版本进入全屏会强制 screen.orientation.lock('landscape')，
     手机一播放就被转成横屏，看着晃、还挡字幕。现已取消——屏幕方向完全交给系统，
     想要横屏用户自己转手机或开系统自动旋转。 */
  function enterFs(elm) {
    if (!elm) return;
    const ua = navigator.userAgent || '';
    const isIOS = /iPhone|iPad|iPod/i.test(ua);
    if (isIOS) {
      const v = elm.tagName === 'VIDEO' ? elm : elm.querySelector('video');
      if (v && v.webkitEnterFullscreen) {
        try { v.webkitEnterFullscreen(); } catch (e) {}
      }
      return;
    }
    elm.classList.add('fs-fixed');
    document.documentElement.classList.add('fs-on');
    // 尽量走系统全屏（若 WebView 支持，可隐藏浏览器 chrome）
    try {
      const fn = elm.requestFullscreen || elm.webkitRequestFullscreen || elm.msRequestFullscreen;
      if (fn) {
        const p = fn.call(elm);
        if (p && p.catch) p.catch(() => {}); // WebView/权限拒绝时静默降级为纯 CSS 全屏
      }
    } catch (e) {}
  }
  function exitFs(elm) {
    if (elm) elm.classList.remove('fs-fixed');
    document.documentElement.classList.remove('fs-on');
    // 退出全屏时顺手收起 ⋮ 子菜单与二级面板，避免下次进全屏还开着
    document.querySelectorAll('.pf-menu,.pf-panel').forEach((el) => { el.hidden = true; });
    const pfM = document.getElementById('pfMore');
    if (pfM) pfM.classList.remove('on');
    try { if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen(); } catch (e) {}
    try { if (document.webkitFullscreenElement && document.webkitExitFullscreen) document.webkitExitFullscreen(); } catch (e) {}
    try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
  }
  function toggleFs(elm) {
    if (!elm) return;
    if (elm.classList.contains('fs-fixed') || document.fullscreenElement || document.webkitFullscreenElement) exitFs(elm);
    else enterFs(elm);
  }
  // 浏览器原生全屏与 CSS .fs-fixed 双轨同步：
  // ① 用户点 <video controls> 自带全屏按钮时，浏览器只把 <video> 提升为全屏元素，
  //    右下角旋转按钮（video 的兄弟节点）不会被渲染，Chrome 还会忽略全屏 video 的 transform。
  //    这里接管为容器全屏：退出 video 全屏 → enterFs(容器)，自定义 UI 与旋转才能生效。
  // ② 用户按 ESC / 点原生控件退出全屏后，fullscreenElement 变空但 .fs-fixed 还在 →
  //    卡在"假全屏"回不去播放页，这里同步清掉。
  ['fullscreenchange', 'webkitfullscreenchange'].forEach((evt) =>
    document.addEventListener(evt, () => {
      const fe = document.fullscreenElement || document.webkitFullscreenElement;
      if (fe && fe.tagName === 'VIDEO') {
        const wrap = fe.parentElement;
        if (wrap && wrap.querySelector('.pf-orient') && !wrap.classList.contains('fs-fixed')) {
          // 原生 video 全屏会把 <video> 提升为顶层，旋转按钮（兄弟节点）被遮挡点不到，
          // 且 Chrome 忽略全屏 video 的 transform。退出原生全屏，转用项目的纯 CSS 全屏：
          // 按钮可点、旋转生效。退出靠下方 ESC 键监听（此时无原生全屏，浏览器不会自动退）。
          try { const p = document.exitFullscreen && document.exitFullscreen(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
          setTimeout(() => {
            if (wrap.querySelector('.pf-orient') && !wrap.classList.contains('fs-fixed')) {
              wrap.classList.add('fs-fixed');
              document.documentElement.classList.add('fs-on');
            }
          }, 80);
        }
        return;
      }
      if (fe) return; // 进入容器全屏，不动
      const fsEl = document.querySelector('.fs-fixed');
      if (fsEl) {
        fsEl.classList.remove('fs-fixed');
        document.documentElement.classList.remove('fs-on');
      }
    })
  );
  // 纯 CSS 全屏（无原生 fullscreenElement）时按 ESC 浏览器不会自动退出，这里手动清。
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' && e.keyCode !== 27) return;
    if (document.fullscreenElement || document.webkitFullscreenElement) return; // 原生全屏交给浏览器
    const fsEl = document.querySelector('.fs-fixed');
    if (fsEl) {
      e.preventDefault();
      fsEl.classList.remove('fs-fixed');
      document.documentElement.classList.remove('fs-on');
    }
  });

  /* ---------- 单用户自动同步 ---------- */
  const OWNER_DEVICE_ID = 'sanyi-owner';
  const OWNER_MIGRATED_KEY = 'dc.owner.migrated';

  /** 站点只有一位主人：所有浏览器默认使用同一个固定身份，无需输入同步码。 */
  function deviceId() {
    return OWNER_DEVICE_ID;
  }

  function ownerMigratedSources() {
    try {
      const list = JSON.parse(localStorage.getItem(OWNER_MIGRATED_KEY) || '[]');
      return new Set(Array.isArray(list) ? list : []);
    } catch (e) {
      return new Set();
    }
  }

  function markOwnerMigrated(source) {
    const set = ownerMigratedSources();
    set.add(source);
    try {
      localStorage.setItem(OWNER_MIGRATED_KEY, JSON.stringify([...set]));
    } catch (e) {}
  }

  function legacyOwnerSources() {
    const out = [];
    try {
      const legacy = localStorage.getItem('dc.dev') || '';
      if (legacy && legacy !== OWNER_DEVICE_ID) out.push(legacy);
      const manual = String(localStorage.getItem('dc.sync') || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 16);
      if (manual) out.push('pair-' + manual);
    } catch (e) {}
    return [...new Set(out)];
  }

  /**
   * 旧版本曾按浏览器生成随机设备号，短暂版本还提供过手动同步码。
   * 首次升级时把本浏览器旧身份下的观看记录与收藏搬到固定主人身份；成功后只迁移一次。
   */
  async function migrateLegacyOwnerSource(source) {
    const enc = encodeURIComponent(source);
    const owner = encodeURIComponent(OWNER_DEVICE_ID);
    const [historyResult, favoriteResult, ownerFavResult] = await Promise.all([
      api(`/history?device=${enc}&limit=200`),
      api(`/favorites?device=${enc}`),
      api(`/favorites/ids?device=${owner}`),
    ]);
    const historyItems = historyResult.items || [];
    const favoriteItems = favoriteResult.items || [];
    const ownerFavs = new Set((ownerFavResult.ids || []).map(Number));
    const writes = [];
    for (const item of historyItems) {
      const videoId = Number(item.videoId);
      if (!videoId) continue;
      writes.push(
        apiSend('/history', {
          deviceId: OWNER_DEVICE_ID,
          videoId,
          lineIndex: Number(item.lineIndex) || 0,
          episodeIndex: Number(item.episodeIndex) || 0,
          position: Number(item.position) || 0,
          duration: Number(item.duration) || 0,
        }),
      );
    }
    for (const item of favoriteItems) {
      const videoId = Number(item.videoId || item.id);
      if (!videoId || ownerFavs.has(videoId)) continue;
      writes.push(
        apiSend('/favorites', {
          deviceId: OWNER_DEVICE_ID,
          videoId,
          action: 'toggle',
        }),
      );
    }
    const settled = await Promise.allSettled(writes);
    if (settled.some((r) => r.status === 'rejected')) return false;
    markOwnerMigrated(source);
    return true;
  }

  let ownerSyncRun = null;
  function prepareOwnerSync() {
    const migrated = ownerMigratedSources();
    const pending = legacyOwnerSources().filter((source) => !migrated.has(source));
    if (!pending.length) return Promise.resolve(false);
    if (!ownerSyncRun) {
      ownerSyncRun = Promise.allSettled(pending.map(migrateLegacyOwnerSource))
        .then((results) => results.some((r) => r.status === 'fulfilled' && r.value))
        .finally(() => {
          ownerSyncRun = null;
        });
    }
    return ownerSyncRun;
  }

  /* ---------- 搜索记录 ---------- */
  const RECENT_SEARCH_KEY = 'dc.search.recent';
  const RECENT_SEARCH_MAX = 8;

  function recentSearches() {
    try {
      const list = JSON.parse(localStorage.getItem(RECENT_SEARCH_KEY) || '[]');
      if (!Array.isArray(list)) return [];
      const out = [];
      for (const item of list) {
        const q = String(item || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (q && !out.some((x) => x.toLocaleLowerCase() === q.toLocaleLowerCase())) out.push(q);
        if (out.length >= RECENT_SEARCH_MAX) break;
      }
      return out;
    } catch (e) {
      return [];
    }
  }

  function rememberSearch(raw) {
    const q = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!q) return '';
    const next = [
      q,
      ...recentSearches().filter((x) => x.toLocaleLowerCase() !== q.toLocaleLowerCase()),
    ].slice(0, RECENT_SEARCH_MAX);
    try {
      localStorage.setItem(RECENT_SEARCH_KEY, JSON.stringify(next));
    } catch (e) {}
    return q;
  }

  function clearRecentSearches() {
    try {
      localStorage.removeItem(RECENT_SEARCH_KEY);
    } catch (e) {}
  }

  /** 全站统一搜索入口：先记下关键词，再进入搜索页。 */
  function goSearch(raw) {
    const q = rememberSearch(raw);
    if (q) location.hash = '#/search?q=' + encodeURIComponent(q);
  }

  function apiSend(path, body, method) {
    return fetch(API_BASE + path, {
      method: method || 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
      .then((r) => r.json())
      .then((j) => {
        if (!j.ok) throw new Error(j.error || '请求失败');
        return j.data;
      });
  }
  function fmtPos(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const p = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(s % 60)}` : `${m}:${p(s % 60)}`;
  }
  /** 字节数 → MB/GB */
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    const u = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    let x = n;
    do {
      x /= 1024;
      i += 1;
    } while (x >= 1024 && i < u.length - 1);
    return x.toFixed(x < 10 ? 1 : 0) + ' ' + u[i];
  }

  /** 源站标题里夹着 HTML 实体（`&amp;` 之类），直接转义会显示成 `&amp;amp;`。
   *  这里先一次性解一层（单次替换，避免 `&amp;lt;` 被连环解码），再统一转义。 */
  function unesc(s) {
    return String(s == null ? '' : s).replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/g, (m, k) =>
      ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' }[k]),
    );
  }
  function esc(s) {
    return unesc(s).replace(/[&<>"]/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]),
    );
  }
  /** 逗号分隔的多值字段（标签 / 演员 / 导演）→ 数组；后端已按数组返回，这里兼容字符串 */
  function splitList(v) {
    if (!v) return [];
    if (Array.isArray(v)) return v.filter(Boolean);
    const raw = String(v).trim();
    if (!raw) return [];
    if (raw[0] === '[') {
      try {
        const a = JSON.parse(raw);
        if (Array.isArray(a)) return a.filter(Boolean);
      } catch (e) {}
    }
    return raw.split(/[,，、|/]+/).map((x) => x.trim()).filter(Boolean);
  }
  function poster(v, wide, priority) {
    // 16:9 横版卡片优先用横版背景图（backdrop），竖版场景仍优先竖版海报
    const p = wide ? v.backdrop || v.poster || '' : v.poster || v.backdrop || '';
    // 源站海报经常裂图/没有图：兜底去豆瓣按片名找一张（服务端代理，带 Referer）
    const fb = (
      '/api/poster?title=' + encodeURIComponent(String(v.title || '')) + (v.year ? '&year=' + v.year : '')
    ).replace(/'/g, '%27');
    // 两次都失败时把 img 标记置灰隐藏，露出底下的占位层（图标 + 片名），不会出现空白框
    const onerr = `if(!this.dataset.fb){this.dataset.fb=1;this.src='${fb}'}else{this.classList.add('img-dead')}`;
    // 图正常加载后隐藏占位层，避免加载中先闪一下片名
    const onok = `this.parentElement.classList.add('img-ok')`;
    const ph =
      `<div class="ph"><span class="ph-ico">🎬</span>` +
      `<span class="ph-name">${esc(String(v.title || ''))}</span></div>`;
    // 首屏焦点图优先加载；普通海报保持 low，不跟接口抢同源连接。
    const imgAttr = priority === 'high' ? IMG_HERO_ATTR : priority === 'eager' ? IMG_EAGER_ATTR : IMG_ATTR;
    if (p)
      return `${ph}<img src="${esc(p)}" ${imgAttr} onload="${onok}" onerror="${onerr}">`;
    return `${ph}<img src="${esc(fb)}" ${imgAttr} onload="${onok}" onerror="${onerr}">`;
  }
  function rate(v) {
    return v.rating ? `<div class="rate">${esc(v.rating)}</div>` : '';
  }
  function rem(v) {
    return v.remarks ? `<div class="tag">${esc(v.remarks)}</div>` : '';
  }
  function card(v) {
    const yearBadge = v.year ? `<div class="badge-year">${esc(v.year)}</div>` : '';
    const sub = [v.categoryName, v.area].filter(Boolean).map(esc).join(' · ');
    return `<a class="card" href="#/play/${v.id}">
      <div class="poster">${poster(v)}${yearBadge}${rate(v)}${rem(v)}</div>
      <div class="title" title="${esc(v.title)}">${esc(v.title)}</div>
      <div class="sub">${sub}</div>
    </a>`;
  }

  /** 继续观看卡片：带进度条和「看到第几集」 */
  function continueCard(h) {
    const ep = Number(h.episodeIndex) || 0;
    const pct = Math.max(2, Math.min(100, Number(h.percent) || 0));
    return `<a class="card cont" href="#/play/${h.videoId}">
      <div class="poster">${poster(h)}<div class="prog"><i style="width:${pct}%"></i></div></div>
      <div class="title">${esc(h.title)}</div>
      <div class="sub">看到第 ${ep + 1} 集 · ${esc(h.positionText || fmtPos(h.position))}</div>
    </a>`;
  }

  /** 按标题去重：多源采集的同名影片只保留一条（用于展示层，不影响播放选源） */  function dedupeByTitle(list) {
    const seen = new Set();
    const out = [];
    (list || []).forEach((v) => {
      const k = String(v.title || '').trim();
      if (!k || seen.has(k)) return;
      seen.add(k);
      out.push(v);
    });
    return out;
  }

  /* ---------- 站点信息 / 导航 ---------- */
  let SITE = null;
  /** 分类色点：同 slug 永远同色（FNV-1a 取色相），与服务端海报配色同一套算法 */
  function catHue(s) {
    let h = 0x811c9dc5;
    const t = String(s || '');
    for (let i = 0; i < t.length; i++) {
      h ^= t.charCodeAt(i);
      h = (h * 16777619) >>> 0;
    }
    return h % 360;
  }
  /**
   * 给一组分类分配互不相同的色相。
   * 直接 hash 会撞色（实测「电影/电视剧/纪录片」三个都落到同一个绿），
   * 所以从 12 个固定色相槽里挑：hash 决定起点，冲突就 +5 往后挪。
   * 5 与 12 互质 → 最多试 12 次必然拿到空槽；槽位唯一 → 颜色一定不同。
   * 起点只由 slug 决定，所以同一分类在刷新后颜色不变。
   */
  const HUE_SLOTS = [8, 30, 52, 88, 122, 156, 190, 214, 244, 272, 300, 332];
  function assignHues(keys) {
    const taken = new Set();
    const out = new Map();
    keys.forEach((k) => {
      let slot = catHue(k) % HUE_SLOTS.length;
      let guard = 0;
      while (guard++ < HUE_SLOTS.length && taken.has(slot)) {
        slot = (slot + 5) % HUE_SLOTS.length;
      }
      taken.add(slot);
      out.set(k, HUE_SLOTS[slot]);
    });
    return out;
  }
  /** 成人分类：名字里带 🔞 或 slug/名含 黄/av 的，弱化显示 */
  function isAdultCat(c) {
    const s = String((c && (c.name || '')) + ' ' + (c && (c.slug || ''))).toLowerCase();
    return s.indexOf('🔞') >= 0 || s.indexOf('黄') >= 0 || /(^|[^a-z])av/.test(s);
  }
  /** 导航栏：分类色点 + 分类名 + 影片数（数量来自 /categories，为 0 时不显示） */
  function renderNav() {
    const counts = new Map();
    (function walk(list) {
      (list || []).forEach((c) => {
        if (c.count != null) counts.set(String(c.slug || c.id), c.count);
        walk(c.children);
      });
    })(CATTREE);
    const cats = (SITE && SITE.categories) || [];
    const hues = assignHues(cats.map((c) => String(c.slug || c.id)));
    $navCats.innerHTML = cats
      .map((c) => {
        const key = String(c.slug || c.id);
        const n = counts.get(key);
        const hue = hues.get(key);
        const dot = `<span class="nav-dot" style="--h:${hue}"></span>`;
        return `<a href="#/cat/${esc(key)}" title="${esc(c.name)}${
          n ? ' · ' + n + ' 部' : ''
        }"${isAdultCat(c) ? ' class="adult"' : ''}>${dot}<i class="ib-ch">${esc(
          c.name
        )}</i>${n ? `<span class="nav-num">${n}</span>` : ''}</a>`;
      })
      .join('');
    syncNavActive();
    if (typeof renderCatDrawer === 'function') renderCatDrawer();
  }

  /** 左侧导航高亮：按当前 hash 匹配 榜单 / 分类 等入口 */
  function syncNavActive() {
    const path = (location.hash.slice(1) || '/').split('?')[0];
    document.querySelectorAll('.side-nav a').forEach((a) => {
      const href = (a.getAttribute('href') || '').replace(/^#/, '');
      let on = false;
      if (href === '/' || !href) on = path === '/';
      else if (href.indexOf('/cat/') === 0) on = path === href;
      else on = path === href || path.indexOf(href + '/') === 0;
      a.classList.toggle('active', on);
    });
  }
  async function loadSite() {
    try {
      SITE = await api('/site');
      $siteName.textContent = SITE.site_name || '影库';
      document.title = SITE.site_name || '影库';
      renderNav();
      // 加载分类树后再补一次数量
      loadTree()
        .then(renderNav)
        .catch(() => {});
    } catch (e) {}
  }
  function findCat(list, key) {
    for (const t of list || []) {
      if ((t.slug || String(t.id)) === key) return t;
      const c = findCat(t.children, key);
      if (c) return c;
    }
    return null;
  }

  /* ---------- 分类树（用于子分类导航条）---------- */
  let CATTREE = null;
  async function loadTree() {
    if (CATTREE) return CATTREE;
    CATTREE = await api('/categories');
    return CATTREE;
  }
  function findNode(tree, key) {
    for (const t of tree || []) {
      // slug 和数字 id 都要能命中：子分类跳转用 slug，父节点查找用 id
      if ((t.slug || String(t.id)) === key || String(t.id) === key) return t;
      const c = findNode(t.children, key);
      if (c) return c;
    }
    return null;
  }
  function subcatBar(node) {
    if (!node) return '';
    let chips = [];
    if (node.parentId != null) {
      // 父分类的 slug 是 movie / tv 这种，拿数字 id 去 findNode 是按 slug 比对的，永远找不到，
      // 结果就是点进「动作片」后整排兄弟分类（喜剧片、科幻片…）全消失。这里直接按 id 找顶级分类。
      const parent = (CATTREE || []).find((t) => String(t.id) === String(node.parentId));
      if (parent)
        chips.push({ name: '全部' + parent.name, slug: parent.slug || parent.id, count: parent.count });
      if (parent && parent.children) {
        chips.push(
          ...parent.children.map((c) => ({
            name: c.name,
            slug: c.slug || c.id,
            count: c.count,
            active: (c.slug || String(c.id)) === (node.slug || String(node.id)),
          })),
        );
      }
    } else if (node.children && node.children.length) {
      chips = node.children.map((c) => ({ name: c.name, slug: c.slug || c.id, count: c.count }));
    }
    if (!chips.length) return '';
    return `<div class="subcats">${chips
      .map(
        (c) =>
          `<a class="chip ${c.active ? 'active' : ''}" href="#/cat/${encodeURIComponent(
            c.slug,
          )}">${esc(c.name)}${
            c.count != null ? `<span class="chip-num">${c.count}</span>` : ''
          }</a>`,
      )
      .join('')}</div>`;
  }

  /* ---------- 我的收藏 ---------- */
  async function renderFav() {
    $app.innerHTML = skeletonCards(12);
    await prepareOwnerSync().catch(() => {});
    let d = { items: [] };
    try {
      d = await api('/favorites?device=' + encodeURIComponent(deviceId()));
    } catch (e) {}
    const items = (d.items || []).map((x) => ({ ...x, id: x.videoId }));
    $app.innerHTML =
      `<div class="page-head"><div class="meta"><h1>我的收藏</h1>` +
      `<p style="color:var(--muted);font-size:14px">共 ${items.length} 部</p></div></div>` +
      (items.length
        ? `<div class="grid">${items.map(card).join('')}</div>`
        : emptyState('☆', '还没有收藏', '在播放页点标题旁的「☆ 收藏」，喜欢的片子就会出现在这里',
            '<a class="btn sm" href="#/">去首页逛逛</a>'));
  }

  /* ---------- 最近观看（独立页面）---------- */
  /** 片名归一化：不同采集源的同一部片常差空格/全角括号/结尾年份，归一后才能合并 */
  function normTitle(s) {
    return String(s || '')
      .replace(/[\s\u3000]+/g, '')
      .replace(/[(（\[【]\s*(19|20)\d{2}\s*[)）\]】]\s*$/, '')
      .toLowerCase();
  }
  /** 同一部片（多个采集源 = 多个 videoId）只留一条：取最近一条的进度，
   *  封面优先用有海报的那条，删除时把同组 videoId 一起删掉 */
  function dedupeHistory(items) {
    const groups = new Map();
    for (const h of items || []) {
      const key = normTitle(h.title) || '#' + h.videoId;
      const g = groups.get(key);
      if (!g) groups.set(key, { main: { ...h }, ids: [h.videoId] });
      else {
        g.ids.push(h.videoId);
        if (!g.main.poster && h.poster) g.main.poster = h.poster;
      }
    }
    return [...groups.values()];
  }

  async function renderHistory() {
    $app.innerHTML = skeletonCards(12);
    await prepareOwnerSync().catch(() => {});
    let d = { items: [] };
    try {
      // 多取一些，去重后仍能凑够一屏
      d = await api('/history?device=' + encodeURIComponent(deviceId()) + '&limit=60');
    } catch (e) {}
    const groups = dedupeHistory(d.items || []);
    $app.innerHTML =
      `<div class="page-head"><div class="meta"><h1>🕒 最近观看</h1>` +
      `<p style="color:var(--muted);font-size:14px">共 ${groups.length} 部 · 观看进度会在你的设备间自动同步</p></div></div>` +
      `<div id="historyResults">` +
      (groups.length
        ? `<div class="grid">${groups
            .map(
              (g) =>
                `<div class="hist-item">${continueCard(g.main)}` +
                `<button class="hist-del" data-vids="${esc(g.ids.join(','))}" title="移出最近观看">✕</button></div>`,
            )
            .join('')}</div>`
        : emptyState('🕘', '还没有观看记录', '看过的片子会自动记在这里，进度还会跨设备同步',
            '<a class="btn sm" href="#/">去首页挑一部</a>')) +
      `</div>`;

    $app.querySelectorAll('.hist-del').forEach((btn) => {
      btn.onclick = async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const vids = String(btn.dataset.vids || '').split(',').filter(Boolean);
        btn.disabled = true;
        try {
          await Promise.all(
            vids.map((vid) =>
              fetch(API_BASE + '/history/' + vid + '?device=' + encodeURIComponent(deviceId()), {
                method: 'DELETE',
              }),
            ),
          );
          const box = btn.parentElement;
          if (box) box.remove();
          const left = $app.querySelectorAll('.hist-item').length;
          const results = document.getElementById('historyResults');
          if (!left && results)
            results.innerHTML = emptyState('🕘', '还没有观看记录', '看过的片子会自动记在这里',
              '<a class="btn sm" href="#/">去首页挑一部</a>');
        } catch (e) {
          btn.disabled = false;
        }
      };
    });
  }

  /* ---------- 路由 ---------- */
  function router() {
    const h = location.hash.slice(1) || '/';
    const [path, qs] = h.split('?');
    const params = new URLSearchParams(qs || '');
    const parts = path.split('/').filter(Boolean);
    // 右侧是独立滚动容器，换页时手动回到顶部，左侧导航完全不受影响
    if ($mainCol && $mainCol.scrollTop) $mainCol.scrollTop = 0;
    // 切路由先作废上一个滚动加载器：旧请求回来会自检 seq 丢弃，不会往新页面追加
    infiniteActive = null;
    // 离开直播/播放页必须先销毁播放器再换页：只靠 innerHTML 移除 video，
    // 安卓浏览器解码面不清除，直播画面会残留盖住新页面（实测 bug）。
    if (parts[0] !== 'live' && typeof teardownLive === 'function') teardownLive();
    if (parts[0] !== 'play' && typeof teardownPlayer === 'function') teardownPlayer();
    // 兜底清扫：任何残留 video 一律停播清空移除（新页面会新建自己的）
    if (parts[0] !== 'live' && parts[0] !== 'play') {
      document.querySelectorAll('video').forEach((v) => {
        try { v.pause(); } catch (e) {}
        v.removeAttribute('src');
        try { v.load(); } catch (e) {}
        v.remove();
      });
    }
    syncNavActive();
    if (typeof syncBottomNav === 'function') syncBottomNav();
    if (typeof closeCatDrawer === 'function') closeCatDrawer();
    // 播放页整体收窄 1/5，播放器不再顶满整屏
    $app.classList.toggle('play-page', parts[0] === 'play');
    // 播放页把滚动权交给左右两栏，右栏（播放源/选集/猜你喜欢）不跟左栏一起滚
    if ($mainCol) $mainCol.classList.toggle('play-mode', parts[0] === 'play');
    if (parts[0] === 'play' && parts[1]) return renderPlay(parts[1]);
    if (parts[0] === 'live') return renderLive();
    if (parts[0] === 'fav') return renderFav();
    if (parts[0] === 'history') return renderHistory();
    if (parts[0] === 'cat' && parts[1]) return renderCat(decodeURIComponent(parts[1]), params);
    if (parts[0] === 'tag' && parts[1]) return renderList('tag', decodeURIComponent(parts[1]), params);
    if (parts[0] === 'person' && parts[1])
      return renderList('person', decodeURIComponent(parts[1]), params);
    if (parts[0] === 'rank') return renderRank(parts[1] || 'hot', params);
    if (parts[0] === 'search') return renderSearch(params);
    return renderHome();
  }
  window.addEventListener('hashchange', router);

