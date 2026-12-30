const V = 'sarkari-hub-v19';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'];

self.addEventListener('install', e => {
  // Cache each file on its own: one missing icon must not break the whole install
  e.waitUntil(
    caches.open(V)
      .then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== V).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', e => {
  if (e.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);

  // Google Fonts: serve from cache, refresh in background
  if (u.origin !== location.origin) {
    if (/(^|\.)fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) {
      e.respondWith(caches.open(V).then(c => c.match(r).then(m => {
        const net = fetch(r).then(res => { c.put(r, res.clone()); return res; }).catch(() => m);
        return m || net;
      })));
    }
    return;
  }

  // Job data (data/*.json): ALWAYS network first (the page decides between conditional and full reload),
  // the saved copy is only used when the network is down and is marked with X-SH-Cache so the site can say "saved data"
  if (u.pathname.includes('/data/')) {
    e.respondWith(
      fetch(r)
        .then(res => {
          if (res.ok) { const cp = res.clone(); caches.open(V).then(c => c.put(r, cp)).catch(() => {}); }
          return res;
        })
        .catch(() => caches.match(r, { ignoreSearch: true }).then(m => {
          if (!m) return new Response('{"items":[]}', { status: 503, headers: { 'Content-Type': 'application/json' } });
          const h = new Headers(m.headers); h.set('X-SH-Cache', '1');
          return m.blob().then(b => new Response(b, { status: 200, headers: h }));
        }))
    );
    return;
  }

  // Page: network first so the site always stays updated, cache only as offline fallback
  if (r.mode === 'navigate') {
    e.respondWith(
      fetch(r)
        .then(res => { const cp = res.clone(); caches.open(V).then(c => c.put(r, cp)); return res; })
        .catch(() => caches.match(r).then(m => m || caches.match('index.html') || caches.match('./')))
    );
    return;
  }

  // Static files: cache first
  e.respondWith(caches.match(r).then(m => m || fetch(r).then(res => {
    const cp = res.clone(); caches.open(V).then(c => c.put(r, cp)); return res;
  })));
});
