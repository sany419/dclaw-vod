'use strict';
  /* ---------- 排版升级 UI 模块 ----------
     移动端底栏+分类抽屉 / 骨架屏 / 空状态 / 搜索建议 / 首页轮播氛围 /
     详情页吸底播放 / 电视方向键焦点导航。classic script 全局作用域，
     在 app.core.js 之后、app.list.js 之前加载；函数都在运行时被调用。 */

  /* ---------- 骨架屏 ---------- */
  function skeletonCards(n) {
    let s = '';
    for (let i = 0; i < (n || 12); i++)
      s += '<div class="sk-card"><div class="sk-poster"></div><div class="sk-line"></div><div class="sk-line short"></div></div>';
    return `<div class="sk-grid" aria-hidden="true">${s}</div><div class="sr-only">加载中…</div>`;
  }
  function skeletonHome() {
    return '<div class="sk-hero" aria-hidden="true"></div>' + skeletonCards(8);
  }

  /* ---------- 空 / 错误状态 ---------- */
  function emptyState(icon, title, desc, btnHtml) {
    return `<div class="empty-state"><div class="es-ico">${icon || '🎬'}</div>` +
      `<div class="es-t">${esc(title || '暂无内容')}</div>` +
      (desc ? `<div class="es-d">${esc(desc)}</div>` : '') +
      (btnHtml ? `<div class="es-btns">${btnHtml}</div>` : '') + '</div>';
  }
  function errorState(desc) {
    return emptyState('⚠️', '加载失败', desc || '网络或服务暂时不可用，稍后再试',
      '<button class="btn sm" type="button" onclick="location.reload()">重新加载</button>' +
      '<a class="btn sm ghost" href="#/">回首页</a>');
  }

  /* ---------- 移动端底部导航 + 分类抽屉 ---------- */
  function syncBottomNav() {
    const path = (location.hash.slice(1) || '/').split('?')[0];
    document.querySelectorAll('.bottom-nav a[data-route]').forEach((a) => {
      const r = a.getAttribute('data-route');
      let on = false;
      if (r === '/') on = path === '/';
      else if (r === '/cat') on = path.indexOf('/cat/') === 0;
      else on = path === r || path.indexOf(r + '/') === 0;
      a.classList.toggle('active', on);
    });
  }
  function renderCatDrawer() {
    const box = document.getElementById('catDrawerList');
    if (!box) return;
    const cats = (SITE && SITE.categories) || [];
    box.innerHTML = cats.length
      ? cats.map((c) => {
          const key = String(c.slug || c.id);
          return `<a href="#/cat/${esc(key)}">${esc(c.name)}</a>`;
        }).join('')
      : '<div class="cd-empty">分类加载中…</div>';
  }
  function closeCatDrawer() {
    const d = document.getElementById('catDrawer');
    const o = document.getElementById('catOverlay');
    if (d) d.classList.remove('open');
    if (o) o.classList.remove('open');
  }
  function initBottomNav() {
    const btn = document.getElementById('bnCats');
    const drawer = document.getElementById('catDrawer');
    const overlay = document.getElementById('catOverlay');
    if (!btn || !drawer) return;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      renderCatDrawer();
      drawer.classList.toggle('open');
      if (overlay) overlay.classList.toggle('open', drawer.classList.contains('open'));
    });
    if (overlay) overlay.addEventListener('click', closeCatDrawer);
    drawer.addEventListener('click', (e) => {
      if (e.target.closest('a')) closeCatDrawer();
    });
    window.addEventListener('hashchange', () => { closeCatDrawer(); syncBottomNav(); });
    syncBottomNav();
  }

  /* ---------- 搜索建议下拉 ---------- */
  let hotSearchCache = null;
  function initSearchSuggest() {
    const input = document.getElementById('searchInput');
    const box = document.getElementById('searchSuggest');
    const form = document.getElementById('searchForm');
    if (!input || !box || !form) return;
    let timer = 0;
    let seq = 0;
    let activeIdx = -1;
    let items = []; // {href, label} 键盘可选的条目

    const hide = () => { box.classList.remove('open'); activeIdx = -1; };
    const show = (html, list) => {
      items = list || [];
      activeIdx = -1;
      box.innerHTML = html;
      box.classList.toggle('open', !!html);
    };
    const markActive = () => {
      box.querySelectorAll('.ss-item').forEach((el, i) =>
        el.classList.toggle('on', i === activeIdx));
      const cur = box.querySelector('.ss-item.on');
      if (cur) cur.scrollIntoView({ block: 'nearest' });
    };

    async function showIdle() {
      // 空输入：最近搜索 + 热门（榜单前 8，缓存一次）
      const recent = recentSearches();
      if (!hotSearchCache) {
        try {
          const d = await api('/rank?type=hot&page=1&size=8');
          hotSearchCache = (d.items || []).map((v) => v.title).filter(Boolean);
        } catch (e) { hotSearchCache = []; }
      }
      if (document.activeElement !== input || input.value.trim()) return;
      const list = [];
      let html = '';
      if (recent.length) {
        html += '<div class="ss-head">最近搜索</div>' + recent.map((q) => {
          list.push({ q });
          return `<button type="button" class="ss-item ss-chip" data-q="${esc(q)}">🕘 ${esc(q)}</button>`;
        }).join('');
      }
      if (hotSearchCache.length) {
        html += '<div class="ss-head">热门搜索</div>' + hotSearchCache.map((q) => {
          list.push({ q });
          return `<button type="button" class="ss-item ss-chip" data-q="${esc(q)}">🔥 ${esc(q)}</button>`;
        }).join('');
      }
      show(html, list);
    }

    async function suggest(q) {
      const my = ++seq;
      try {
        const d = await api(`/search?q=${encodeURIComponent(q)}&page=1&size=8&dedupe=1`);
        if (my !== seq || document.activeElement !== input) return;
        const rows = (d.items || []).slice(0, 8);
        if (!rows.length) { hide(); return; }
        const list = rows.map((v) => ({ href: '#/play/' + v.id }));
        const html = rows.map((v) => {
          const sub = [v.year, v.categoryName, v.remarks].filter(Boolean).map(esc).join(' · ');
          return `<a class="ss-item" href="#/play/${v.id}"><span class="ss-t">${esc(v.title)}</span>` +
            (sub ? `<span class="ss-s">${sub}</span>` : '') + '</a>';
        }).join('');
        show(html, list);
      } catch (e) {
        if (my === seq) hide();
      }
    }

    input.addEventListener('input', () => {
      const q = input.value.trim();
      clearTimeout(timer);
      if (!q) { seq += 1; showIdle(); return; }
      timer = setTimeout(() => suggest(q), 250); // 防抖，省请求也避开搜索限流
    });
    input.addEventListener('focus', () => {
      if (!input.value.trim()) showIdle();
      else if (box.innerHTML) box.classList.add('open');
    });
    input.addEventListener('keydown', (e) => {
      if (!box.classList.contains('open') || !items.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        activeIdx = e.key === 'ArrowDown'
          ? Math.min(items.length - 1, activeIdx + 1)
          : Math.max(-1, activeIdx - 1);
        markActive();
      } else if (e.key === 'Enter' && activeIdx >= 0) {
        e.preventDefault();
        const it = items[activeIdx];
        hide();
        if (it.href) location.hash = it.href;
        else if (it.q) goSearch(it.q);
      } else if (e.key === 'Escape') {
        hide();
      }
    });
    box.addEventListener('mousedown', (e) => {
      // mousedown 先于 input blur，点建议不会被关掉
      const chip = e.target.closest('.ss-chip');
      if (chip) {
        e.preventDefault();
        hide();
        goSearch(chip.getAttribute('data-q') || '');
      } else if (e.target.closest('a')) {
        hide();
      }
    });
    document.addEventListener('click', (e) => {
      if (!form.contains(e.target)) hide();
    });
    window.addEventListener('hashchange', hide);
  }

  /* ---------- 首页轮播氛围背景 + 自动轮换 ---------- */
  let heroTimer = 0;
  function startHeroRotation(slides) {
    clearInterval(heroTimer);
    heroTimer = 0;
    const wrap = document.getElementById('heroWrap');
    if (!wrap || !slides || slides.length < 2) return;
    let idx = 0;
    const bg = wrap.querySelector('.hero-bg');
    const slot = wrap.querySelector('.hero-slot');
    const dots = wrap.querySelectorAll('.hero-dots button');
    const applyBg = (v) => {
      if (!bg) return;
      const url = v.backdrop || v.poster || '';
      bg.style.backgroundImage = url ? `url(${JSON.stringify(url)})` : '';
    };
    applyBg(slides[0]);
    const go = (n) => {
      idx = (n + slides.length) % slides.length;
      const v = slides[idx];
      slot.classList.add('fade');
      setTimeout(() => {
        slot.innerHTML = bigHero(v);
        slot.classList.remove('fade');
        applyBg(v);
        dots.forEach((d, i) => d.classList.toggle('on', i === idx));
      }, 220);
    };
    dots.forEach((d, i) => { d.onclick = (e) => { e.preventDefault(); go(i); restart(); }; });
    const restart = () => {
      clearInterval(heroTimer);
      heroTimer = setInterval(() => {
        if (!document.body.contains(wrap)) { clearInterval(heroTimer); heroTimer = 0; return; }
        if (document.hidden) return;
        go(idx + 1);
      }, 6000);
    };
    wrap.addEventListener('mouseenter', () => clearInterval(heroTimer));
    wrap.addEventListener('mouseleave', restart);
    wrap.addEventListener('touchstart', () => clearInterval(heroTimer), { passive: true });
    restart();
  }

  /* ---------- 详情页吸底播放（移动端） ---------- */
  function initStickyPlay() {
    const bar = document.getElementById('playSticky');
    const video = document.getElementById('video');
    if (!bar || !video) return;
    const btn = bar.querySelector('button');
    if (btn) btn.onclick = () => {
      video.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const p = video.play && video.play();
      if (p && p.catch) p.catch(() => {});
    };
    // 播放器在视口内时收起吸底条，不挡画面和控制条
    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver((entries) => {
        entries.forEach((en) => bar.classList.toggle('hide', en.isIntersecting));
      }, { threshold: 0.35 });
      io.observe(video);
    }
  }

  /* ---------- 电视端方向键焦点导航（空间导航） ----------
     只在焦点不在输入框时接管方向键；桌面正常 Tab/打字不受影响。
     .ep/.chip 等 div 按钮靠 Enter/Space 触发 click。 */
  function initSpatialNav() {
    const SEL = 'a[href],button:not([disabled]),.ep,.chip,.live-ch,.live-g,[tabindex]';
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return null;
      if (r.bottom < 0 || r.top > window.innerHeight) {
        // 视口外但在滚动容器里：仍允许作为目标（focus 会自动滚过去），
        // 但限制在上下一屏半内，避免跳太远
        if (r.top > window.innerHeight * 2.5 || r.bottom < -window.innerHeight * 1.5) return null;
      }
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return null;
      return r;
    };
    document.addEventListener('keydown', (e) => {
      const t = e.target;
      const tag = t && t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const cur = document.activeElement;
      if ((e.key === 'Enter' || e.key === ' ') && cur && cur !== document.body &&
          cur.classList && (cur.classList.contains('ep') || cur.classList.contains('chip') ||
          cur.classList.contains('live-ch') || cur.classList.contains('live-g'))) {
        e.preventDefault();
        cur.click();
        return;
      }
      const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!dir) return;
      // 视频播放中方向键留给播放器（快进/音量），焦点在 video 上不接管
      if (cur && cur.tagName === 'VIDEO') return;
      const els = [...document.querySelectorAll(SEL)]
        .filter((el) => el.offsetParent !== null || el.classList.contains('bottom-nav'));
      const curRect = cur && cur !== document.body ? visible(cur) : null;
      if (!curRect) {
        // 还没有焦点：方向键先落到第一个卡片/导航
        const first = els.find((el) => el.classList.contains('card')) || els[0];
        if (first) { e.preventDefault(); first.focus(); }
        return;
      }
      const cx = curRect.left + curRect.width / 2;
      const cy = curRect.top + curRect.height / 2;
      let best = null;
      let bestScore = Infinity;
      for (const el of els) {
        if (el === cur) continue;
        const r = visible(el);
        if (!r) continue;
        const dx = (r.left + r.width / 2) - cx;
        const dy = (r.top + r.height / 2) - cy;
        const along = dx * dir[0] + dy * dir[1];
        if (along <= 4) continue; // 必须在目标方向上
        const cross = Math.abs(dx * dir[1] - dy * dir[0]);
        const score = along + cross * 2.2; // 同行/同列优先
        if (score < bestScore) { bestScore = score; best = el; }
      }
      if (best) {
        e.preventDefault();
        if (!best.hasAttribute('tabindex') && best.tagName !== 'A' && best.tagName !== 'BUTTON')
          best.setAttribute('tabindex', '-1');
        best.focus({ preventScroll: false });
      }
    });
  }
