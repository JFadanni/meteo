// Service worker: cache the app shell so it opens offline; forecasts are always fetched live
// (the app keeps the last forecast in localStorage as an offline fallback).
const CACHE = 'bucato-v18';      // = 'bucato-' + VERSIONE in shared.js (test/versione.test.js)
const SHELL = ['./', 'index.html', 'confronto.html', 'orizzonte.html', 'style.css', 'core.js', 'shared.js', 'app.js', 'confronto.js', 'aggiorna.js',
  'orizzonte.js', 'misura.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  // cache: 'reload' → straight from the server, not from the HTTP cache (which may still hold the previous version)
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return; // APIs: straight to network
  if (url.pathname.includes('/dati/')) return;                                // station data: always live
  // network-first for the shell, so updates arrive; cache fallback when offline. cache: 'no-cache' revalidates with the
  // server every time (a 304 when nothing changed): otherwise the browser's HTTP cache (GitHub Pages: max-age=600) could
  // serve old files, even mixed with new ones, for 10 minutes after a deploy.
  e.respondWith(fetch(e.request.url, { cache: 'no-cache', credentials: 'same-origin' }).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }   // never cache a 404/5xx
    return r;
  }).catch(() => caches.match(e.request).then(r => r || caches.match('index.html'))));
});
