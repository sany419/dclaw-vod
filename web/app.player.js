'use strict';
  let activePlayerSession = 0;
  let activePlayerCleanup = null;
  let playRenderSeq = 0;
  /** 离开播放页时彻底清理（setupPlayer 注册的完整清理：停播/销毁 HLS/清定时器/移除 video） */
  function teardownPlayer() {
    playRenderSeq += 1;
    if (activePlayerCleanup) {
      const fn = activePlayerCleanup;
      activePlayerCleanup = null;
      try { fn(); } catch (e) {}
    }
    destroyHls();
  }
  const MEDIA_SESSION_ACTIONS = [
    'play',
    'pause',
    'seekbackward',
    'seekforward',
    'seekto',
    'previoustrack',
    'nexttrack',
  ];

  function candidateLineKey(c) {
    if (!c) return '';
    return [Number(c.videoId) || 0, c.sourceName || '', c.lineName || '', c.variant || ''].join('|');
  }

  function preferredLineKey(mainId) {
    try {
      return localStorage.getItem('dc.goodline.' + mainId) || '';
    } catch (e) {
      return '';
    }
  }

  function rememberPreferredLine(mainId, key) {
    if (!mainId || !key) return;
    try {
      localStorage.setItem('dc.goodline.' + mainId, key);
    } catch (e) {}
  }

  function forgetPreferredLine(mainId, key) {
    if (!mainId || !key || preferredLineKey(mainId) !== key) return;
    try {
      localStorage.removeItem('dc.goodline.' + mainId);
    } catch (e) {}
  }

  function absoluteMediaUrl(src) {
    if (!src) return '';
    try {
      return new URL(src, location.href).href;
    } catch (e) {
      return '';
    }
  }

  /* ---------- 播放页（固定主源 + 人工换源）---------- */
  async function renderPlay(id) {
    teardownPlayer();
    const myRender = ++playRenderSeq;
    $app.innerHTML = skeletonHome();
    // 打开视频只请求一次详情：后端 /api/videos/:id 已把 playLines 换成固定主源的线路。
    // 不再逐条测速、不再跨源聚合；其它源只在用户点「换源」时才按需加载。
    let detail = null;
    try {
      detail = await api(`/videos/${id}`);
    } catch (e) {
      if (myRender === playRenderSeq) $app.innerHTML = errorState('影片详情没拉到，可能已被删除或服务暂时不可用');
      return;
    }
    if (myRender !== playRenderSeq) return;
    const v = detail && detail.video ? detail.video : null;

    // /api/videos/:id 已返回全部采集源的线路（每条带 sourceId/sourceName/isPrimary/videoId），
    // 这里按来源站分组还原成 d.sources；主源排第一，打开即播主源第一条。
    const grouped = new Map();
    for (const l of detail.playLines || []) {
      const sid = l.sourceId || 0;
      if (!grouped.has(sid)) {
        grouped.set(sid, {
          videoId: l.videoId,
          sourceId: sid,
          sourceName: l.sourceName || '本站',
          isPrimary: !!l.isPrimary,
          playLines: [],
        });
      }
      grouped.get(sid).playLines.push(l);
    }
    const sources = [...grouped.values()].sort(
      (a, b) => Number(b.isPrimary) - Number(a.isPrimary),
    );
    const d = {
      primarySourceId: (detail.primarySource || {}).sourceId || 0,
      sources,
    };
    const mainVideoId = sources[0] ? sources[0].videoId : id;

    // 断点续播 + 收藏状态（拿不到就当新片）
    await prepareOwnerSync().catch(() => {});
    const dev = encodeURIComponent(deviceId());
    const [resume, favIds] = await Promise.all([
      api(`/history/${mainVideoId}?device=${dev}`).catch(() => null),
      api(`/favorites/ids?device=${dev}`).catch(() => ({ ids: [] })),
    ]);
    if (myRender !== playRenderSeq) return;
    const favorited = (favIds.ids || []).some((x) => Number(x) === Number(mainVideoId));

    // 扁平化所有候选线路
    const candidates = [];
    d.sources.forEach((s) => {
      (s.playLines || []).forEach((l) => {
            if (l.episodes && l.episodes.length)
              candidates.push({
                sourceName: s.sourceName,
                lineName: l.name,
                variant: l.variant || '',
                videoId: s.videoId,
                episodes: l.episodes,
              });
      });
    });

    const related = (detail && detail.related) || [];
    // 侧栏用的缩略图：优先横版图，裂图再走豆瓣代理，两次都失败就隐藏（露出底色，不留破图）
    const miniImg = (r) => {
      const p = r.backdrop || r.poster || '';
      const fb = (
        '/api/poster?title=' + encodeURIComponent(String(r.title || '')) + (r.year ? '&year=' + r.year : '')
      ).replace(/'/g, '%27');
      const onerr = `if(!this.dataset.fb){this.dataset.fb=1;this.src='${fb}'}else{this.classList.add('img-dead')}`;
      return `<img src="${esc(p || fb)}" ${IMG_ATTR} alt="" onerror="${onerr}">`;
    };
    // 「喜欢这部的人也喜欢」放在播放器右侧，用小横条列表而不是整行大卡片
    const relHtml = related.length
      ? `<section class="side-panel"><div class="sp-head">喜欢这部的人也喜欢</div><div class="rel-mini">${related
          .slice(0, 8)
          .map((r) => {
            const meta = [r.year, r.categoryName, r.remarks].filter(Boolean).join(' · ');
            return `<a href="#/play/${r.id}"><span class="rm-thumb">${miniImg(r)}</span>
              <span class="rm-info"><span class="rm-title">${esc(r.title || '')}</span>
              <span class="rm-meta">${esc(meta)}</span></span></a>`;
          })
          .join('')}</div></section>`
      : '';

    let head = '';
    if (v) {
      const tagArr = splitList(v.tags);
      const actorArr = splitList(v.actors);
      const dirArr = splitList(v.director);
      const rating = Number(v.rating) || 0;
      const scoreHtml =
        rating > 0 ? `<span class="score" title="本站评分">${rating.toFixed(1)}</span>` : '';
      const baseTags = [v.year, v.area, v.lang, v.remarks]
        .filter(Boolean)
        .map((t) => `<span>${esc(t)}</span>`)
        .join('');
      const tagChips = tagArr
        .slice(0, 12)
        .map((t) => `<a class="d-tag" href="#/tag/${encodeURIComponent(t)}">${esc(t)}</a>`)
        .join('');
      const actorLinks = actorArr
        .slice(0, 12)
        .map((a) => `<a class="d-person" href="#/person/${encodeURIComponent(a)}">${esc(a)}</a>`)
        .join('');
      const dirLinks = dirArr
        .slice(0, 6)
        .map((a) => `<a class="d-person" href="#/person/${encodeURIComponent(a)}">${esc(a)}</a>`)
        .join('');
      head = `<div class="page-head"><div class="poster">${poster({ poster: v.poster })}</div>
        <div class="meta"><h1>${esc(v.title)}${scoreHtml}</h1>
        <div class="ph-actions">
          <button class="fav-btn${favorited ? ' on' : ''}" id="favBtn">${
            favorited ? '★ 已收藏' : '☆ 收藏'
          }</button>
        </div>
        ${v.subTitle ? `<div class="ph-sub">${esc(v.subTitle)}</div>` : ''}
        ${resume && resume.position > 10 ? `<div class="resume-tip">上次看到第 ${resume.episodeIndex + 1} 集 ${fmtPos(resume.position)}，已自动续播</div>` : ''}
        <div class="tags">${baseTags}</div>
        ${dirLinks ? `<div class="d-row"><b>导演</b><div class="d-list">${dirLinks}</div></div>` : ''}
        ${actorLinks ? `<div class="d-row"><b>主演</b><div class="d-list">${actorLinks}</div></div>` : ''}
        ${tagChips ? `<div class="d-row"><b>类型</b><div class="d-list">${tagChips}</div></div>` : ''}
        ${v.description ? `<p class="d-desc">${esc(v.description)}</p>` : ''}</div></div>`;
    }
    // 单栏：海报+信息（豆瓣式）→ 满宽播放器 → 选集/播放源在下，猜你喜欢在最下面
    $app.innerHTML =
      `<div class="play-layout">` +
      `<div class="play-main">` +
      head +
      `<div class="play-stage">` +
      `<div class="player-wrap"><video id="video" controls playsinline webkit-playsinline x5-playsinline x5-video-player-type="h5" x5-video-player-fullscreen="true"></video>` +
      `<button class="pf-orient" type="button" id="pfOrient" aria-label="旋转画面" title="旋转画面90°">↻ 旋转</button>` +
      `<div class="pf-bar">` +
      `<button class="pf-pip" type="button" id="pfPip" aria-label="画中画" title="画中画" hidden>画中画</button>` +
      `<button class="pf-more" type="button" id="pfMore" aria-label="播放功能">&#8942;</button>` +
      `<div class="pf-menu" id="pfMenu" hidden>` +
      `<button class="pf-menu-item" type="button" data-func="ep">选集</button>` +
      `<button class="pf-menu-item" type="button" data-func="src">换源</button>` +
      `<button class="pf-menu-item" type="button" data-func="scale">屏幕比例</button>` +
      `</div></div>` +
      `<div class="pf-panel" id="pfPanel" hidden></div>` +
      `<div class="np-tip" id="npTip" hidden></div></div>` +
      `<aside class="play-rel">${relHtml}</aside>` +
      `</div>` +
      `<div class="play-tools">` +
      `<span class="pt-auto on" id="ptAuto" role="switch" aria-checked="true"><i></i>自动连播</span>` +
      `<div class="dl-bar"><button class="dl-btn" id="dlBtn" type="button">⬇ 下载本集到 NAS</button>` +
      `<button class="dl-btn alt" id="dlAllBtn" type="button">⬇ 下载整部</button>` +
      `<span class="dl-msg" id="dlMsg"></span></div></div>` +
      `<div class="play-under">` +
      `<div class="pu-main">` +
      `<section class="side-panel"><div class="sp-head">播放源<span class="sp-sub">优先上次成功线路</span></div>` +
      `<div class="source-bar" id="verBar" style="display:none"></div>` +
      `<div class="source-bar" id="srcBar">${candidates
        .map(
          (c, i) =>
            `<div class="chip ${i === 0 ? 'active' : ''}" data-i="${i}">${esc(
              c.sourceName,
            )}·${esc(c.lineName)}</div>`,
        )
        .join('')}</div>` +
      `<div class="refresh-bar" id="refreshBar"></div>` +
      `<div class="pu-ep" id="panelEp"><div id="epBox"></div></div></section>` +
      `</div>` +
      `</div>` +
      `</div>` +
      `<div class="play-sticky" id="playSticky"><button type="button">▶ ${
        resume && resume.position > 10
          ? '继续播放 · 第 ' + (resume.episodeIndex + 1) + ' 集 ' + fmtPos(resume.position)
          : '立即播放'
      }</button></div>` +
      `</div>`;

    if (typeof initStickyPlay === 'function') initStickyPlay();
    const favBtn = document.getElementById('favBtn');
    if (favBtn) {
      favBtn.onclick = async () => {
        try {
          const r = await apiSend('/favorites', {
            deviceId: deviceId(),
            videoId: mainVideoId,
            action: 'toggle',
          });
          favBtn.classList.toggle('on', !!r.favorited);
          favBtn.textContent = r.favorited ? '★ 已收藏' : '☆ 收藏';
        } catch (e) {}
      };
    }

    const video = document.getElementById('video');

    // 播放器上方不再放全屏按钮：<video controls> 自带的控制条里已经有全屏切换，
    // 悬浮按钮是重复的，还会挡住画面。

    try { await loadScript('/hls.min.js'); } catch (e) {}
    if (myRender !== playRenderSeq || !video.isConnected) return;
    setupPlayer(video, candidates, resume, id, v);
  }

  let hls = null;
  function destroyHls() {
    if (hls) {
      try { hls.destroy(); } catch (e) {}
      hls = null;
    }
  }
  async function setupPlayer(video, candidates, resume, mainId, mediaMeta) {
    if (activePlayerCleanup) {
      try {
        activePlayerCleanup();
      } catch (e) {}
    }
    const playerSession = ++activePlayerSession;
    const mediaSession = navigator.mediaSession || null;
    let goodLineListener = null;
    let goodLineTimer = 0;

    /* ── /videos/:id 已一次性返回全部采集源，候选线路即全量，无需再按需拉「换源」── */
    // 候选线路即全量，无需再按需拉「换源」——声明到 setupPlayer 作用域，
    // 否则在 'use strict' 下赋值未声明变量会抛 ReferenceError，导致整个播放器初始化崩溃
    //（既无法播放，也无法切换源）。
    let otherSourcesLoaded = true;
    let otherSourcesBusy = false;
    /* ── 自动换源熔断 ──
     * 旧逻辑：hls 任意 fatal / video.onerror 都直接 nextCandidate()，而 nextCandidate
     * 会在候选源之间无限绕圈。代理一次分片抖动就会 fatal → 换源 → 新源又要重新加载 →
     * 再 fatal，表现为「没几秒又自动换源」，播得好好的也会被切走。
     * 现在：① 一旦真正起播就不再自动换源；② 网络抖动交给 hls.js 自己恢复；
     * ③ 自动换源最多 2 次且间隔 ≥8s；④ 世代令牌屏蔽旧实例的迟到错误。 */
    const MAX_AUTO_SWITCH = 2;
    const MIN_SWITCH_GAP = 8000;
    let autoSwitches = 0;
    let lastAutoSwitchAt = 0;
    let startedPlaying = false;
    let loadToken = 0;
    let recoverNet = 0;
    let recoverMedia = 0;
    /** 起播看门狗：坏源不再让用户干等（hls 自身超时×重试能拖到一分钟以上） */
    let slowTipTimer = null;
    let startFailTimer = null;

    function clearMediaSession() {
      if (!mediaSession) return;
      for (const name of MEDIA_SESSION_ACTIONS) {
        try { mediaSession.setActionHandler(name, null); } catch (e) {}
      }
      try { mediaSession.metadata = null; } catch (e) {}
      try { mediaSession.playbackState = 'none'; } catch (e) {}
    }
    /** 完整清理：作废回调、清定时器、销毁 HLS、暂停并清空/移除 video。
     *  只靠 innerHTML 换页移除 video 不够，安卓上解码面会残留盖住新页面。 */
    function cleanupPlayer() {
      loadToken += 1;
      try { disarmGoodLine(); } catch (e) {}
      for (const t of [slowTipTimer, startFailTimer]) if (t) clearTimeout(t);
      try { if (npTimer) clearTimeout(npTimer); } catch (e) {}
      destroyHls();
      try { video.pause(); } catch (e) {}
      video.onerror = null;
      video.removeAttribute('src');
      try { video.load(); } catch (e) {}
      if (video.parentElement) video.parentElement.classList.remove('fs-fixed');
      video.remove();
      clearMediaSession();
      try { window.removeEventListener('hashchange', onPlayerHashChange); } catch (e) {}
      if (activePlayerCleanup === cleanupPlayer) activePlayerCleanup = null;
    }
    activePlayerCleanup = cleanupPlayer;

    function setMediaAction(name, handler) {
      if (!mediaSession) return;
      try { mediaSession.setActionHandler(name, handler); } catch (e) {}
    }
    function mediaSeek(delta) {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      try {
        video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + delta));
      } catch (e) {}
    }
    function switchEpisodeBy(delta) {
      const c = candidates[curIdx];
      if (!c) return;
      const next = curEpIndex + delta;
      if (next >= 0 && next < c.episodes.length) loadCandidate(curIdx, next, false);
    }
    function syncMediaPlaybackState() {
      if (!mediaSession) return;
      try {
        mediaSession.playbackState = video.ended ? 'none' : video.paused ? 'paused' : 'playing';
      } catch (e) {}
    }
    function syncMediaPositionState() {
      if (!mediaSession || !Number.isFinite(video.duration) || video.duration <= 0) return;
      try {
        mediaSession.setPositionState({
          duration: video.duration,
          playbackRate: video.playbackRate || 1,
          position: Math.max(0, Math.min(video.duration, video.currentTime || 0)),
        });
      } catch (e) {}
    }
    function updateMediaMetadata(c, ep) {
      if (!mediaSession) return;
      if (window.MediaMetadata) {
        const posterSrc = absoluteMediaUrl(
          (mediaMeta && (mediaMeta.poster || mediaMeta.backdrop)) || '',
        );
        const epName = ep && ep.name ? String(ep.name) : '';
        const title = (mediaMeta && mediaMeta.title) || document.title || '影库';
        try {
          mediaSession.metadata = new MediaMetadata({
            title: epName ? `${epName} · ${title}` : title,
            artist: (mediaMeta && (mediaMeta.categoryName || mediaMeta.year)) || '影库',
            album: c ? `${c.sourceName || '本站'} · ${c.lineName || ''}` : '影库',
            artwork: posterSrc ? [{ src: posterSrc }] : [],
          });
        } catch (e) {}
      }
      syncMediaPlaybackState();
      syncMediaPositionState();
    }

    setMediaAction('play', () => video.play().catch(() => {}));
    setMediaAction('pause', () => video.pause());
    setMediaAction('seekbackward', (d) => mediaSeek(-((d && d.seekOffset) || 10)));
    setMediaAction('seekforward', (d) => mediaSeek((d && d.seekOffset) || 10));
    setMediaAction('seekto', (d) => {
      if (!d || !Number.isFinite(Number(d.seekTime))) return;
      try { video.currentTime = Number(d.seekTime); } catch (e) {}
    });
    setMediaAction('previoustrack', () => switchEpisodeBy(-1));
    setMediaAction('nexttrack', () => switchEpisodeBy(1));
    video.addEventListener('play', syncMediaPlaybackState);
    video.addEventListener('pause', syncMediaPlaybackState);
    video.addEventListener('ended', syncMediaPlaybackState);
    video.addEventListener('timeupdate', syncMediaPositionState);
    video.addEventListener('loadedmetadata', syncMediaPositionState);
    video.addEventListener('durationchange', syncMediaPositionState);

    /* 画中画：标准浏览器走 Picture-in-Picture API，Safari 走 webkit presentation mode。 */
    const pfPip = document.getElementById('pfPip');
    if (pfPip) {
      const standardPip =
        document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function';
      const webkitPip =
        typeof video.webkitSetPresentationMode === 'function' &&
        (typeof video.webkitSupportsPresentationMode === 'function'
          ? video.webkitSupportsPresentationMode('picture-in-picture')
          : !!video.webkitSupportsPresentationMode);
      if (standardPip || webkitPip) {
        pfPip.hidden = false;
        const renderPipState = () => {
          const on = standardPip
            ? document.pictureInPictureElement === video
            : video.webkitPresentationMode === 'picture-in-picture';
          pfPip.classList.toggle('on', on);
          pfPip.textContent = on ? '退出画中画' : '画中画';
          pfPip.setAttribute('aria-pressed', on ? 'true' : 'false');
        };
        pfPip.onclick = async (ev) => {
          ev.stopPropagation();
          try {
            if (standardPip) {
              if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
              else await video.requestPictureInPicture();
            } else {
              video.webkitSetPresentationMode(
                video.webkitPresentationMode === 'picture-in-picture'
                  ? 'inline'
                  : 'picture-in-picture',
              );
            }
          } catch (e) {
            hintNp('当前浏览器暂时无法进入画中画，请先开始播放后再试');
          }
          renderPipState();
        };
        video.addEventListener('enterpictureinpicture', renderPipState);
        video.addEventListener('leavepictureinpicture', renderPipState);
        video.addEventListener('webkitpresentationmodechanged', renderPipState);
        renderPipState();
      }
    }

    function disarmGoodLine() {
      clearTimeout(goodLineTimer);
      goodLineTimer = 0;
      if (goodLineListener) {
        video.removeEventListener('playing', goodLineListener);
        goodLineListener = null;
      }
    }
    function armGoodLine(i, myToken) {
      disarmGoodLine();
      goodLineListener = () => {
        if (myToken !== loadToken || document.getElementById('video') !== video) return;
        goodLineTimer = setTimeout(() => {
          if (myToken !== loadToken || document.getElementById('video') !== video) return;
          if (video.readyState < 2 || video.paused) return;
          rememberPreferredLine(mainId, candidateLineKey(candidates[i]));
        }, 800);
      };
      video.addEventListener('playing', goodLineListener, { once: true });
    }

    const onPlayerHashChange = () => {
      if (activePlayerSession !== playerSession) {
        window.removeEventListener('hashchange', onPlayerHashChange);
        return;
      }
      if (/^#\/play\//.test(location.hash)) return;
      cleanupPlayer();
    };
    window.addEventListener('hashchange', onPlayerHashChange);

    function markStarted() {
      startedPlaying = true;
      autoSwitches = 0;
      recoverNet = 0;
      recoverMedia = 0;
      // 注意：这里不要 clear 起播看门狗的定时器。
      // 切源瞬间旧视频会补发一次 playing，若在这里清掉，新源的看门狗就永远不会响
      // （表现为「点了坏源一直转圈/一直等」）。定时器回调里已按「清单是否拿到」判断。
    }
    video.addEventListener('playing', markStarted);
    video.addEventListener('timeupdate', () => {
      // readyState 兜底：切源瞬间旧视频的 timeupdate 可能残留旧进度，别误判成已起播
      if (!startedPlaying && video.readyState >= 3 && !video.paused && video.currentTime > 1)
        markStarted();
    });

    // 固定主源：打开视频不测速、不探测、不排序，直接播主源第一条线路。
    // 换源完全由用户点线路条完成（「换源」按钮才按需拉其它采集源）。
    const probes = candidates.map((_, i) => ({ i, ok: true, mp4: false, ms: 0 }));
    const probeOf = (i) => probes.find((p) => p.i === i);
    /** 本轮已经确认播不出来的源：换源时自动跳过，省得一个坏源一个坏源地试 */
    const failedIdx = new Set();
    const good = candidates.map((_, i) => i);
    const fallback = good;
    const savedLineKey = preferredLineKey(mainId);
    const savedLineIdx = savedLineKey
      ? candidates.findIndex((c) => candidateLineKey(c) === savedLineKey)
      : -1;
    let curIdx = savedLineIdx >= 0 ? savedLineIdx : 0;
    let curEpIndex = 0;
    // 断点：只有「恢复的那一集」才需要跳转
    const resumeEp = resume && Number.isFinite(Number(resume.episodeIndex)) ? Number(resume.episodeIndex) : 0;
    const resumePos = resume && Number(resume.position) > 10 ? Number(resume.position) : 0;
    let pendingSeek = 0;

    function applySeek() {
      if (pendingSeek > 0) {
        try {
          video.currentTime = pendingSeek;
        } catch (e) {}
        pendingSeek = 0;
      }
    }
    video.addEventListener('loadedmetadata', applySeek);

    // 进度上报：10 秒一次，暂停/离开页面时用 sendBeacon 兜底
    let lastReport = 0;
    function reportProgress(beacon) {
      const c = candidates[curIdx];
      if (!c || !video.duration || video.currentTime < 5) return;
      const body = {
        deviceId: deviceId(),
        videoId: c.videoId,
        lineIndex: curIdx,
        episodeIndex: curEpIndex,
        position: Math.floor(video.currentTime),
        duration: Math.floor(video.duration || 0),
      };
      if (beacon && navigator.sendBeacon) {
        try {
          navigator.sendBeacon(
            API_BASE + '/history',
            new Blob([JSON.stringify(body)], { type: 'application/json' }),
          );
          return;
        } catch (e) {}
      }
      apiSend('/history', body).catch(() => {});
    }
    video.addEventListener('timeupdate', () => {
      const now = Date.now();
      if (now - lastReport < 10000) return;
      lastReport = now;
      reportProgress(false);
    });
    video.addEventListener('pause', () => reportProgress(false));
    window.addEventListener('pagehide', () => reportProgress(true));

    /* ── 配音版本切换：同一部片有国语 / 原声 / 粤语时给一排切换按钮 ── */
    let curVariant = '';
    function visibleIdx() {
      const out = [];
      candidates.forEach((c, i) => {
        if (!curVariant || c.variant === curVariant) out.push(i);
      });
      return out;
    }
    function renderVerBar() {
      const box = document.getElementById('verBar');
      if (!box) return;
      const vs = [];
      candidates.forEach((c) => {
        if (c.variant && vs.indexOf(c.variant) < 0) vs.push(c.variant);
      });
      if (vs.length < 2) {
        box.style.display = 'none';
        box.innerHTML = '';
        return;
      }
      box.style.display = '';
      box.innerHTML =
        `<span class="vlab">配音版本</span>` +
        ['']
          .concat(vs)
          .map((v) => `<div class="chip ${v === curVariant ? 'active' : ''}" data-v="${esc(v)}">${esc(v || '全部')}</div>`)
          .join('');
      box.querySelectorAll('.chip').forEach((ch) => {
        ch.onclick = () => {
          curVariant = ch.dataset.v || '';
          renderVerBar();
          renderSrcBar();
          const vis = visibleIdx();
          if (vis.length && vis.indexOf(curIdx) < 0) loadCandidate(vis[0], curEpIndex);
        };
      });
    }

    function renderEps(c, i, epIndex) {
      const box = document.getElementById('epBox');
      const total = c.episodes.length;
      const GROUP = 50;
      // 集数多时按 50 一组分段，默认定位到当前播放集所在组，不用滚半天找集
      let group = total > GROUP ? Math.floor((epIndex || 0) / GROUP) : 0;
      const draw = () => {
        const from = group * GROUP;
        const slice = total > GROUP ? c.episodes.slice(from, from + GROUP) : c.episodes;
        const tabs = total > GROUP
          ? `<div class="ep-groups">${Array.from(
              { length: Math.ceil(total / GROUP) },
              (_, g) => `<button type="button" class="ep-group${g === group ? ' on' : ''}" data-g="${g}">${
                g * GROUP + 1}–${Math.min(total, (g + 1) * GROUP)}</button>`,
            ).join('')}</div>`
          : '';
        box.innerHTML = `<div class="sp-head">选集<span class="sp-sub">共 ${total} 集</span></div>` +
          tabs +
          `<div class="episodes">${slice
            .map((e, k) => {
              const j = from + k;
              return `<div class="ep ${j === epIndex ? 'active' : ''}" data-j="${j}" tabindex="-1">${esc(e.name)}</div>`;
            })
            .join('')}</div>`;
        box.querySelectorAll('.ep').forEach((ep) => {
          ep.onclick = () => loadCandidate(i, +ep.dataset.j);
        });
        box.querySelectorAll('.ep-group').forEach((btn) => {
          btn.onclick = () => { group = +btn.dataset.g; draw(); };
        });
      };
      draw();
    }

    /** 把「换不换源」交回用户：不自动消失，避免播放器在后台自己反复切 */
    function offerManualSwitch(reason) {
      hideNp();
      if (!npTip) return;
      npTip.hidden = false;
      npTip.innerHTML =
        `<div class="np-line"><b>线路无法播放</b> ${esc(reason || '当前源加载失败')}</div>` +
        `<div class="np-btns"><button class="np-go" type="button">换一个播放源</button>` +
        `<button class="np-cancel" type="button">重试当前源</button></div>`;
      const go = npTip.querySelector('.np-go');
      const retry = npTip.querySelector('.np-cancel');
      if (go) go.onclick = () => { hideNp(); nextCandidate(false); };
      if (retry) retry.onclick = () => { hideNp(); loadCandidate(curIdx, curEpIndex, false); };
    }

    function handlePlayError(reason, myToken) {
      if (myToken !== loadToken) return;                       // 旧实例迟到的错误
      if (document.getElementById('video') !== video) return;  // 已离开播放页
      // 记下这条播不出来的源，用户点「换一个播放源」时直接跳过它
      failedIdx.add(curIdx);
      disarmGoodLine();
      forgetPreferredLine(mainId, candidateLineKey(candidates[curIdx]));
      // 固定主源策略：任何播放失败都不自动换源，只把「换源 / 重试」交给用户。
      // 自动换源曾把用户刚手动选好的线路又切走，正是「切换源后无法播放」的主因之一。
      offerManualSwitch(reason);
    }

    function loadCandidate(i, epIndex, auto) {
      hideNp();
      disarmGoodLine();
      const myToken = ++loadToken;
      startedPlaying = false;
      recoverNet = 0;
      recoverMedia = 0;
      // 坏源快进快出：以前清单超时 20s × 重试 4 次，点到一个挂掉的源要干等一分钟以上。
      // 现在 12 秒没画面先给一句提示，20 秒仍没起播就直接弹「换源」并停掉这次加载。
      clearTimeout(slowTipTimer);
      clearTimeout(startFailTimer);
      let failFired = false;
      slowTipTimer = setTimeout(() => {
        if (myToken !== loadToken) return;
        const gotManifest = !!(hls && hls.levels && hls.levels.length > 0);
        if (gotManifest && startedPlaying) return;
        hintNp('这条线路响应慢，仍在尝试…（可点上方其它源）');
      }, 12000);
      startFailTimer = setTimeout(() => {
        if (myToken !== loadToken || failFired) return;
        // 判断依据用「清单有没有拉到」，不要用 startedPlaying：
        // 切源瞬间旧视频还在播，timeupdate 兜底会把 startedPlaying 误判成 true，
        // 看门狗就永远不会响（之前点坏源一直干等就是这个原因）。
        // 仅在 hls.js 路径、且清单 20 秒都没拉到时才判死源（真实失效）；
        // mp4 / 原生 HLS 走 video.onerror，不在此误判；清单已到只是慢/解码中则保持静默
        // （画面往往已经出来，用户实测），不再弹「很慢/已停止自动换源」这类误报。
        if (hls && !(hls.levels && hls.levels.length > 0)) {
          failFired = true;
          try { destroyHls(); } catch (e) {}
          try { video.removeAttribute('src'); video.load(); } catch (e) {}
          handlePlayError('这条线路 20 秒没有拉到清单（源可能已失效）', myToken);
        }
      }, 20000);
      // 用户主动换源/选集 = 新一轮，重置配额；自动换源则不重置（累计封顶）
      if (!auto) { autoSwitches = 0; lastAutoSwitchAt = 0; }
      curIdx = i;
      curEpIndex = epIndex || 0;
      // 正在尝试的源先解除「坏源」标记：能起来就留在可用集合里
      failedIdx.delete(i);
      const c = candidates[i];
      if (!c) return;
      const ep = c.episodes[curEpIndex];
      if (!ep) return;
      const url = ep.url;
      const proxy = '/api/play?url=' + encodeURIComponent(url);
      // 只有首集才续播，手动选集从 0 开始
      pendingSeek = curEpIndex === resumeEp ? resumePos : 0;
      // 切源先停掉旧画面：否则旧视频继续播，看着像「换源没生效」，
      // 而且会把下面看门狗的「是否已起播」判断带偏。
      try { video.pause(); } catch (e) {}
      destroyHls();
      document.querySelectorAll('#srcBar .chip').forEach((ch) =>
        ch.classList.toggle('active', +ch.dataset.i === i),
      );
      video.onerror = null;
      updateMediaMetadata(c, ep);
      armGoodLine(i, myToken);
      const isMp4 = /\.mp4(\?|$)/i.test(url);
      if (isMp4) {
        video.src = proxy;
        video.play().catch(() => {});
        video.onerror = () => handlePlayError('视频加载失败', myToken);
        applySeek();
      } else if (window.Hls && window.Hls.isSupported()) {
        // 放宽播放器自身重试：以前网络抖一下就 fatal → 立刻换源
        const player = new Hls({
          maxBufferLength: 20,
          enableWorker: true,
          lowLatencyMode: false,
          manifestLoadingTimeOut: 8000,
          manifestLoadingMaxRetry: 1,
          manifestLoadingRetryDelay: 1000,
          levelLoadingTimeOut: 20000,
          levelLoadingMaxRetry: 4,
          fragLoadingTimeOut: 30000,
          fragLoadingMaxRetry: 8,
          fragLoadingRetryDelay: 1000,
        });
        hls = player;
        player.loadSource(proxy);
        player.attachMedia(video);
        player.on(Hls.Events.MANIFEST_PARSED, () => {
          if (myToken !== loadToken) return;
          applySeek();
          video.play().catch(() => {});
        });
        player.on(Hls.Events.ERROR, (_e, data) => {
          if (myToken !== loadToken || !data || !data.fatal) return;
          const t = data.type || '';
          const d = data.details || '';
          // 解码/缓冲错误 → 播放器自恢复，最多 2 次
          if (t === 'mediaError' && recoverMedia < 2) {
            recoverMedia++;
            try { player.recoverMediaError(); } catch (e) {}
            return;
          }
          // 分片/清单的瞬时网络抖动 → 重新拉，最多 3 次，不换源
          if (t === 'networkError' && recoverNet < 3 &&
              /fragLoad|levelLoad|keyLoad|manifestLoadTimeOut/i.test(d)) {
            recoverNet++;
            try { player.startLoad(); } catch (e) {}
            return;
          }
          handlePlayError('线路加载失败（' + (d || t || '未知') + '）', myToken);
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = proxy;
        video.play().catch(() => {});
        video.onerror = () => handlePlayError('视频加载失败', myToken);
        applySeek();
      } else {
        handlePlayError('浏览器不支持该视频格式', myToken);
      }
      renderEps(c, i, curEpIndex);
    }

    function nextCandidate(auto) {
      const avail = good.length ? good : fallback;
      if (!avail.length) { offerManualSwitch('没有可用的播放源'); return; }
      const idx = avail.indexOf(curIdx);
      // 跳过本轮已经确认失败的源，别让用户挨个去试坏源
      let next = -1;
      const rememberedKey = preferredLineKey(mainId);
      const rememberedIdx = rememberedKey
        ? candidates.findIndex((c) => candidateLineKey(c) === rememberedKey)
        : -1;
      if (
        rememberedIdx >= 0 &&
        rememberedIdx !== curIdx &&
        avail.indexOf(rememberedIdx) >= 0 &&
        !failedIdx.has(rememberedIdx)
      ) {
        next = rememberedIdx;
      } else {
        for (let k = 1; k <= avail.length; k++) {
          const cand = avail[(idx + k) % avail.length];
          if (cand === curIdx) continue;
          if (!failedIdx.has(cand)) { next = cand; break; }
        }
      }
      if (next < 0) {
        failedIdx.clear();
        offerManualSwitch('所有播放源都试过了，可能源站暂时不可用');
        return;
      }
      loadCandidate(next, curEpIndex, auto);
      if (auto) hintNp('当前源无响应，已自动换源（' + autoSwitches + '/' + MAX_AUTO_SWITCH + '）');
    }

    /* ── 倍速功能已全站下线：不再提供档位按钮，清掉历史记忆，固定 1x ── */
    try {
      localStorage.removeItem('dc.rate');
      video.defaultPlaybackRate = 1;
      video.preservesPitch = true;
    } catch (e) {}

    /* ── 自动连播：本集播完 5 秒后自动下一集（可关、可取消） ── */
    let autoNext = localStorage.getItem('dc.autoplay') !== '0';
    const ptAuto = document.getElementById('ptAuto');
    function renderAuto() {
      if (!ptAuto) return;
      ptAuto.classList.toggle('on', autoNext);
      ptAuto.setAttribute('aria-checked', autoNext ? 'true' : 'false');
    }
    if (ptAuto) {
      ptAuto.onclick = () => {
        autoNext = !autoNext;
        localStorage.setItem('dc.autoplay', autoNext ? '1' : '0');
        renderAuto();
      };
    }
    renderAuto();

    const npTip = document.getElementById('npTip');
    let npTimer = 0;
    function hideNp() {
      if (npTimer) {
        clearTimeout(npTimer);
        npTimer = 0;
      }
      if (npTip) {
        npTip.hidden = true;
        npTip.innerHTML = '';
      }
    }
    function hintNp(msg) {
      hideNp();
      if (!npTip) return;
      npTip.hidden = false;
      npTip.innerHTML = `<div class="np-line">${esc(msg)}</div>`;
      npTimer = setTimeout(hideNp, 3200);
    }
    function startNp(next) {
      hideNp();
      const c = candidates[curIdx];
      if (!c || !npTip) {
        loadCandidate(curIdx, next);
        return;
      }
      const e = c.episodes[next];
      const nm = (e && e.name) || '第 ' + (next + 1) + ' 集';
      // 连播前先把进度落到下一集的 0 秒，免得下次进来还停在上一集结尾
      const markNext = () => {
        const cc = candidates[curIdx];
        if (!cc) return;
        apiSend('/history', {
          deviceId: deviceId(),
          videoId: cc.videoId,
          lineIndex: curIdx,
          episodeIndex: next,
          position: 0,
          duration: 0,
        }).catch(() => {});
      };
      let left = 5;
      npTip.hidden = false;
      npTip.innerHTML =
        `<div class="np-line"><b>即将播放</b>${esc(nm)}</div>` +
        `<div class="np-sub"><span id="npSec">${left}</span> 秒后自动连播</div>` +
        `<div class="np-btns"><button class="np-go" type="button">立即播放</button>` +
        `<button class="np-cancel" type="button">取消</button></div>`;
      const go = npTip.querySelector('.np-go');
      const cancel = npTip.querySelector('.np-cancel');
      if (go)
        go.onclick = () => {
          markNext();
          loadCandidate(curIdx, next);
        };
      if (cancel) cancel.onclick = hideNp;
      const tick = () => {
        left -= 1;
        const s = document.getElementById('npSec');
        if (s) s.textContent = String(Math.max(0, left));
        if (left <= 0) {
          markNext();
          loadCandidate(curIdx, next);
        } else npTimer = setTimeout(tick, 1000);
      };
      npTimer = setTimeout(tick, 1000);
    }
    video.addEventListener('ended', () => {
      const c = candidates[curIdx];
      if (!c) return;
      reportProgress(false);
      const next = curEpIndex + 1;
      if (next >= c.episodes.length) {
        hintNp('已是最后一集，已播完全部 ' + c.episodes.length + ' 集');
        return;
      }
      if (!autoNext) {
        hintNp('已关闭自动连播，可在下方选集继续观看');
        return;
      }
      startNp(next);
    });

    /* ── 播放器功能键：右上角 ⋮ → 子菜单（选集 / 换源 / 屏幕比例）──
     * 只在全屏态显示：非全屏时页面里本来就有播放源与选集列表，不必重复。
     * 无底色、靠右、宽度按文字自适应；点子项再打开共用二级面板。
     * 比例用 object-fit 四档：contain 完整显示 / cover 等比铺满裁切 /
     * fill 拉伸到 16:9 或 4:3 框；结果记在 localStorage，全屏态同样生效。 */
    const SCALE_NAMES = ['完整显示', '铺满屏幕', '16:9 标准', '4:3 标准'];
    const SCALE_SHORT = ['完整', '铺满', '16:9', '4:3'];
    const pfWrap = video.parentElement;
    const pfPanel = document.getElementById('pfPanel');
    const pfMore = document.getElementById('pfMore');
    const pfMenu = document.getElementById('pfMenu');
    let scaleMode = 0;
    try {
      scaleMode = Math.max(0, Math.min(3, parseInt(localStorage.getItem('dc.scale'), 10) || 0));
    } catch (e) {}

    function applyScale(m) {
      scaleMode = Math.max(0, Math.min(3, m | 0));
      try { localStorage.setItem('dc.scale', String(scaleMode)); } catch (e) {}
      const fit = scaleMode === 0 ? 'contain' : scaleMode === 1 ? 'cover' : 'fill';
      // 内联 important：覆盖 .fs-fixed video 的 object-fit:contain，让全屏态也能切
      video.style.setProperty('object-fit', fit, 'important');
      // 4:3 需要把容器比例一起改掉；CSS 用 :not(.fs-fixed) 保证全屏仍由 flex 撑满
      if (pfWrap) pfWrap.classList.toggle('pf-43', scaleMode === 3);
      const mi = pfMenu && pfMenu.querySelector('[data-func="scale"]');
      if (mi) mi.textContent = '屏幕比例 · ' + SCALE_SHORT[scaleMode];
    }
    applyScale(scaleMode);

    /* ── 横竖屏切换（全屏态，电脑上也可用的「竖屏观看」）──
     * 桌面屏幕物理上转不了，所以「竖屏」= 在全屏里把画面摆成居中的 9:16 竖条，
     * 两侧留黑边，像电脑上刷竖屏短视频；「横屏」= 画面铺满整个视口。
     * 常驻按钮一眼可见、一点即切；状态记 localStorage，进全屏时自动套用。 */
    let verticalMode = false;
    try { verticalMode = localStorage.getItem('dc.vertical') === '1'; } catch (e) {}
    const pfOrient = document.getElementById('pfOrient');
    function applyVertical() {
      if (pfWrap) pfWrap.classList.toggle('pf-vertical', verticalMode);
      if (pfOrient) pfOrient.classList.toggle('on', verticalMode);
    }
    applyVertical();
    // 旋转按钮只在全屏态显示（见 CSS），点一下把画面旋转90°，再点还原。
    if (pfOrient) {
      pfOrient.onclick = (ev) => {
        ev.stopPropagation();
        verticalMode = !verticalMode;
        try { localStorage.setItem('dc.vertical', verticalMode ? '1' : '0'); } catch (e) {}
        applyVertical();
      };
    }

    let pfOpen = '';
    let pfEpGroup = null;
    function closePf() {
      pfOpen = '';
      if (pfPanel) pfPanel.hidden = true;
      if (pfMenu) pfMenu.hidden = true;
      if (pfMore) pfMore.classList.remove('on');
    }
    function renderPf(which) {
      if (!pfPanel) return;
      pfOpen = which;
      if (pfMenu) pfMenu.hidden = true;
      if (pfMore) pfMore.classList.add('on');
      let html = '';
      if (which === 'ep') {
        const c = candidates[curIdx];
        const eps = c ? c.episodes : [];
        // 全屏选集同样按 50 分组，默认当前集所在组
        const G = 50;
        if (pfEpGroup == null || pfEpGroup * G >= eps.length)
          pfEpGroup = eps.length > G ? Math.floor(curEpIndex / G) : 0;
        const from = pfEpGroup * G;
        const slice = eps.length > G ? eps.slice(from, from + G) : eps;
        const tabs = eps.length > G
          ? `<div class="ep-groups pf-groups">${Array.from(
              { length: Math.ceil(eps.length / G) },
              (_, g) => `<button type="button" class="ep-group${g === pfEpGroup ? ' on' : ''}" data-pfg="${g}">${
                g * G + 1}–${Math.min(eps.length, (g + 1) * G)}</button>`,
            ).join('')}</div>`
          : '';
        html =
          `<div class="pf-head">选集<span>共 ${eps.length} 集</span></div>` + tabs +
          `<div class="pf-grid">${slice
            .map((e, k) => `<button class="pf-item ${from + k === curEpIndex ? 'on' : ''}" type="button" data-ep="${from + k}">${esc(e.name)}</button>`)
            .join('')}</div>`;
      } else if (which === 'src') {
        html =
          `<div class="pf-head">换源<span>共 ${candidates.length} 条线路</span></div>` +
          `<div class="pf-list">${candidates
            .map((c, i) => `<button class="pf-item wide ${i === curIdx ? 'on' : ''}" type="button" data-src="${i}">${esc(c.sourceName)}·${esc(c.lineName)}</button>`)
            .join('')}</div>`;
      } else {
        html =
          `<div class="pf-head">画面比例<span>当前 ${SCALE_NAMES[scaleMode]}</span></div>` +
          `<div class="pf-list">${SCALE_NAMES
            .map((n, i) => `<button class="pf-item wide ${i === scaleMode ? 'on' : ''}" type="button" data-scale="${i}">${n}</button>`)
            .join('')}</div>`;
      }
      pfPanel.innerHTML = html;
      pfPanel.hidden = false;
      pfPanel.querySelectorAll('[data-pfg]').forEach((b) => {
        b.onclick = () => { pfEpGroup = +b.dataset.pfg; renderPf('ep'); };
      });
      pfPanel.querySelectorAll('[data-ep]').forEach((b) => {
        b.onclick = () => { closePf(); loadCandidate(curIdx, +b.dataset.ep, false); };
      });
      pfPanel.querySelectorAll('[data-src]').forEach((b) => {
        b.onclick = () => { closePf(); loadCandidate(+b.dataset.src, curEpIndex, false); };
      });
      pfPanel.querySelectorAll('[data-scale]').forEach((b) => {
        b.onclick = () => { applyScale(+b.dataset.scale); renderPf('scale'); };
      });
    }
    if (pfMore) {
      pfMore.onclick = (ev) => {
        ev.stopPropagation();
        if (pfOpen) { closePf(); return; }
        const show = pfMenu.hidden;
        pfMenu.hidden = !show;
        pfMore.classList.toggle('on', show);
      };
    }
    if (pfMenu) {
      pfMenu.querySelectorAll('.pf-menu-item').forEach((b) => {
        b.onclick = (ev) => { ev.stopPropagation(); renderPf(b.dataset.func); };
      });
    }
    // 点播放器画面收起子菜单与面板
    video.addEventListener('click', () => {
      if (pfOpen || (pfMenu && !pfMenu.hidden)) closePf();
    });

    document.querySelectorAll('#srcBar .chip').forEach((ch) => {
      ch.onclick = () => loadCandidate(+ch.dataset.i, curEpIndex);
    });
    // 有断点就从上次那一集开始
    loadCandidate(curIdx, resumeEp);

    /* ── 剧集更新：进页面自动回源一次，拿到最新几集 ──
     * 后端有 60 秒节流，频繁进出不会反复打源站；
     * 更新只重建选集列表，不 reload 播放器，正在看的内容不受影响。 */
    let refreshing = false;
    function rfTip(html, bind) {
      const b = document.getElementById('refreshBar');
      if (!b) return;
      b.innerHTML = html;
      if (bind) {
        const btn = document.getElementById('rfBtn');
        if (btn) btn.onclick = () => doRefresh(true);
      }
    }
    // 人工换源：只有用户主动点「⇄ 换源」才去请求其它采集源的线路，
    // 打开视频时绝不拉这张列表（原来一进播放页就跨 12 个源聚合 + 测速）。
    // 注：otherSourcesLoaded / otherSourcesBusy 已提升到 setupPlayer 作用域（初始即 true）。
    async function loadMoreSources() {
      if (otherSourcesLoaded || otherSourcesBusy) return;
      otherSourcesBusy = true;
      renderSrcBar();
      try {
        const nd = await api(`/videos/${mainId}/sources`);
        let added = 0;
        (nd.sources || []).forEach((s) => {
          (s.playLines || []).forEach((l) => {
            if (!l.episodes || !l.episodes.length) return;
            const name = s.sourceName || '本站';
            const ln = l.name || '';
            const dup = candidates.some(
              (c) =>
                c.sourceName === name &&
                c.lineName === ln &&
                Number(c.videoId) === Number(s.videoId),
            );
            if (dup) return;
            candidates.push({
              sourceName: name,
              lineName: ln,
              variant: l.variant || '',
              videoId: s.videoId,
              episodes: l.episodes,
            });
            added += 1;
          });
        });
        otherSourcesLoaded = true;
        // 主源线路保持在前，新线路追加到后面；同步候选索引，手动「换一个播放源」也能遍历到
        good.length = 0;
        candidates.forEach((_, i) => good.push(i));
        renderSrcBar();
        rfTip(
          added
            ? `<span class="rf-ok">已载入 ${added} 条其它线路，点上方线路即可切换</span>`
            : '<span class="rf-idle">这部片暂未收录其它采集源</span>',
        );
      } catch (e) {
        otherSourcesLoaded = false;
        rfTip('<span class="rf-err">换源列表加载失败，可再点一次「换源」重试</span>');
      } finally {
        otherSourcesBusy = false;
        renderSrcBar();
      }
    }

    function renderSrcBar() {
      const bar = document.getElementById('srcBar');
      if (!bar) return;
      const chips = visibleIdx()
        .map((i) => {
          const c = candidates[i];
          const bad = probeOf(i) && !probeOf(i).ok ? ' bad' : '';
          return `<div class="chip ${i === curIdx ? 'active' : ''}${bad}" data-i="${i}">${esc(
            c.sourceName,
          )}·${esc(c.lineName)}</div>`;
        })
        .join('');
      const more = otherSourcesBusy
        ? '<div class="chip chip-more">加载中…</div>'
        : otherSourcesLoaded
          ? ''
          : '<div class="chip chip-more" data-more="1">⇄ 换源</div>';
      bar.innerHTML = chips + more;
      bar.querySelectorAll('.chip').forEach((ch) => {
        if (ch.dataset.more) {
          ch.onclick = () => loadMoreSources();
          return;
        }
        ch.onclick = () => loadCandidate(+ch.dataset.i, curEpIndex);
      });
    }
    renderSrcBar();
    renderVerBar();

    /* ── 下载本集到 NAS（服务端 ffmpeg 落盘到固定目录）── */
    const dlBtn = document.getElementById('dlBtn');
    const dlMsg = document.getElementById('dlMsg');
    function setDlMsg(html) {
      if (dlMsg) dlMsg.innerHTML = html;
    }
    function pollDownload(jobId, label) {
      let closed = 0;
      const tick = async () => {
        try {
          const j = await api('/download/status/' + jobId, { quiet: true, nocache: true });
          if (j.status === 'running') {
            setDlMsg(
              '⏳ 下载中：' +
                esc(j.file) +
                ' · 已下载 ' +
                fmtSize(j.bytes) +
                (j.time ? ' · 已处理 ' + esc(j.time) : '') +
                (j.altSource ? ' · 取自「' + esc(j.altSource) + '」' : '') +
                (j.note ? ' · ' + esc(j.note) : '') +
                '<span class="dl-dir"> → ' +
                esc(j.dir) +
                '</span>',
            );
            setTimeout(tick, 2000);
            return;
          }
          if (j.status === 'done') {
            setDlMsg(
              '✅ 下载完成：' +
                esc(j.file) +
                '（' +
                fmtSize(j.bytes) +
                '）' +
                (j.altSource ? ' · 取自「' + esc(j.altSource) + '」' : '') +
                (j.note ? ' · ' + esc(j.note) : '') +
                '<span class="dl-dir"> → ' +
                esc(j.dir) +
                '</span>',
            );
          } else {
            setDlMsg('<span class="dl-err">❌ 下载失败：' + esc(j.error || '未知错误') + '</span>');
          }
          if (dlBtn) {
            dlBtn.disabled = false;
            dlBtn.textContent = label;
          }
        } catch (e) {
          // 任务不存在（服务重启后内存任务会丢）→ 停止轮询，别一直打 404
          if (e && (e.status === 404 || /不存在|expired/i.test(e.message || ''))) {
            setDlMsg(
              '<span class="dl-err">任务进度已失效（服务重启或已完成），请到「下载」页或 NAS 下载目录查看结果</span>',
            );
          } else if (closed < 3) {
            closed++;
            setTimeout(tick, 3000);
            return;
          } else {
            setDlMsg('<span class="dl-err">状态查询失败：' + esc(e.message) + '</span>');
          }
          if (dlBtn) {
            dlBtn.disabled = false;
            dlBtn.textContent = label;
          }
        }
      };
      setTimeout(tick, 1500);
    }
    if (dlBtn) {
      dlBtn.onclick = async () => {
        const c = candidates[curIdx];
        const ep = c && c.episodes[curEpIndex];
        if (!ep || !ep.id) {
          setDlMsg('<span class="dl-err">当前集没有可下载的地址</span>');
          return;
        }
        const label = dlBtn.textContent;
        dlBtn.disabled = true;
        dlBtn.textContent = '⏳ 创建任务…';
        setDlMsg('');
        try {
          // 用「当前线路所属的 videoId」而非页面主 id：同名不同源的合并线路各自属于不同的影片记录
          const targetId = Number(c.videoId) || mainId;
          const r = await apiSend('/videos/' + targetId + '/download', { episodeId: Number(ep.id) });
          if (r.status === 'error') {
            setDlMsg('<span class="dl-err">下载失败：' + esc(r.error || '') + '</span>');
            dlBtn.disabled = false;
            dlBtn.textContent = label;
            return;
          }
          dlBtn.textContent = '⬇ 下载中…';
          setDlMsg(
            '⏳ 已开始下载：' +
              esc(r.file) +
              (r.altSource ? ' · 取自「' + esc(r.altSource) + '」' : '') +
              '<span class="dl-dir"> → ' +
              esc(r.dir) +
              '</span>',
          );
          pollDownload(r.id, label);
        } catch (e) {
          setDlMsg('<span class="dl-err">下载失败：' + esc(e.message) + '</span>');
          dlBtn.disabled = false;
          dlBtn.textContent = label;
        }
      };
    }

    /* ── 一键下载整部（排队执行，进度在后台「下载」页看）── */
    const dlAllBtn = document.getElementById('dlAllBtn');
    if (dlAllBtn) {
      dlAllBtn.onclick = async () => {
        const label = dlAllBtn.textContent;
        dlAllBtn.disabled = true;
        dlAllBtn.textContent = '⏳ 加入队列…';
        setDlMsg('');
        try {
          const r = await apiSend('/videos/' + mainId + '/download-all', {});
          dlAllBtn.textContent = label;
          dlAllBtn.disabled = false;
          setDlMsg(
            '✅ 已加入下载队列：共 ' +
              r.total +
              ' 集，排队 ' +
              r.queued +
              ' 集' +
              (r.skipped ? '，已在下载中/完成 ' + r.skipped + ' 集' : '') +
              (r.failedCount ? '，' + r.failedCount + ' 集没有可用直链' : '') +
              ' · 进度看后台「下载」页',
          );
        } catch (e) {
          dlAllBtn.textContent = label;
          dlAllBtn.disabled = false;
          setDlMsg('<span class="dl-err">整部下载失败：' + esc(e.message) + '</span>');
        }
      };
    }

    /* 重新进入播放页时，把「已经在下 / 已经下完」的状态显示出来。
       下载是跑在 NAS 上的独立进程，离开页面不会中断，这里只是把状态接回去，
       免得看到按钮回到初始样子就以为任务被取消了。 */
    async function syncDlState() {
      const c = candidates[curIdx];
      const ep = c && c.episodes[curEpIndex];
      const want = ep && ep.id ? Number(ep.id) : 0;
      if (!want || !dlBtn) return;
      try {
        const info = await api('/download/info', { quiet: true, nocache: true });
        const mine = (info.jobs || []).filter((j) => Number(j.episodeId) === want);
        const active = mine.find((j) => j.status === 'running' || j.status === 'queued');
        if (active) {
          dlBtn.disabled = true;
          dlBtn.textContent = active.status === 'running' ? '⬇ 下载中…' : '⏳ 排队中…';
          pollDownload(active.id, '⬇ 下载本集到 NAS');
          return;
        }
        if (mine.some((j) => j.status === 'done')) {
          dlBtn.disabled = false;
          dlBtn.textContent = '✅ 已下载（再点可重下）';
        }
      } catch (e) {
        /* 拿不到任务列表不影响播放 */
      }
    }
    setTimeout(syncDlState, 800);

    async function doRefresh(force) {
      if (refreshing) return;
      refreshing = true;
      rfTip('<span class="rf-ing">🔄 正在向采集源检查更新…</span>');
      // 重新拉选源栏；返回本次新增的可播线路条数
      async function pullSources(showTip) {
        const nd = await api(`/videos/${mainId}/sources`);
        const nc = [];
        (nd.sources || []).forEach((s) => {
          (s.playLines || []).forEach((l) => {
            if (l.episodes && l.episodes.length)
              nc.push({
                sourceName: s.sourceName,
                lineName: l.name,
                variant: l.variant || '',
                videoId: s.videoId,
                episodes: l.episodes,
              });
          });
        });
        const grew = nc.length - candidates.length;
        if (grew > 0) {
          // 只换数据源，不打断当前播放
          candidates.length = 0;
          nc.forEach((c) => candidates.push(c));
          if (curIdx >= candidates.length) curIdx = 0;
          renderSrcBar();
          renderEps(candidates[curIdx], curIdx, curEpIndex);
        }
        if (showTip) {
          if (grew > 0) {
            rfTip(
              `<span class="rf-new">✨ 已接入 ${grew} 条新线路，共 ${nc.length} 条可选</span> <button class="rf-btn" id="rfBtn">🔄 再检查</button>`,
              true,
            );
          } else {
            rfTip(
              `<span class="rf-ok">已扫完全部采集源，共 ${nc.length || 1} 条线路</span> <button class="rf-btn" id="rfBtn">🔄 再检查</button>`,
              true,
            );
          }
        }
        return grew;
      }
      try {
        const r = await apiSend('/videos/' + mainId + '/refresh', { force: !!force });
        if (r && r.reason === 'not-collected') {
          rfTip('<span class="rf-idle">该片非采集来源，无需检查更新</span>');
        } else if (r && r.added > 0) {
          await pullSources(false);
          rfTip(
            `<span class="rf-new">✨ 已同步采集源，新增 ${r.added} 集（共 ${
              candidates[curIdx] ? candidates[curIdx].episodes.length : r.episodes
            } 集）</span> <button class="rf-btn" id="rfBtn">🔄 再检查</button>`,
            true,
          );
        } else if (r && r.discovering) {
          rfTip('<span class="rf-ing">🔄 正在向其余采集源找片源…</span>');
        } else {
          const n = (r && r.episodes) || (candidates[curIdx] ? candidates[curIdx].episodes.length : 0);
          rfTip(
            `<span class="rf-ok">已是最新，共 ${n} 集</span> <button class="rf-btn" id="rfBtn">🔄 再检查</button>`,
            true,
          );
        }
        // 服务端正在后台搜其余源，过几秒再拉一次选源栏
        if (r && r.discovering) setTimeout(() => pullSources(true).catch(() => {}), 9000);
      } catch (e) {
        rfTip(
          '<span class="rf-err">检查更新失败（源站暂时不可用）</span> <button class="rf-btn" id="rfBtn">🔄 重试</button>',
          true,
        );
      }
      refreshing = false;
    }
    // 打开视频不再自动回源刷新：原来一进播放页就打一遍所有采集源 + 后台跨源发现。
    // 追剧更新改由用户点「检查更新」手动触发，播放只加载固定主源。
    rfTip('<button class="rf-btn" id="rfBtn">🔄 检查更新</button>', true);
  }

