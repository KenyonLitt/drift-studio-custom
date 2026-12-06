// Offline shell for Drift Studio.
//
// Network-first, but with an important detail: a plain fetch() still consults
// the browser's HTTP cache, and GitHub Pages serves these files with a
// ten-minute max-age. That made "network-first" quietly serve stale code after
// an update. Revalidating explicitly fixes it - the server answers 304 when
// nothing changed, so it stays cheap.
const BUILD = '20261206-2005';
const CACHE = 'drift-studio-' + BUILD;
// Nothing is precached on install. The app is one document, so there is no
// module graph to get half-updated, and caching only what we actually fetch
// means the offline copy can never be a mix of two builds.
const ASSETS = ['./', './index.html', './manifest.webmanifest', './icon.svg'];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('message', e => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting();
  if (e.data === 'BUILD?') e.source?.postMessage({ build: BUILD });
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  e.respondWith((async () => {
    try {
      // Fetch by URL, not by passing init alongside the Request object: that
      // form can reject outright, and the old catch-all then quietly served a
      // stale copy from Cache Storage. cache:'reload' skips the HTTP cache.
      const res = await fetch(url.href, { cache: 'reload', credentials: 'same-origin' });
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      // Only now is the cache the right answer: we are genuinely offline.
      const hit = await caches.match(req);
      if (hit) return hit;
      if (req.mode === 'navigate') {
        const shell = await caches.match('./index.html');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
