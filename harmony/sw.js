const C = 'harmony-v9';
const PRECACHE = ['.', 'index.html', 'src/app.js', 'src/store.js', 'src/ai.js', 'src/firebase.js', 'src/styles.css', 'manifest.webmanifest', 'icons/icon-192.png', 'assets/hero-tree.jpg', 'assets/emblem.jpg', 'src/cloud-store.js', 'src/invites.js', 'src/seed.js', 'src/voice.js', 'src/firebase-config.js', 'src/archivist.js', 'src/archivist.css', 'src/digest.js', 'src/archive.js', 'src/notify.js', 'src/files.js', 'assets/harmony-idle.webp', 'assets/harmony-thinking.webp', 'assets/harmony-speaking.webp', 'assets/harmony-blink.webp', 'assets/harmony-laugh.webp'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(C).then(c => c.addAll(PRECACHE)));
  self.skipWaiting();
});
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())
));
// F1 fix: runtime caching is restricted to the named PRECACHE assets.
// Previously ANY same-origin GET was put() into the current cache at runtime:
// if the server deployed changed files WITHOUT bumping C, one client could
// end up with a mixed-version cache under a single cache name (old precached
// app.js + newly runtime-cached other file). Precached entries are installed
// atomically per cache name, and activate deletes every other cache, so with
// runtime puts limited to this same named set a stale mix can only ever be
// the one consistent precache snapshot for C.
const PRECACHE_URLS = new Set(PRECACHE.map(p => new URL(p, self.location.href).href));
const isPrecacheUrl = u => PRECACHE_URLS.has(u.href) || PRECACHE_URLS.has(new URL(u.pathname, self.location.href).href) || u.pathname.endsWith('/index.html') && PRECACHE_URLS.has(new URL('index.html', self.location.href).href);
self.addEventListener('fetch', e => {
  const { request } = e;
  // Only handle same-origin GET requests. Everything else — cross-origin,
  // POST, and Firebase / Gemini / Google API calls — goes straight to the
  // network untouched and is never cached.
  if (request.method !== 'GET') return;
  let url;
  try { url = new URL(request.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    caches.match(request).then(hit => hit || fetch(request).then(res => {
      if (res && res.ok && isPrecacheUrl(url)) {
        const copy = res.clone();
        caches.open(C).then(c => c.put(request, copy));
      }
      return res;
    }).catch(async () => {
      if (request.mode === 'navigate') {
        const fallback = await caches.match('index.html');
        if (fallback) return fallback;
      }
      return new Response('Network error', { status: 504, statusText: 'Gateway Timeout' });
    }))
  );
});
self.addEventListener('push', e => {
  // F1 guard: a non-JSON push payload made e.data.json() throw before
  // waitUntil was ever called — the notification was silently lost.
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = {}; }
  if (!d || typeof d !== 'object') d = {};
  e.waitUntil(self.registration.showNotification(d.title || 'AI Harmony', { body: d.body || 'New family activity', icon: 'icons/icon-192.png' }));
});
