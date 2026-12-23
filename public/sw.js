// OliTechs offline shell service worker.
//
// Scope:
//  - Cache the static application shell/assets so the SPA can boot offline.
//  - NEVER cache Supabase, API, auth, realtime, RPC or function traffic.
//  - Never replay non-GET requests from cache.
// Operational data lives in IndexedDB (offline database) and is synced by the
// outbox, not by this worker. Bump CACHE_VERSION when shell strategy changes.

const CACHE_VERSION = 'olitechs-shell-v1';
const SHELL_URLS = ['/', '/index.html', '/manifest.json', '/favicon.svg', '/app-icon.svg'];
const API_PATH_PREFIXES = ['/rest/', '/auth/', '/realtime/', '/storage/', '/functions/', '/rpc', '/api/'];

function isForbiddenRequest(request, url) {
  if (request.method !== 'GET') return true;
  if (url.origin !== self.location.origin) return true;
  if (url.pathname === '/sw.js') return true;
  if (API_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return true;
  if (request.headers.get('authorization')) return true;
  if (request.headers.get('apikey')) return true;
  if (request.headers.get('range')) return true;
  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => Promise.allSettled(SHELL_URLS.map((url) => cache.add(new Request(url, { cache: 'reload' })))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING' || event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (isForbiddenRequest(request, url)) return;

  // SPA navigations: network first so deployments stay fresh, cached shell
  // fallback when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put('/index.html', copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_VERSION);
          return (await cache.match('/index.html')) || (await cache.match('/')) || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
        }),
    );
    return;
  }

  // Static same-origin assets: stale-while-revalidate/cache-first.
  if (url.pathname.startsWith('/assets/') || /\.(?:js|css|svg|png|jpg|jpeg|webp|woff2?|ico|json)$/i.test(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_VERSION).then(async (cache) => {
        const cached = await cache.match(request);
        const fetchPromise = fetch(request)
          .then((response) => {
            if (response && response.ok && response.type === 'basic') cache.put(request, response.clone()).catch(() => {});
            return response;
          })
          .catch(() => cached);
        return cached || fetchPromise;
      }),
    );
  }
});
