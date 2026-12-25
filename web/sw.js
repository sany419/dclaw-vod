/* 影库 Service Worker：只缓存静态壳（HTML/JS/CSS/图标），API 与播放流永不缓存。
   策略 network-first：有网永远拿最新版，断网才用缓存兜底，避免旧版卡死。
   改版时同步 bump CACHE 名（与 index.html 的 ?v= 一致）。 */
const CACHE = 'dclaw-shell-20261225c';
const SHELL = [
  '/',
  '/index.html',
  '/app.css?v=20261225c',
  '/app.core.js?v=20261225c',
  '/app.ui.js?v=20261225c',
  '/app.list.js?v=20261225c',
  '/app.player.js?v=20261225c',
  '/app.live.js?v=20261225c',
  '/app.boot.js?v=20261225c',
  '/manifest.webmanifest',
  '/icon.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()).catch(() => {}),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // API / 播放 / 海报代理 / 后台：直连网络，绝不进缓存
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin') ||
      url.pathname.startsWith('/uploads/')) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: false })
        .then((hit) => hit || caches.match('/index.html'))),
  );
});
