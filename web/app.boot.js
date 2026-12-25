'use strict';
  /* ---------- 搜索框 ---------- */
  document.getElementById('searchForm').onsubmit = (e) => {
    e.preventDefault();
    goSearch(document.getElementById('searchInput').value);
  };

  /* ---------- 排版升级 UI 初始化 ---------- */
  if (typeof initBottomNav === 'function') initBottomNav();
  if (typeof initSearchSuggest === 'function') initSearchSuggest();
  if (typeof initSpatialNav === 'function') initSpatialNav();
  // PWA：只在安全上下文（https / localhost）注册 SW，局域网 http 下静默跳过，
  // manifest 本身仍可被识别；SW 只缓存静态壳，API/播放永不缓存（见 sw.js）。
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }

  /* ---------- 启动 ---------- */
  prepareOwnerSync().catch(() => {});
  loadSite();
  router();
