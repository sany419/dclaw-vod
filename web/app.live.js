'use strict';
  /* ---------- 直播（IPTV）---------- */
  let liveHls = null;
  let liveMts = null;
  let liveVideoEl = null;
  let livePlaySeq = 0;
  let liveRenderSeq = 0;
  function destroyLiveHls() {
    if (liveHls) {
      try { liveHls.destroy(); } catch (e) {}
      liveHls = null;
    }
    if (liveMts) {
      try { liveMts.pause(); } catch (e) {}
      try { liveMts.unload(); } catch (e) {}
      try { liveMts.detachMediaElement(); } catch (e) {}
      try { liveMts.destroy(); } catch (e) {}
      liveMts = null;
    }
  }
  /** 离开直播页时彻底清理：销毁 HLS/mpegts、暂停并清空 video、移除元素。
   *  只靠 innerHTML 换页移除 video 不够——安卓浏览器上解码面（Surface）不会随
   *  DOM 移除而清除，直播画面会残留在新页面上、声音也可能继续。 */
  function teardownLive() {
    livePlaySeq += 1;
    liveRenderSeq += 1;
    destroyLiveHls();
    const v = liveVideoEl || document.getElementById('liveVideo');
    if (v) {
      try { v.pause(); } catch (e) {}
      v.onerror = null;
      v.removeAttribute('src');
      try { v.load(); } catch (e) {}
      if (v.parentElement) v.parentElement.classList.remove('fs-fixed');
      v.remove();
    }
    liveVideoEl = null;
  }
  function fmtClock(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  async function loadEpg(name) {
    const box = document.getElementById('liveNow');
    if (!box || !name) return;
    box.innerHTML = '<div class="live-epg muted">节目单加载中…</div>';
    try {
      const d = await api('/live/epg?name=' + encodeURIComponent(name));
      if (!d || !d.hasEpg) {
        box.innerHTML = '<div class="live-epg muted">暂无节目单（可在后台「高级设置 → EPG 源」添加）</div>';
        return;
      }
      let html = '';
      if (d.now)
        html += `<div class="live-epg"><b>正在播放</b>${esc(d.now.title)} <span class="muted">${fmtClock(
          d.now.start,
        )}-${fmtClock(d.now.stop)}</span></div>`;
      if (d.next)
        html += `<div class="live-epg"><b>接下来</b>${esc(d.next.title)} <span class="muted">${fmtClock(
          d.next.start,
        )}-${fmtClock(d.next.stop)}</span></div>`;
      if (!html) html = '<div class="live-epg muted">暂无当前节目</div>';
      box.innerHTML = html;
    } catch (e) {
      box.innerHTML = '<div class="live-epg muted">节目单获取失败</div>';
    }
  }
  /* ---------- 直播画质 ----------
   * auto：局域网原画（视频直通，最清晰、NAS 几乎不耗 CPU），非局域网自动 720p
   * 手机流量 / 远程访问时上行带宽是瓶颈，压到 720p 才不会卡
   */
  function liveQuality() {
    return localStorage.getItem('dc.liveq') || 'auto';
  }
  function isLanHost() {
    const h = location.hostname;
    if (h === 'localhost' || h === '127.0.0.1') return true;
    if (/^192\.168\./.test(h)) return true;
    if (/^10\./.test(h)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
    return false;
  }
  function effectiveQ() {
    const q = liveQuality();
    if (q !== 'auto') return q;
    return isLanHost() ? 'high' : 'hd';
  }

  async function playLive(video, url, name) {
    const mySeq = ++livePlaySeq;
    liveVideoEl = video;
    destroyLiveHls();
    video.onerror = null;
    const box0 = document.getElementById('liveNow');
    const transQ = effectiveQ() === 'high' ? 'high' : 'hd';
    const direct = '/api/live/play?url=' + encodeURIComponent(url);
    const trans = '/api/live/trans?url=' + encodeURIComponent(url) + '&q=' + transQ;
    const tsStream = '/api/live/ts?url=' + encodeURIComponent(url) + '&q=' + transQ;
    let fellBack = false;

    function showMsg(t) {
      if (box0) box0.innerHTML = '<div class="live-epg muted">' + t + '</div>';
    }
    function showErr(msg) {
      if (box0) box0.innerHTML = '<div class="live-epg err">' + esc(msg) + '</div>';
    }

    // 连续 TS 流：MP2 音频的台要走服务端转码，而 HLS 分片会在每 2 秒的接缝处响一下，
    // 所以转码一律走这条不分片的流（mpegts.js 直接喂 MSE），声音连续、延迟也更低。
    function startMpegts(streamUrl) {
      if (!(window.mpegts && window.mpegts.getFeatureList().mseLivePlayback)) return false;
      destroyLiveHls();
      video.onerror = null;
      showMsg('正在转码播放…');
      let p = null;
      try {
        p = window.mpegts.createPlayer(
          { type: 'mpegts', isLive: true, url: streamUrl || tsStream },
          {
            enableWorker: true,
            lazyLoad: false,
            liveBufferLatencyChasing: true,
            liveBufferLatencyMaxLatency: 3.0,
            liveBufferLatencyMinRemain: 0.6,
          },
        );
      } catch (e) {
        return false;
      }
      liveMts = p;
      p.attachMediaElement(video);
      p.load();
      // 冷启动爆音缓解：等首帧媒体数据到齐再起播，避免空 buffer 在音频开头砸一下
      // （首播易响、二播干净即空 buffer 冷启动的典型表现）。1.5s 兜底防某些源不触发该事件。
      let liveStarted = false;
      const tryLivePlay = () => {
        if (liveStarted || liveMts !== p) return;
        liveStarted = true;
        p.play().catch(() => {});
      };
      p.on(window.mpegts.Events.MEDIA_DATA_ARRIVED, tryLivePlay);
      setTimeout(tryLivePlay, 1500);
      p.on(window.mpegts.Events.ERROR, () => {
        if (liveMts !== p) return;
        // 连续流也不成 → 退回老的 HLS 转码（至少能看，接缝问题还在）
        destroyLiveHls();
        showMsg('正在尝试备用播放方式…');
        startHls(trans, true);
      });
      return true;
    }

    function startHls(srcUrl, viaTrans) {
      video.onerror = null;
      if (!(window.Hls && window.Hls.isSupported())) {
        video.onerror = () => {
          if (!fellBack) {
            fellBack = true;
            if (startMpegts()) return;
            showMsg('直连无法播放，正在尝试服务端转码…');
            destroyLiveHls();
            startHls(trans, true);
          }
        };
        video.src = srcUrl;
        video.play().catch(() => {});
        return;
      }
      liveHls = new Hls({
        maxBufferLength: 20,
        liveDurationInfinity: true,
        enableWorker: true,
        lowLatencyMode: false,
        manifestLoadingTimeOut: 30000,
        manifestLoadingMaxRetry: 2,
        fragLoadingTimeOut: 30000,
      });
      liveHls.loadSource(srcUrl);
      liveHls.attachMedia(video);
      liveHls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
      liveHls.on(Hls.Events.ERROR, async (_e, data) => {
        if (!data || !data.fatal) return;
        if (!viaTrans && !fellBack) {
          // 直连失败（多为 MP2 音频 / raw TS）→ 先用不分片的连续流，避免接缝爆音
          fellBack = true;
          if (startMpegts()) return;
          showMsg('直连无法播放，正在尝试服务端转码…');
          destroyLiveHls();
          startHls(trans, true);
          return;
        }
        let msg = '该频道加载失败，可能源暂不可用，换个频道试试';
        try {
          const r = await fetch(srcUrl, { cache: 'no-store' });
          const ct = r.headers.get('content-type') || '';
          if (!r.ok && ct.includes('json')) {
            const j = await r.json();
            if (j && j.error) msg = j.error;
          }
        } catch (e) {}
        showErr(msg);
      });
    }

    // 先问服务端该怎么播：
    //   - 源音频本来就是 AAC → 直连代理即可（省算力、延迟最低）；
    //   - 源音频是 MP2 等浏览器解不了的格式 → 服务端转成 AAC 再送过来，
    //     否则 hls.js 走 MSE 解 MP2 必然破音。
    // 之前是「先直连、报错再回退」，破音属于「能播但声音不对」，
    // 根本触发不了回退逻辑，所以必须由服务端先探测编码再决定。
    showMsg('正在连接直播源…');
    try { await loadScript('/hls.min.js'); await loadScript('/vendor/mpegts.js'); } catch (e) {}
    if (mySeq !== livePlaySeq || !video.isConnected) return;

    let plan = null;
    try {
      const r = await fetch('/api/live/stream?url=' + encodeURIComponent(url) + '&prefer=ts&q=' + transQ, { cache: 'no-store' });
      const j = await r.json();
      if (j && j.ok && j.data && j.data.url) plan = j.data;
    } catch (e) {
      plan = null;
    }
    if (mySeq !== livePlaySeq || !video.isConnected) return;

    if (plan && plan.mode === 'direct') {
      showMsg('正在连接直播源（直连，不转码）…');
      startHls(plan.url || direct, false);
    } else if (plan && plan.mode === 'ts') {
      showMsg('正在转码播放…');
      if (!startMpegts(plan.url)) {
        // 连续流不可用就退回 HLS 转码
        showMsg('正在尝试备用播放方式…');
        startHls(trans, true);
      }
    } else if (plan && plan.mode === 'trans') {
      showMsg('正在转码播放…');
      startHls(plan.url || trans, true);
    } else {
      // 服务端没给出建议（老版本后端），沿用原来的直连优先策略
      showMsg('正在连接直播源（直连，不转码）…');
      startHls(direct, false);
    }
    loadEpg(name);
  }
  // 直播不再自动进全屏：早期版本点台后会自动横屏全屏，现已取消（见 enterFs 注释）
  async function renderLive() {
    teardownLive();
    const myRender = ++liveRenderSeq;
    $app.innerHTML = skeletonCards(12);
    let d;
    try {
      d = await api('/live/channels');
    } catch (e) {
      if (myRender === liveRenderSeq) $app.innerHTML = errorState('直播频道加载失败：' + e.message);
      return;
    }
    if (myRender !== liveRenderSeq) return;
    if (!d.enabled || !d.count) {
      const errs = d.errors && d.errors.length
        ? `<br><span class="muted">${esc(d.errors.map((x) => x.name + '：' + x.message).join('；'))}</span>`
        : '';
      $app.innerHTML = emptyState('📺', '还没有配置 IPTV 直播源',
        '到后台「设置 → IPTV 直播源」添加 M3U / TXT / 自定义源后，这里就能看直播',
        '<a class="btn sm" href="/admin/" target="_blank" rel="noopener">去后台添加</a>') +
        (errs ? `<div class="empty">${errs}</div>` : '');
      return;
    }

    const groups = d.groups || [];
    const srcList = d.sources || [];
    const multiSrc = srcList.length > 1;
    const all = [];
    groups.forEach((g) => g.channels.forEach((c) => all.push(c)));

    $app.innerHTML = `
      <div class="live-head"><h2>📺 直播电视</h2>
        <div class="live-tools">
          <button id="liveRefresh">刷新</button>
        </div></div>
      ${
        d.errors && d.errors.length
          ? `<div class="live-tip err">有 ${d.errors.length} 个直播源加载失败，这几个源的频道不会出现在下面：<br>${esc(
              d.errors.map((x) => x.name + '：' + x.message).join('\n'),
            ).replace(/\n/g, '<br>')}</div>`
          : ''
      }
      ${
        d.unplayable
          ? `<div class="live-tip">有 ${d.unplayable} 个频道是 rtp / udp 组播（或 rtsp）地址，浏览器无法直接播放（PotPlayer 这类播放器才能放），列表里已标记「组播」。</div>`
          : ''
      }
      <div class="live-body">
        <aside class="live-side live-left">
          <div class="live-side-title">频道分类</div>
          <div class="live-groups" id="liveSrc"></div>
        </aside>
        <section class="live-main">
          <div class="live-src-bar" id="liveSrcBar"></div>
          <div class="live-player">
            <video id="liveVideo" controls playsinline></video>
            <button class="live-fs-toggle" id="liveFsToggle" type="button" title="全屏/横屏">⛶ 全屏</button>
            <div class="live-now" id="liveNow"><div class="live-epg muted">选择频道开始观看</div></div>
          </div>
        </section>
        <aside class="live-side live-right">
          <div class="live-side-title">频道</div>
          <div class="lp-search"><input id="liveSearch" placeholder="搜索频道"></div>
          <div class="live-channels" id="liveChannels"></div>
        </aside>
      </div>`;

    const video = document.getElementById('liveVideo');
    liveVideoEl = video;
    // curKey: all | src:<源id> | grp:<源id>|<组名>
    let curKey = 'all';
    let curSearch = '';
    let curId = null;

    /** 左侧「频道分类」：全部 + 每个源的小标题 + 该源的各个分类（点了就只看这一类） */
    function renderGroups() {
      const box = document.getElementById('liveSrc');
      if (!box) return;
      let html = `<div class="live-g ${curKey === 'all' ? 'active' : ''}" data-k="all">全部频道<span>${all.length}</span></div>`;

      if (multiSrc) {
        srcList.forEach((s) => {
          const sKey = 'src:' + s.id;
          const gs = groups.filter((g) => String(g.sourceId) === String(s.id));
          if (!gs.length) return;
          html += `<div class="live-src-h ${curKey === sKey ? 'active' : ''}" data-k="${esc(sKey)}">
              <span class="sh-name">${esc(s.name)}</span><span>${s.count}</span></div>`;
          gs.forEach((g) => {
            const gKey = 'grp:' + s.id + '|' + g.name;
            html += `<div class="live-g sub ${curKey === gKey ? 'active' : ''}" data-k="${esc(
              gKey,
            )}">${esc(g.name)}<span>${g.channels.length}</span></div>`;
          });
        });
      } else {
        html += groups
          .map((g) => {
            const gKey = 'grp:' + g.sourceId + '|' + g.name;
            return `<div class="live-g ${curKey === gKey ? 'active' : ''}" data-k="${esc(gKey)}">${esc(
              g.name,
            )}<span>${g.channels.length}</span></div>`;
          })
          .join('');
      }
      box.innerHTML = html;
      box.querySelectorAll('[data-k]').forEach((el) => {
        el.onclick = () => {
          curKey = el.dataset.k;
          renderGroups();
          renderChannels();
        };
      });
      renderLiveSrcBar();
    }
    /**
     * 频道源快捷栏：放在播放器上方，多个直播源时不用点开抽屉也能换源。
     * 只有一个源时不显示（源站用不着选）。
     */
    function renderLiveSrcBar() {
      const bar = document.getElementById('liveSrcBar');
      if (!bar) return;
      if (!multiSrc) {
        bar.innerHTML = '';
        bar.style.display = 'none';
        return;
      }
      bar.style.display = '';
      let html = `<button class="live-src-chip ${curKey === 'all' ? 'active' : ''}" data-k="all">全部<span>${all.length}</span></button>`;
      srcList.forEach((s) => {
        const k = 'src:' + s.id;
        html += `<button class="live-src-chip ${curKey === k ? 'active' : ''}" data-k="${esc(k)}" title="${esc(
          s.name,
        )}">📡 <b>${esc(s.name)}</b><span>${s.count}</span></button>`;
      });
      bar.innerHTML = html;
      bar.querySelectorAll('[data-k]').forEach((el) => {
        el.onclick = () => {
          curKey = el.dataset.k;
          renderGroups();
          renderChannels();
        };
      });
    }
    function filtered() {
      let list = all;
      if (curKey.startsWith('src:')) {
        const id = curKey.slice(4);
        list = groups.filter((g) => g.sourceId === id).reduce((a, g) => a.concat(g.channels), []);
      } else if (curKey.startsWith('grp:')) {
        const body = curKey.slice(4);
        const bar = body.indexOf('|');
        const id = body.slice(0, bar);
        const gname = body.slice(bar + 1);
        list = groups
          .filter((g) => g.sourceId === id && g.name === gname)
          .reduce((a, g) => a.concat(g.channels), []);
      }
      if (curSearch) {
        const q = curSearch.toLowerCase();
        list = list.filter(
          (c) =>
            String(c.name).toLowerCase().includes(q) ||
            (multiSrc && String(c.source || '').toLowerCase().includes(q)),
        );
      }
      return list;
    }
    // 频道列表按子分类（频道的 group 字段）分组：每个子分类一个小标题 + 该分类下的频道
    function groupOrder() {
      if (curKey.startsWith('grp:')) {
        const body = curKey.slice(4);
        const bar = body.indexOf('|');
        return [body.slice(bar + 1)];
      }
      if (curKey.startsWith('src:')) {
        const id = curKey.slice(4);
        return groups.filter((g) => g.sourceId === id).map((g) => g.name);
      }
      // 多个源的分类名会重复（比如两个源都有「央视」），去重后再当分组标题的顺序用
      return [...new Set(groups.map((g) => g.name))];
    }
    function renderChannels() {
      let list = filtered();
      // 「全部频道」是多源合并视图：同名频道（CCTV1 在两个源里各有一条）只留第一条，
      // 免得列表里同一个台出现两遍；想看另一条线路点左边的源名单独筛选。
      if (curKey === 'all') {
        const seen = new Set();
        list = list.filter((c) => {
          const k = String(c.name || '').trim();
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }
      const box = document.getElementById('liveChannels');
      if (!list.length) {
        box.innerHTML = emptyState('📺', '没有频道', '换个分类或清空搜索试试');
        return;
      }
      // 按子分类归并
      const byGroup = new Map();
      list.forEach((c) => {
        const g = c.group || '未分组';
        if (!byGroup.has(g)) byGroup.set(g, []);
        byGroup.get(g).push(c);
      });
      const order = groupOrder();
      let html = '';
      for (const gname of order) {
        const arr = byGroup.get(gname);
        if (!arr || !arr.length) continue;
        html += `<div class="lp-group"><div class="lp-ghead">${esc(gname)}<span>${arr.length}</span></div><div class="lp-gchans">`;
        html += arr
          .map(
            (c) =>
              `<div class="live-ch ${c.id === curId ? 'active' : ''} ${
                c.playable === false ? 'off' : ''
              }" data-id="${esc(c.id)}" title="${esc(c.source || '')}">
                <div class="lc-name">${esc(c.name)}${
                c.playable === false ? `<em>${esc(String(c.proto || 'udp').toUpperCase())}</em>` : ''
              }</div></div>`,
          )
          .join('');
        html += '</div></div>';
      }
      if (!html) html = emptyState('📺', '没有频道', '换个分类或清空搜索试试');
      box.innerHTML = html;
      box.querySelectorAll('.live-ch').forEach((el) => {
        el.onclick = () => {
          const c = all.find((x) => x.id === el.dataset.id);
          if (!c) return;
          if (c.playable === false) {
            const box2 = document.getElementById('liveNow');
            if (box2)
              box2.innerHTML =
                '<div class="live-epg err">这个频道是 ' +
                esc(String(c.proto || 'udp').toUpperCase()) +
                ' 组播 / 专属协议地址，浏览器无法直接播放。<br>PotPlayer 之类能收组播的播放器才放得出来；想在网页里看，需要服务端转码（ffmpeg → HLS）。</div>';
            return;
          }
          curId = c.id;
          box.querySelectorAll('.live-ch').forEach((x) => x.classList.toggle('active', x.dataset.id === c.id));
          playLive(video, c.url, c.name);
        };
      });
    }

    // 直播全屏 / 横屏（飞牛 APK 等 WebView 也能用）
    const liveFsToggle = document.getElementById('liveFsToggle');
    const livePlayer = document.querySelector('.live-player');
    if (liveFsToggle && livePlayer) {
      liveFsToggle.onclick = () => {
        toggleFs(livePlayer);
        liveFsToggle.textContent = livePlayer.classList.contains('fs-fixed') ? '✕ 退出' : '⛶ 全屏';
      };
    }

    document.getElementById('liveSearch').oninput = (e) => {
      curSearch = e.target.value.trim();
      renderChannels();
    };
    document.getElementById('liveRefresh').onclick = async (e) => {
      e.target.disabled = true;
      e.target.textContent = '刷新中…';
      try {
        await api('/live/channels?refresh=1');
      } catch (err) {}
      renderLive();
    };

    renderGroups();
    renderChannels();
  }

