'use strict';
  /* ---------- 搜索框 ---------- */
  document.getElementById('searchForm').onsubmit = (e) => {
    e.preventDefault();
    goSearch(document.getElementById('searchInput').value);
  };

  /* ---------- 启动 ---------- */
  prepareOwnerSync().catch(() => {});
  loadSite();
  router();
