const V = 'scribe-v2';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'worker.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
  'vendor/transformers.min.js', 'vendor/ort-wasm-simd-threaded.jsep.mjs', 'vendor/ort-wasm-simd-threaded.jsep.wasm'];

self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('scribe-') && k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// Adds the headers that let the speech engine use every processor core.
function isolate(res) {
  if (!res || res.status === 0 || res.type === 'opaqueredirect') return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener('fetch', e => {
  const r = e.request, url = new URL(r.url);
  if (r.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(V);
    if (url.pathname.includes('/vendor/') || url.pathname.includes('/icons/')) {
      const hit = await cache.match(r, { ignoreSearch: true });
      if (hit) return isolate(hit);
    }
    try {
      const res = await fetch(r);
      if (res.ok) cache.put(r, res.clone());
      return isolate(res);
    } catch (err) {
      const hit = await cache.match(r, { ignoreSearch: true }) || (r.mode === 'navigate' && await cache.match('index.html'));
      if (hit) return isolate(hit);
      throw err;
    }
  })());
});
