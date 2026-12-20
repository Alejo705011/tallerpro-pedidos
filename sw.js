// Service Worker de Taller-Pro — Soporte Offline-First (PWA)
const CACHE_NAME = 'tallerpro-pwa-v1';
const CORE_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/favicon.webp',
  '/logo-tallerpro.png'
];
const EXTERNAL_ASSETS = [
  'https://cdn.tailwindcss.com'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async cache => {
      await cache.addAll(CORE_ASSETS).catch(() => {});
      for (const url of EXTERNAL_ASSETS) {
        try {
          const req = new Request(url, { mode: 'no-cors' });
          const res = await fetch(req);
          if (res) await cache.put(url, res);
        } catch (_) {}
      }
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Nunca cachear la API de Cloudflare (/api/auth, /api/workspace)
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) {
    return;
  }

  // Navegación / HTML principal: Network-First con respaldo offline en caché
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    event.respondWith(
      fetch(req)
        .then(res => {
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then(c => c.put('/index.html', clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('/index.html').then(r => r || caches.match('/')))
    );
    return;
  }

  // Assets estáticos locales y Tailwind CDN: Cache-First con actualización en segundo plano
  const isLocalAsset = url.origin === self.location.origin;
  const isTailwind = url.hostname === 'cdn.tailwindcss.com';
  if (isLocalAsset || isTailwind) {
    event.respondWith(
      caches.match(req, { ignoreSearch: isTailwind }).then(cached => {
        const netFetch = fetch(req)
          .then(res => {
            if (res && (res.ok || res.type === 'opaque')) {
              const clone = res.clone();
              caches.open(CACHE_NAME).then(c => c.put(req, clone)).catch(() => {});
            }
            return res;
          })
          .catch(() => cached);
        return cached || netFetch;
      })
    );
  }
});
