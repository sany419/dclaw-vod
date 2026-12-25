'use strict';
  /* ---------- 首页 ----------
     版式：顶部「今日推荐」标题行 → 左海报墙 / 右常驻榜单（两栏）
     分区头是杂志栏目式：序号 01/02 + 标题 + 条数 + 通栏细线 + 更多。
     卡片区一律 4 列 2:3 竖版海报墙（.wallgrid），不再用横向 .row 滑动。 */
  function secHead(title, count, more) {
    return (
      '<h2><span class="sh-i"></span>' +
      `<span class="sh-t">${esc(title)}</span>` +
      (count ? `<span class="sh-n">${count}</span>` : '') +
      '<span class="sh-l"></span>' +
      (more ? `<a class="more" href="${more}">更多</a>` : '') +
      '</h2>'
    );
  }
  function section(title, items, more, max) {
    if (!items || !items.length) return '';
    const list = max && items.length > max ? items.slice(0, max) : items;
    return (
      `<section class="section">${secHead(title, items.length, more)}` +
      `<div class="wallgrid">${list.map(card).join('')}</div></section>`
    );
  }
  /** 首屏焦点大图（16:9），片名与元信息压在图上 */
  function bigHero(v) {
    if (!v) return '';
    const meta = [];
    if (v.rating) meta.push(`<b>★ ${esc(v.rating)}</b>`);
    if (v.year) meta.push(esc(v.year));
    if (v.categoryName) meta.push(esc(v.categoryName));
    if (v.area) meta.push(esc(v.area));
    if (v.remarks) meta.push(esc(v.remarks));
    return `<a class="big" href="#/play/${v.id}">${poster(v, true, 'high')}<div class="veil"></div>` +
      `<div class="ct"><h2>${esc(v.title)}</h2>` +
      `<div class="m">${meta.join(' · ')}</div></div>` +
      `<span class="ply">▶</span></a>`;
  }
  /** 焦点区右侧两个小图 */
  function miniHero(v) {
    if (!v) return '';
    const sub = [v.categoryName, v.year, v.remarks].filter(Boolean).map(esc).join(' · ');
    return `<a class="mini" href="#/play/${v.id}">${poster(v, true, 'eager')}<div class="veil"></div>` +
      `<div class="ct"><div class="t">${esc(v.title)}</div><div class="s">${sub}</div></div></a>`;
  }
  /** 继续观看：两列紧凑行，带进度条 */
  function contRow(h) {
    const ep = Number(h.episodeIndex) || 0;
    const pct = Math.max(2, Math.min(100, Number(h.percent) || 0));
    const sub = `看到第 ${ep + 1} 集 · ${esc(h.positionText || fmtPos(h.position))}`;
    return `<a class="cc" href="#/play/${h.videoId}"><div class="th"><div class="poster">${poster(h)}</div></div>` +
      `<div class="in"><div class="t">${esc(h.title)}</div><div class="s">${sub}</div>` +
      `<div class="pbar"><i style="width:${pct}%"></i></div></div></a>`;
  }
  /** 右栏常驻榜单：热播前 10 */
  function rankSide(list) {
    if (!list || !list.length) return '';
    const rows = list
      .slice(0, 10)
      .map((v) => {
        const sub = [v.categoryName, v.remarks].filter(Boolean).map(esc).join(' · ');
        return `<a class="ri" href="#/play/${v.id}"><span class="no">${v.rank}</span>` +
          `<div class="th"><img src="${esc(v.poster || v.backdrop || '')}" loading="lazy" decoding="async" fetchpriority="low"` +
          ` onerror="this.style.display='none'"></div>` +
          `<div class="in"><div class="t">${esc(v.title)}</div><div class="s">${sub}</div></div>` +
          `<span class="rt">${v.sources || 1}</span></a>`;
      })
      .join('');
    return (
      '<aside class="rank-side"><h3>本周热播</h3><div class="sub">按收录源数量排 · 前 10</div>' +
      `<div class="rl">${rows}</div>` +
      '<a class="more-all" href="#/rank/hot">查看完整榜单 →</a></aside>'
    );
  }
  /** 今天的日期行 */
  function todayText() {
    const d = new Date();
    return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  }
  let homeRenderSeq = 0;

  async function renderHome() {
    const seq = ++homeRenderSeq;
    $app.innerHTML = skeletonHome();

    // 三个接口同时发出；首页主体只等 /home，榜单与观看记录回来后各自补进占位区。
    const homeReq = api('/home');
    const rankTask = Promise.allSettled([api('/rank?type=hot&page=1&size=10')]);
    const historyTask = Promise.allSettled([
      prepareOwnerSync()
        .catch(() => {})
        .then(() => api('/history?device=' + encodeURIComponent(deviceId()) + '&limit=8')),
    ]);

    let d;
    try {
      d = await homeReq;
    } catch (e) {
      if (seq === homeRenderSeq) $app.innerHTML = errorState('首页数据没拉到，检查一下 NAS 是否在线');
      return;
    }
    if (seq !== homeRenderSeq) return;

    const sl = d.slider || [];
    const hot = dedupeByTitle(d.hot) || [];
    const sideTwo = hot.slice(0, 2);
    const heroSlides = sl.slice(0, 5);
    const focus = sl.length
      ? `<div class="hero-wrap" id="heroWrap"><div class="hero-bg"></div>` +
        `<div class="wallTop"><div class="hero-slot">${bigHero(sl[0])}</div>` +
        (sideTwo.length
          ? `<div class="side">${sideTwo.map(miniHero).join('')}</div>`
          : '') +
        '</div>' +
        (heroSlides.length > 1
          ? `<div class="hero-dots">${heroSlides.map((_, i) =>
              `<button type="button" class="${i === 0 ? 'on' : ''}" aria-label="第 ${i + 1} 张"></button>`).join('')}</div>`
          : '') +
        '</div>'
      : '';

    let wall = focus + '<div id="homeContinueSlot"></div>';
    wall +=
      '<div class="rank-entry">' +
      '<a href="#/rank/hot">热播榜</a>' +
      '<a href="#/rank/rating">高分榜</a>' +
      '<a href="#/rank/new">新片榜</a>' +
      '<a href="#/rank/update">追更榜</a></div>';
    wall += section('正在热播', dedupeByTitle(d.nowPlaying), '#/rank/update', 8);
    wall += section('编辑推荐', dedupeByTitle(d.recommend), '#/rank/rating', 8);
    wall += section('最热', dedupeByTitle(d.hot), '#/rank/hot', 8);
    wall += section('最新上线', dedupeByTitle(d.latest), '#/rank/new', 8);
    (d.sections || []).forEach((s) => {
      if (!s.items || !s.items.length) return;
      const c = s.category || {};
      wall += section(
        c.name || '未命名',
        dedupeByTitle(s.items),
        `#/cat/${esc(c.slug || c.id)}`,
        8,
      );
    });
    wall +=
      '<section class="section admin-entry"><div class="admin-box">' +
      '<a class="admin-link" href="/admin/" target="_blank" rel="noopener">进入后台管理 →</a>' +
      '<p class="muted">需要管理员账号，用于影片 / 分类 / 直播源 / 采集源的维护</p>' +
      '</div></section>';

    $app.innerHTML =
      `<div class="hero-head"><h1>今日推荐</h1>` +
      `<div class="d">${todayText()}</div>` +
      `<div class="live" id="homeSourceCount" style="display:none"><i></i><span></span></div>` +
      '</div>' +
      `<div class="wall-body"><div class="wall">${wall}</div><div id="homeRankSlot"></div></div>`;

    if (typeof startHeroRotation === 'function') startHeroRotation(heroSlides);

    historyTask.then(([histRes]) => {
      if (seq !== homeRenderSeq) return;
      const groups =
        histRes.status === 'fulfilled' ? dedupeHistory(histRes.value.items || []) : [];
      const slot = document.getElementById('homeContinueSlot');
      if (!slot || !groups.length) return;
      slot.innerHTML =
        `<section class="section">${secHead('继续观看', groups.length, '#/history')}` +
        `<div class="cont-grid">${groups
          .slice(0, 4)
          .map((g) => contRow(g.main))
          .join('')}</div></section>`;
    });

    rankTask.then(([rankRes]) => {
      if (seq !== homeRenderSeq) return;
      const rankList = rankRes.status === 'fulfilled' ? rankRes.value.items || [] : [];
      const slot = document.getElementById('homeRankSlot');
      if (!slot || !rankList.length) return;
      const count = rankList.reduce((n, v) => n + (Number(v.sources) || 0), 0);
      const live = document.getElementById('homeSourceCount');
      if (live && count > 0) {
        live.querySelector('span').textContent = `${count} 个片源在库`;
        live.style.display = 'inline-flex';
      }
      slot.innerHTML = rankSide(rankList);
    });
  }

  /* ---------- 分类 / 列表页（带筛选）---------- */
  const SORTS = [
    ['latest', '最新'],
    ['rating', '高分'],
    ['year', '年份'],
  ];
  /** 分类页链接：带上当前筛选条件（取消分页后不再带 page，滚动触底自动续页） */
  function catLink(cat, cur, patch) {
    const p = Object.assign({ year: '', area: '', sort: 'latest' }, cur, patch);
    const qs = [
      'cat=' + encodeURIComponent(p.cat),
      'year=' + encodeURIComponent(p.year || ''),
      'area=' + encodeURIComponent(p.area || ''),
      'sort=' + encodeURIComponent(p.sort || 'latest'),
    ];
    return `#/cat/${encodeURIComponent(cat)}?` + qs.join('&');
  }
  // 与后端 REGION_ORDER 一致的标准地区大类。主分类即使暂时没有地区索引
  // （刚新增的分类、刚清过库），也保留「地区」这一栏，等补库进来后自动换成实测候选。
  const DEFAULT_AREAS = [
    '中国大陆', '中国香港', '中国澳门', '中国台湾', '日本', '韩国', '美国', '欧洲', '亚洲其它',
  ];
  function chipRow(label, items, note) {
    if (!items.length) return '';
    return `<div class="frow"><b>${label}</b><div class="fchips">${items.join('')}${
      note ? `<span class="muted" style="font-size:12px;margin-left:8px">${note}</span>` : ''
    }</div></div>`;
  }
  function filterBar(cat, cur, facets, isTop) {
    const chip = (text, href, on) =>
      `<a class="fchip${on ? ' on' : ''}" href="${href}">${text}</a>`;
    const sorts = SORTS.map((s) =>
      chip(s[1], catLink(cat, cur, { sort: s[0], page: 1 }), cur.sort === s[0]),
    );
    // 优先用后端实测候选：不同分类下真实存在的才给出来。
    // 主分类暂无实测数据时用标准大类兜底，保证新增的主分类也自带地区筛选。
    const measured = facets.areas || [];
    const fallback = isTop && !measured.length;
    const areaList = fallback ? DEFAULT_AREAS.map((v) => ({ v })) : measured;
    const areas = areaList.map((a) =>
      chip(esc(a.v), catLink(cat, cur, { area: a.v, page: 1 }), cur.area === a.v),
    );
    if (areas.length) areas.unshift(chip('全部', catLink(cat, cur, { area: '', page: 1 }), !cur.area));
    // 年份筛选已下线：片库年份分布太散（大量 2022~2026 混排），
    // 一栏几十个 chip 既占地方又几乎没人点，排序 + 地区两栏足够定位。
    return `<div class="fbar">${chipRow('排序', sorts)}${chipRow(
      '地区',
      areas,
      fallback ? '该分类暂无地区数据，补库后自动按实际影片更新' : '',
    )}</div>`;
  }
  /* ---------- 分页 ----------
     旧版写死只渲染前 15 个页码，几百页的分类第 16 页之后根本没有入口。
     改成「首页/上一页/下一页/末页 + 首尾 + 当前页附近窗口 + 输入页码跳转」：
     页数再多也能到任意一页，服务端 /api/videos 本身没有页码上限。 */
  const PAGER_URLS = {};
  let pagerSeq = 0;
  function pagerHtml(page, pages, urlFor) {
    const total = Math.max(1, Number(pages) || 1);
    if (total <= 1) return '';
    const cur = Math.min(total, Math.max(1, Number(page) || 1));
    const id = 'pg' + ++pagerSeq;
    PAGER_URLS[id] = urlFor;
    const WIN = 4; // 当前页左右各 4 页
    let from = Math.max(1, cur - WIN);
    let to = Math.min(total, cur + WIN);
    if (to - from < WIN * 2) {
      if (from === 1) to = Math.min(total, WIN * 2 + 1);
      else from = Math.max(1, to - WIN * 2);
    }
    const hashAttr = (n) => esc(urlFor(n));
    const num = (n) =>
      `<button class="${n === cur ? 'active' : ''}" data-pager="${id}" data-hash="${hashAttr(n)}">${n}</button>`;
    const nav = (label, n, disabled) =>
      `<button class="pg-nav" data-pager="${id}"${
        disabled ? ' disabled' : ` data-hash="${hashAttr(n)}"`
      }>${label}</button>`;
    let s = '<div class="pagination">';
    s += nav('« 首页', 1, cur === 1);
    s += nav('‹ 上一页', cur - 1, cur === 1);
    if (from > 1) s += num(1) + '<span class="pg-ellipsis">…</span>';
    for (let i = from; i <= to; i++) s += num(i);
    if (to < total) s += '<span class="pg-ellipsis">…</span>' + num(total);
    s += nav('下一页 ›', cur + 1, cur >= total);
    s += nav('末页 »', total, cur >= total);
    s += `<span class="pg-info">第 ${cur} / ${total} 页</span>`;
    s += `<span class="pg-jump"><input class="pg-jump-input" data-pager="${id}" type="number" min="1" max="${total}" value="${cur}" aria-label="跳转到页码"><button data-pager="${id}" data-jump="1">跳转</button></span>`;
    return s + '</div>';
  }
  // 事件委托：页码按钮 / 跳页都走同一个入口，避免内联 onclick 拼接 hash 时被引号打断
  document.addEventListener('click', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('.pagination [data-pager]') : null;
    if (!el || el.disabled) return;
    const id = el.getAttribute('data-pager');
    const urlFor = PAGER_URLS[id];
    if (!urlFor) return;
    if (el.hasAttribute('data-jump')) {
      const box = el.parentNode.querySelector('.pg-jump-input');
      const max = Math.max(1, Number(box && box.getAttribute('max')) || 1);
      const n = Math.min(max, Math.max(1, parseInt((box && box.value) || '1', 10) || 1));
      location.hash = urlFor(n);
      return;
    }
    const h = el.getAttribute('data-hash');
    if (h) location.hash = h;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const inp = e.target && e.target.closest ? e.target.closest('.pagination .pg-jump-input') : null;
    if (!inp) return;
    e.preventDefault();
    const btn = inp.parentNode.querySelector('[data-jump]');
    if (btn) btn.click();
  });
  function pagination(page, pages, cat, cur) {
    return pagerHtml(page, pages, (n) => catLink(cat, cur, { page: n }));
  }

  /* ---------- 统一「滚动触底自动加载」列表 ----------
     网页版 / 局域网版取消页码分页后，所有列表页（分类 / 榜单 / 搜索 / 标签）都走这里。
     滚动容器是右侧独立的 $mainCol（不是 window），触底监听挂它上面。

     fetchPage(page) 返回 { items, pages, hasMore }；cardHtml(item) 返回一张卡片。
     收口只看 hasMore（服务端 emptyRun / pagecount 已判好），不再自己数页码，
     避免重蹈「一空即停」——偶发空页 / 网络失败由服务端空页闸兜住。 */
  let infiniteSeq = 0;
  let infiniteActive = null; // 当前列表控制器，路由切换即被替换；scroll 单例监听只读它
  let infiniteScrollBound = false;
  function bindInfiniteScrollOnce() {
    if (infiniteScrollBound) return;
    infiniteScrollBound = true;
    const onScroll = () => {
      const a = infiniteActive;
      if (!a || a.loading || a.done) return;
      const el = $mainCol;
      const near = el
        ? el.scrollTop + el.clientHeight >= el.scrollHeight - 400
        : (window.innerHeight + window.scrollY >= document.body.scrollHeight - 400);
      if (near) a.loadNext();
    };
    if ($mainCol) $mainCol.addEventListener('scroll', onScroll, { passive: true });
    else window.addEventListener('scroll', onScroll, { passive: true });
  }

  /* ---------- 下拉手势：继续从源站后续页采集（每次 10 页） ----------
     网页版不摆「强制采集」按钮，直接在分类列表顶部下拉触发。
     只在 mountInfiniteList 传了 onPullRefresh 的列表（分类页）生效；
     监听与滚动一样做成单例，运行时读 infiniteActive，路由切换自动失效。
     - 触发条件：滚动容器已在最顶 + 向下拖动 ≥ 阈值 + 不是横向滑动；
     - 采集中 pullBusy 防重入；采集完成后由回调自己清 snap 并 reload；
     - 触摸时 preventDefault 挡掉浏览器原生的下拉刷新（否则会整页重载）。 */
  let pullBound = false;
  let pullTipEl = null;
  let pullBusy = false;
  let pullActive = false;
  let pullStartY = 0;
  let pullStartX = 0;
  let pullDy = 0;
  const PULL_THRESHOLD = 64;

  function pullTip(text, state) {
    if (!pullTipEl) {
      pullTipEl = document.createElement('div');
      pullTipEl.style.cssText =
        'position:fixed;left:50%;top:14px;z-index:9999;' +
        'transform:translateX(-50%) translateY(-160%);opacity:0;' +
        'padding:9px 18px;border-radius:999px;font-size:13px;font-weight:600;' +
        'background:var(--bg2);color:var(--text);border:1px solid var(--border);' +
        'box-shadow:var(--shadow);transition:transform .18s ease,opacity .18s ease;' +
        'pointer-events:none;white-space:nowrap;max-width:90vw;overflow:hidden;text-overflow:ellipsis';
      document.body.appendChild(pullTipEl);
    }
    if (!text) {
      pullTipEl.style.opacity = '0';
      pullTipEl.style.transform = 'translateX(-50%) translateY(-160%)';
      pullTipEl.style.borderColor = 'var(--border)';
      return;
    }
    pullTipEl.textContent = text;
    pullTipEl.style.opacity = '1';
    pullTipEl.style.transform = 'translateX(-50%) translateY(0)';
    pullTipEl.style.borderColor = state === 'busy' ? 'var(--accent)' : 'var(--border)';
  }

  const pullAtTop = () =>
    $mainCol ? $mainCol.scrollTop <= 0 : (window.scrollY || 0) <= 0;
  const pullCanStart = () => {
    const a = infiniteActive;
    return !!(a && a.onPullRefresh && !pullBusy && pullAtTop());
  };

  function pullStart(y, x) {
    pullStartY = y;
    pullStartX = x;
    pullDy = 0;
    pullActive = pullCanStart();
  }
  function pullMove(y, x, ev, isTouch) {
    if (!pullActive) return;
    const dy = y - pullStartY;
    const dx = x - pullStartX;
    // 上滑 / 横向滑 / 已不在顶部：把手势交还给浏览器正常滚动
    if (!pullAtTop() || dy <= 0 || Math.abs(dx) > Math.abs(dy)) {
      // 回拉 / 横向滑都清掉触发资格，避免松手时按旧位移误触发
      pullDy = 0;
      if (dy < -6 || Math.abs(dx) > Math.abs(dy) || !pullAtTop()) pullActive = false;
      pullTip(null);
      return;
    }
    pullDy = dy;
    if (isTouch && ev && ev.cancelable) ev.preventDefault();
    pullTip(dy >= PULL_THRESHOLD
      ? '松开，开始从源站采集后续 10 页'
      : '下拉继续从源站采集（每次 10 页）');
  }
  function pullCancel() {
    pullActive = false;
    pullDy = 0;
    pullTip(null);
  }

  async function doPullScan() {
    const a = infiniteActive;
    if (!a || !a.onPullRefresh || pullBusy) return;
    pullBusy = true;
    pullTip('正在从源站采集后续 10 页…', 'busy');
    try {
      const r = await a.onPullRefresh();
      const to = r && r.to ? r.to : 0;
      const added = r && r.added ? r.added : 0;
      pullTip(added > 0
        ? `本轮新增 ${added} 部（已扫到源站第 ${to} 页）`
        : `已扫到源站第 ${to} 页，可再次下拉继续往后`);
      if (infiniteActive === a && a.reload) a.reload();
    } catch (e) {
      pullTip('采集失败，可再次下拉重试');
      if (infiniteActive === a && a.reload) a.reload();
    } finally {
      pullBusy = false;
      setTimeout(() => { if (!pullBusy) pullTip(null); }, 2600);
    }
  }

  function pullEnd() {
    if (!pullActive) { pullTip(null); return; }
    pullActive = false;
    const dy = pullDy;
    pullDy = 0;
    if (dy >= PULL_THRESHOLD) doPullScan();
    else pullTip(null);
  }

  function bindPullRefreshOnce() {
    if (pullBound) return;
    pullBound = true;
    const node = $mainCol || document;
    node.addEventListener('touchstart', (e) => {
      if (e.touches && e.touches.length === 1) pullStart(e.touches[0].clientY, e.touches[0].clientX);
    }, { passive: true });
    node.addEventListener('touchmove', (e) => {
      if (e.touches && e.touches.length === 1)
        pullMove(e.touches[0].clientY, e.touches[0].clientX, e, true);
    }, { passive: false });
    node.addEventListener('touchend', pullEnd, { passive: true });
    node.addEventListener('touchcancel', pullCancel, { passive: true });
    // 桌面浏览器：鼠标向下拖同样触发（普通点击 dy≈0 不会误触）
    node.addEventListener('mousedown', (e) => {
      if (e.button === 0) pullStart(e.clientY, e.clientX);
    });
    document.addEventListener('mousemove', (e) => {
      if (pullActive) pullMove(e.clientY, e.clientX, e, false);
    });
    document.addEventListener('mouseup', () => { if (pullActive) pullEnd(); });
  }

  function mountInfiniteList(opts) {
    const { fetchPage, cardHtml, emptyText, headHtml, tailHtml, gridClass } = opts;
    infiniteSeq += 1;
    const seq = infiniteSeq; // 路由切换后旧请求回来不再往新 DOM 追加
    const gridId = 'ilist' + seq;
    const moreId = 'ilistmore' + seq;
    const ctrl = {
      seq, page: 0, loading: false, done: false, loadNext: null,
      gen: 0, // reload（含下拉深采）自增，用来作废在飞的旧请求，避免旧结果写进已清空的列表
      onPullRefresh: typeof opts.onPullRefresh === 'function' ? opts.onPullRefresh : null,
    };
    // 先占位再执行：若首屏 fetch 是同步抛错之前，滚动也不会误触发（loading=true 由 loadNext 内保证）
    infiniteActive = ctrl;
    bindInfiniteScrollOnce();
    bindPullRefreshOnce();

    $app.innerHTML =
      (headHtml || '') +
      `<div class="${gridClass || 'grid'}" id="${gridId}">${skeletonCards(12)}</div>` +
      `<div id="${moreId}" class="list-more"></div>` +
      (tailHtml || '');
    const grid = document.getElementById(gridId);
    const more = document.getElementById(moreId);
    const hint = (txt) => { if (more) more.innerHTML = txt ? `<div class="list-hint">${txt}</div>` : ''; };

    ctrl.loadNext = async function loadNext() {
      if (ctrl.loading || ctrl.done) return;
      if (seq !== infiniteSeq) return; // 已被新路由取代
      const myGen = ctrl.gen;
      ctrl.loading = true;
      hint('加载中…');
      try {
        const d = await fetchPage(ctrl.page + 1);
        if (seq !== infiniteSeq || myGen !== ctrl.gen) return; // 路由切走 / 下拉深采重刷了，丢弃这次结果
        const items = (d && d.items) || [];
        ctrl.page += 1;
        if (ctrl.page === 1) grid.innerHTML = ''; // 清掉首屏骨架
        if (items.length) grid.insertAdjacentHTML('beforeend', items.map(cardHtml).join(''));
        // 收口只认 hasMore（服务端 emptyRun/pagecount 已判好），没有就退回 pages 比较
        const hasMore = d && typeof d.hasMore === 'boolean'
          ? d.hasMore
          : ctrl.page < (d && d.pages ? d.pages : 1);
        ctrl.done = !hasMore;
        // 空页同样要收口，否则 fillIfShort 会在空榜单上无限翻页
        if (!grid.childElementCount && ctrl.done) {
          grid.innerHTML = emptyState('🎬', '这里暂时是空的', emptyText || '暂无内容',
            '<a class="btn sm" href="#/">回首页</a>');
          hint('');
        } else if (!grid.childElementCount) hint('加载中…');
        else hint(ctrl.done ? '— 没有更多了 —' : '');
        if (items.length) ctrl.emptyTries = 0;
        // 空页但服务端说「还有」：页面高度一点没变，滚动事件再也不会触发，
        // 用户就永远停在「加载中…」。这里主动续拉（最多 2 次），
        // 服务端补采模式的空页闸也是 2 页，正好对上。
        if (!items.length && !ctrl.done) {
          ctrl.emptyTries = (ctrl.emptyTries || 0) + 1;
          if (ctrl.emptyTries <= 2) {
            ctrl.loading = false; // 先放开，否则下面的 loadNext 会被自己的并发锁挡回
            return ctrl.loadNext();
          }
        }
      } catch (e) {
        if (seq !== infiniteSeq || myGen !== ctrl.gen) return;
        ctrl.done = false;
        hint(`加载失败 <button class="btn sm" id="ilist-retry-${seq}">重试</button>`);
        const rb = document.getElementById('ilist-retry-' + seq);
        if (rb) rb.onclick = () => { hint(''); loadNext(); };
      } finally {
        // 旧代际的请求收尾时不能动新代际的 loading 标志，否则并发锁会失效
        if (myGen === ctrl.gen) ctrl.loading = false;
      }
    };

    // 首屏先拉一页；若不满一屏（scroll 永远不会触发），继续拉直到填满或到底。
    const fillIfShort = () => {
      const fill = () => {
        if (seq !== infiniteSeq || ctrl.done || ctrl.loading) return;
        const el = $mainCol;
        const short = el
          ? el.scrollHeight <= el.clientHeight + 40
          : document.body.scrollHeight <= window.innerHeight + 40;
        if (short) ctrl.loadNext().then(fill);
      };
      setTimeout(fill, 60);
    };
    ctrl.loadNext().then(fillIfShort);
    // 回源补充数据 / 下拉深采后调用：清空列表、从第 1 页重拉（不动 head/tail，如搜索框不丢）。
    // gen 自增作废在飞的旧页请求；loading 复位让新一页立刻发得出去。
    ctrl.reload = () => {
      if (seq !== infiniteSeq) return;
      ctrl.gen += 1;
      ctrl.page = 0;
      ctrl.done = false;
      ctrl.loading = false;
      ctrl.emptyTries = 0;
      if (grid) grid.innerHTML = skeletonCards(12);
      ctrl.loadNext().then(fillIfShort);
    };
    return ctrl;
  }
  async function renderCat(slug, params) {
    $app.innerHTML = skeletonCards(12);
    const cat = params.get('cat') || slug;
    const cur = {
      cat,
      year: params.get('year') || '',
      area: params.get('area') || '',
      sort: params.get('sort') || 'latest',
    };
    // 头部要用的筛选项 / 分类树先并行取到（取不到也不影响列表）
    let facets = { areas: [], years: [] };
    let catName = cat;
    let node = null;
    const [f, tree] = await Promise.all([
      api(`/facets?category=${encodeURIComponent(cat)}`).catch(() => facets),
      loadTree().catch(() => null),
    ]);
    if (f && (f.areas || f.years)) facets = f;
    if (SITE) {
      const c = findCat(SITE.categories, cat);
      if (c) catName = c.name;
    }
    if (tree) {
      node = findNode(tree, cat);
      if (node && node.name) catName = node.name;
    }
    const isTop = !!(node && !node.parentId) ||
      !!(SITE && Array.isArray(SITE.categories) && SITE.categories.some((c) =>
        (c.slug === cat || String(c.id) === String(cat)) && !c.parentId));
    const filtered = !!cur.year || !!cur.area;
    const total = node && node.count != null ? node.count : 0;
    let headHtml = `<div class="cat-head"><h2>${esc(catName)}</h2>${
      total ? `<span class="cat-count">共 ${total} 部影片</span>` : ''
    }${filtered ? `<span class="cat-filtered">带筛选</span>` : ''}</div>`;
    headHtml += subcatBar(node);
    headHtml += filterBar(cat, cur, facets, isTop);

    // 走 /api/feed：服务端本地优先——库里已有这一页就直接返回（毫秒级），
    // 只有本地不满一屏（首次浏览 / 滚到本地尽头）才回源，那时才需要等。
    // snap 是分页游标：首屏由服务端给出，后续翻页原样带回，避免后台刷新入库的新片
    // 把已看过的内容又挤到下一页重复出现。
    let feedSnap = '';
    return mountInfiniteList({
      headHtml,
      cardHtml: card,
      emptyText: '该分类暂无内容（可到后台给本分类指定采集源 / 配分类映射，或点「全量更新」）',
      // 顶部下拉 = 从源站后续页继续采集 10 页（服务端游标续采，再次下拉再往后 10 页）。
      // 网页版不摆按钮：只留手势，避免出现「强制从源站后续页采集（补全/重试）」这类入口。
      onPullRefresh: async () => {
        const d = await api(
          `/feed/scan?category=${encodeURIComponent(cat)}&pages=10`,
          { timeout: 90000 }, // 10 页 × 多个采集源，慢源时可能 30s+，留足余量
        );
        // 深采入库的新片 updated_at 是当下时间，若继续沿用旧的 snap 游标，
        // 服务端 `updated_at <= snap` 会把它们挡掉。置空后本会话重新取最新 snap。
        feedSnap = '';
        return d;
      },
      fetchPage: (page) => api(
        `/feed?category=${encodeURIComponent(cat)}&year=${encodeURIComponent(cur.year)}` +
        `&area=${encodeURIComponent(cur.area)}&sort=${cur.sort}&page=${page}&size=24&dedupe=1` +
        (feedSnap ? `&snap=${encodeURIComponent(feedSnap)}` : ''),
      ).then((d) => {
        if (d && d.snap) feedSnap = d.snap;
        return d;
      }),
    });
  }

  /* ---------- 标签 / 影人 聚合列表 ---------- */
  async function renderList(kind, name, params) {
    const isTag = kind === 'tag';
    const headHtml = `<div class="cat-head"><h2>${isTag ? '🏷 ' : '🎬 '}${esc(name)}</h2>
      <span class="cat-count">${isTag ? '同标签影片' : '参演 / 执导作品'}</span></div>`;
    // 标签 / 影人是本地库的派生聚合（源站栏目无「标签」概念），滚动加载同走统一加载器。
    return mountInfiniteList({
      headHtml,
      cardHtml: card,
      emptyText: '没有找到相关影片',
      fetchPage: (page) => api(
        `/videos?${isTag ? 'tag' : 'person'}=${encodeURIComponent(name)}` +
        `&sort=latest&page=${page}&size=24&dedupe=1`,
      ),
    });
  }

  /* ---------- 榜单 ---------- */
  // 悬停换详情用的跨次渲染状态：监听只绑一次，数据每次重建
  let rankHoverBound = false;
  let rankFill = null;
  let rankById = new Map();
  const RANK_TABS = [
    ['hot', '🔥 热播榜', '同时被最多片源收录的片子，源越多说明越热门'],
    ['rating', '🏆 高分榜', '同一部片的多条评分取平均（源站默认的 10 分不计入）'],
    ['new', '🆕 新片榜', '按年份排，同一年看谁先上线'],
    ['update', '📺 追更榜', '最近有更新的连载剧，按更新时间排'],
  ];
  async function renderRank(type, params) {
    const cur = RANK_TABS.some((t) => t[0] === type) ? type : 'hot';
    const cat = params.get('cat') || '';
    $app.innerHTML = skeletonCards(12);
    const meta = RANK_TABS.find((t) => t[0] === cur) || RANK_TABS[0];
    const qs = cat ? `?cat=${encodeURIComponent(cat)}` : '';
    const tabs = RANK_TABS.map(
      (t) =>
        `<a class="rk-tab${t[0] === cur ? ' active' : ''}" href="#/rank/${t[0]}${qs}">${t[1]}</a>`,
    ).join('');

    let tops = (SITE && SITE.categories) || [];
    if (!tops.length) {
      try {
        tops = await loadTree();
      } catch (e) {}
    }
    const chips =
      `<a class="chip${cat ? '' : ' active'}" href="#/rank/${cur}">全部</a>` +
      tops
        .map((c) => {
          const key = String(c.slug || c.id);
          return `<a class="chip${cat === key || cat === String(c.id) ? ' active' : ''}" href="#/rank/${cur}?cat=${encodeURIComponent(key)}">${esc(
            c.name,
          )}</a>`;
        })
        .join('');

    /** 每榜展示的那一个指标（右侧详情与大字会用到） */
    const metricOf = (v) =>
      cur === 'hot'
        ? `${v.sources || 1} 源收录`
        : cur === 'rating'
          ? v.score
            ? `★ ${v.score.toFixed(1)}`
            : '暂无评分'
          : cur === 'new'
            ? v.year
              ? `${v.year} 年`
              : '年份未知'
            : String(v.updated_at || '').slice(5, 10)
              ? `${String(v.updated_at).slice(5, 10)} 更新`
              : '—';

    // 左侧列表行：名次 + 小海报 + 片名 + 一行元信息
    const rankRow = (v) => {
      const sub = [v.categoryName, v.year, metricOf(v)].filter(Boolean).map((x) => esc(x)).join(' · ');
      return `<a class="rr" href="#/play/${v.id}" data-id="${v.id}">
        <span class="rr-no${v.rank <= 3 ? ' n' + v.rank : ''}">${v.rank}</span>
        <span class="rr-th">${poster(v)}</span>
        <span class="rr-in"><span class="rr-t">${esc(v.title)}</span>
        <span class="rr-s">${sub}</span></span>
      </a>`;
    };

    const detailHtml = (v) => {
      if (!v) return '';
      const meta2 = [v.categoryName, v.year, v.area, v.remarks]
        .filter(Boolean)
        .map((x) => esc(x))
        .join(' · ');
      const score = v.score ? `★ ${Number(v.score).toFixed(1)}` : '';
      return `<a class="rd-poster" href="#/play/${v.id}">${poster(v)}</a>
        <div class="rd-no">NO.${v.rank}</div>
        <h2 class="rd-t">${esc(v.title)}</h2>
        ${v.subTitle ? `<div class="rd-sub">${esc(v.subTitle)}</div>` : ''}
        <div class="rd-m">${meta2}</div>
        <div class="rd-badges">${score ? `<span class="rd-score">${score}</span>` : ''}<span class="rd-metric">${esc(metricOf(v))}</span></div>
        <a class="rd-play" href="#/play/${v.id}"><span class="ply">▶</span>立即播放</a>`;
    };

    const headHtml =
      `<div class="rank-wrap"><div class="rank-left">` +
      `<div class="rank-head"><h1>榜单</h1><p>${meta[2]}</p></div>` +
      `<div class="rank-tabs">${tabs}</div>` +
      `<div class="subcats rank-cats">${chips}</div>` +
      `<div class="rank-rows-wrap">`;
    // headHtml 打开 .rank-wrap > .rank-left > .rank-rows-wrap 三层，
    // tailHtml 依次收掉它们并在最后插入右栏详情（aside 与 .rank-left 同级）
    const tailHtml = `</div></div><aside class="rank-detail" id="rankDetail"></aside></div>`;

    const emptyText = cur === 'update' && cat
      ? '这个分类里没有连载剧，「追更榜」只收电视剧 / 动漫——换「新片榜」或「热播榜」看看'
      : '这个分类暂时没有足够的数据上榜';

    let firstItem = null;
    let detailBox = null;
    // 悬停时按 id 取回整条数据，不必再请求；每次进入榜单页重建一份
    const byId = new Map();
    rankById = byId;
    const fill = (v) => {
      if (!detailBox) detailBox = document.getElementById('rankDetail');
      if (!detailBox || !v) return;
      detailBox.innerHTML = detailHtml(v);
      document.querySelectorAll('.rank-rows .rr.on').forEach((el) => el.classList.remove('on'));
      const row = document.querySelector('.rank-rows .rr[data-id="' + v.id + '"]');
      if (row) row.classList.add('on');
    };

    // 榜单也走统一滚动触底加载：服务端 /rank 按 page/size 切片，rank 是全局名次。
    mountInfiniteList({
      headHtml,
      tailHtml,
      gridClass: 'rank-rows rank-list',
      cardHtml: rankRow,
      emptyText,
      fetchPage: (page) =>
        api(`/rank?type=${cur}&cat=${encodeURIComponent(cat)}&page=${page}&size=24`).then((d) => {
          ((d && d.items) || []).forEach((v) => byId.set(String(v.id), v));
          if (!firstItem && d && d.items && d.items.length) {
            firstItem = d.items[0];
            // 列表插进 DOM 后再填右侧详情（同一帧内完成，不会闪）
            requestAnimationFrame(() => fill(firstItem));
          }
          return d;
        }),
    });

    // 悬停左侧行 → 右侧换成那一部（点击仍然直达播放页）
    // 监听挂在 $app 上（它不被 innerHTML 换掉），所以只绑一次；
    // 每次重新渲染只替换 filler，避免重复绑监听叠出一堆闭包。
    rankFill = fill;
    if (!rankHoverBound) {
      rankHoverBound = true;
      $app.addEventListener('mouseover', (e) => {
        const row = e.target.closest && e.target.closest('.rank-rows .rr');
        if (!row || !rankFill) return;
        const v = rankById.get(String(row.getAttribute('data-id')));
        if (v) rankFill(v);
      });
    }
  }

  /* ---------- 搜索 ---------- */
  function searchResultHtml(q, d) {
    let html = `<div style="margin:8px 0 14px;color:var(--muted)">“${esc(q)}” 共 ${d.total} 条结果</div>`;
    if (d.items.length) html += `<div class="grid">${d.items.map(card).join('')}</div>`;
    else html += emptyState('🔍', '本站没有找到相关影片', '正在向采集源补充，稍等一下；也可以换个关键词试试',
      '<a class="btn sm" href="#/rank/hot">看看热播榜</a>');
    return html;
  }

  /* 本站搜不到（或结果很少）时，拿关键词去采集源搜一遍并入库，之后本地就能搜到 */
  let searchCollecting = false;
  let searchListCtrl = null; // 当前搜索结果的滚动加载器，回源补充后 reload 第 1 页
  async function collectFromSources(q, force) {
    const box = document.getElementById('searchExt');
    if (!box || searchCollecting) return;
    searchCollecting = true;
    box.innerHTML = `<div class="search-ext"><span>🔄 正在向采集源搜索「${esc(q)}」…</span></div>`;
    let r = null;
    try {
      r = await apiSend('/search/collect', { q, force: !!force });
    } catch (e) {
      box.innerHTML = `<div class="search-ext"><span>采集源请求失败</span><button id="scBtn">重试</button></div>`;
      bindScBtn(q);
      searchCollecting = false;
      return;
    }
    if (r && r.total > 0) {
      // 回源已入库，让滚动加载器从第 1 页重拉（不再整块替换 DOM，避免破坏触底加载状态）。
      // 命中 5 分钟节流时结果是上次的缓存，库里早就有了，不必再空刷一遍。
      if (!r.cached && searchListCtrl && searchListCtrl.reload) searchListCtrl.reload();
      box.innerHTML = `<div class="search-ext"><span>✨ 已从采集源补充 ${r.total} 部（新增 ${
        r.created
      } / 更新 ${r.updated}）</span><button id="scBtn">再搜一次</button></div>`;
    } else {
      box.innerHTML = `<div class="search-ext"><span>采集源里也没有「${esc(
        q,
      )}」</span><button id="scBtn">再搜一次</button></div>`;
    }
    bindScBtn(q);
    searchCollecting = false;
  }
  function bindScBtn(q) {
    const btn = document.getElementById('scBtn');
    if (btn) btn.onclick = () => collectFromSources(q, true);
  }

  function searchPageHead(q) {
    return (
      `<form class="search-page-form" id="searchPageForm">` +
      `<input class="search-page-input" id="sq" type="search" value="${esc(q)}" ` +
      `placeholder="搜索影片 / 演员" autocomplete="off" enterkeyhint="search" aria-label="搜索影片或演员">` +
      `<button class="btn" type="submit">搜索</button></form>`
    );
  }

  function recentSearchHtml() {
    const list = recentSearches();
    if (!list.length) return '';
    return (
      `<section class="search-recent" id="searchRecent" aria-label="最近搜索">` +
      `<div class="search-recent-head"><b>最近搜索</b>` +
      `<button class="search-recent-clear" id="searchRecentClear" type="button" ` +
      `aria-label="清空最近搜索">清空</button></div>` +
      `<div class="search-recent-list">` +
      list
        .map(
          (item) =>
            `<button class="search-recent-chip" type="button" data-q="${esc(item)}">${esc(item)}</button>`,
        )
        .join('') +
      `</div></section>`
    );
  }

  function bindSearchPage() {
    const form = document.getElementById('searchPageForm');
    if (form) {
      form.onsubmit = (e) => {
        e.preventDefault();
        goSearch(document.getElementById('sq').value);
      };
    }
    const clear = document.getElementById('searchRecentClear');
    if (clear) {
      clear.onclick = () => {
        clearRecentSearches();
        const box = document.getElementById('searchRecent');
        if (box) box.remove();
      };
    }
    $app.querySelectorAll('.search-recent-chip').forEach((btn) => {
      btn.onclick = () => goSearch(btn.dataset.q || '');
    });
  }

  async function renderSearch(params) {
    searchListCtrl = null;
    const q = rememberSearch(
      String(params.get('q') || '')
        .replace(/\s+/g, ' ')
        .trim(),
    );
    const headHtml = searchPageHead(q);
    if (!q) {
      $app.innerHTML = headHtml + recentSearchHtml();
      bindSearchPage();
      return;
    }

    // 搜索结果走滚动加载；搜索框（headHtml）与提示区（tailHtml）不随翻页重建。
    let first = true;
    searchListCtrl = mountInfiniteList({
      headHtml,
      tailHtml: `<div id="searchExt"></div>`,
      cardHtml: card,
      emptyText: '本站暂时没有，正在向采集源补充；也可以换个关键词或看看热播榜',
      fetchPage: (page) => api(
        `/search?q=${encodeURIComponent(q)}&page=${page}&size=24&dedupe=1`,
      ).then((d) => {
        if (first) {
          first = false;
          // 本地结果先出画，后台并行扇出补源。以前要「本地结果 < 3」才补，
          // 搜到 5 条就永远看不到全网其它片；而且为了判断条数还多发一次
          // /search?size=1，白等一个 RTT。服务端按关键词 5 分钟节流，不会反复打源站。
          setTimeout(() => collectFromSources(q, false), 0);
        }
        return d;
      }),
    });
    bindSearchPage();
  }

