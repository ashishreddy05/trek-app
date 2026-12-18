/* Trek Offline Service Worker.
 * Caches static application shell so trips and manual can be consulted offline.
 * Enforces network-first for scripts and styles so the app never runs stale code.
 */

const CACHE_NAME = 'trek-shell-v1';
const PRECACHE = [
  '/',
  '/index.html',
  '/styles.css',
  '/manual.js',
  '/app.js',
  '/brand/trek-logo.svg',
  '/brand/favicon.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);

  // Never cache API endpoints
  if (url.pathname.startsWith('/api/')) return;

  // Cache-first for self-hosted fonts
  if (url.pathname.startsWith('/fonts/')) {
    e.respondWith(
      caches.match(e.request).then((cached) => cached || fetch(e.request).then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(e.request, clone));
        }
        return res;
      }))
    );
    return;
  }

  // Network-first for shell files so deploys are never stale
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && e.request.method === 'GET') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(e.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((cached) => cached || caches.match('/index.html')))
  );
});
