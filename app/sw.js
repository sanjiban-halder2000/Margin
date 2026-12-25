// Service worker: makes Margin work offline and load instantly.
// Bump VERSION when publishing a new release so devices pick it up.
const VERSION = 'margin-1.2.0';
const CORE = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css', 'css/kb.css',
  'about.html', 'privacy.html', 'terms.html', 'css/site.css', 'pages.css', 'js/site.js',
  'js/main.js', 'js/util.js', 'js/icons.js', 'js/db.js', 'js/store.js', 'js/settings.js', 'js/ui.js', 'js/ink.js',
  'js/docs.js', 'js/pageview.js', 'js/editor.js', 'js/recorder.js', 'js/ai.js', 'js/exporter.js', 'js/drive.js',
  'js/settingsui.js', 'js/library.js', 'js/pdfedit.js', 'js/docxexport.js',
  'js/kb/store.js', 'js/kb/html.js', 'js/kb/props.js', 'js/kb/cardeditor.js', 'js/kb/board.js', 'js/kb/views.js', 'js/kb/workspace.js',
  'js/kb/reader.js', 'js/kb/layout.js', 'js/kb/aichat.js', 'js/kb/portable.js', 'js/kb/claude.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
  'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs',
  'vendor/pdf-lib/pdf-lib.min.js', 'vendor/mammoth/mammoth.browser.min.js',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE)));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))));
});

self.addEventListener('message', e => { if (e.data === 'skipWaiting') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Google / AI APIs go straight to the network

  // config.js holds your Google Client ID: always try the network first.
  if (url.pathname.endsWith('/config.js')) {
    e.respondWith(fetch(req).then(res => { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); return res; }).catch(() => caches.match(req)));
    return;
  }
  // App pages: serve the cached shell (works offline), refresh it in the background.
  // The website pages (about, privacy, terms) are pages of their own: they must open as themselves
  // and must never be saved in place of the app.
  const scope = new URL(self.registration.scope).pathname;
  const isApp = req.mode === 'navigate' && (url.pathname === scope || url.pathname === scope + 'index.html');
  const key = isApp ? new Request(new URL('index.html', self.registration.scope)) : req;
  e.respondWith(caches.open(VERSION).then(async cache => {
    const cached = await cache.match(key, { ignoreSearch: req.mode === 'navigate' });
    const network = fetch(req).then(res => {
      if (res.ok && res.type === 'basic') cache.put(key, res.clone());
      return res;
    }).catch(() => cached);
    if (cached) { e.waitUntil(network); return cached; }
    return network;
  }));
});
