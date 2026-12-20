/* Redsea Connect – service worker: keeps the app working without internet and sends the outbox in the background where the browser allows it. */
importScripts('config.js', 'sync.js');
var VERSION = 'e25e4d91f6ad';
var SHELL = 'rs-shell-' + VERSION, RUNTIME = 'rs-runtime';
var FILES = ["./", "index.html", "config.js", "sync.js", "pwa.js", "manifest.webmanifest", "vendor/xlsx.full.min.js", "icons/apple-touch-icon.png", "icons/favicon-32.png", "icons/icon-192.png", "icons/icon-512.png", "icons/maskable-192.png", "icons/maskable-512.png"];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(SHELL).then(function (c) { return c.addAll(FILES.map(function (f) { return new Request(f, { cache: 'reload' }); })); }));
  // the first install takes over at once; later versions wait until the user presses «تحديث»
  e.waitUntil(self.registration.active ? Promise.resolve() : self.skipWaiting());
});
self.addEventListener('message', function (e) { if (e.data === 'skipWaiting') self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('rs-shell-') === 0 && k !== SHELL; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== 'GET') return; // the API (POST) always goes to the network
  if (url.origin === location.origin) {
    if (req.mode === 'navigate') { // the app page: from the device, so it opens instantly and offline
      e.respondWith(caches.match('./index.html', { ignoreSearch: true }).then(function (r) { return r || fetch(req); }));
      return;
    }
    e.respondWith(caches.match(req, { ignoreSearch: true }).then(function (r) { return r || fetch(req); }));
    return;
  }
  if (/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) { // the Arabic font: kept after the first visit
    e.respondWith(caches.open(RUNTIME).then(function (c) {
      return c.match(req).then(function (hit) {
        var net = fetch(req).then(function (r) { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }).catch(function () { return hit; });
        return hit || net;
      });
    }));
  }
});

/* Background Sync (Chrome, Edge, Android): send the outbox even when the app is closed. Not available on iPhone. */
self.addEventListener('sync', function (e) {
  if (e.tag !== 'rs-outbox') return;
  e.waitUntil(RSync.flush(self.RS_CONFIG.API_URL, {}).then(function (r) {
    return self.clients.matchAll().then(function (cs) { cs.forEach(function (c) { c.postMessage({ type: 'synced', sent: r.sent }); }); })
      .then(function () { if (r.offline) throw new Error('still offline'); }); // the browser tries again later
  }));
});
