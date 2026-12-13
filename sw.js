const prefix = 'bluegrass-shell-' + self.registration.scope + '-';
const version = prefix + 'SHELL_VERSION';
const legacy = 'bluegrass-songbook-' + self.registration.scope + '-';
const files = ['./index.html', './style.css', './app.js', './presentation.js', './catalog.js',
    './manifest.webmanifest', './icon.svg'];
const assets = new Set(files.map(file => new URL(file, self.registration.scope).href));

self.addEventListener('install', event => {
    event.waitUntil(caches.open(version).then(cache => cache.addAll(
        files.map(file => new Request(file, {cache: 'reload'}))
    )).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        for (const key of await caches.keys()) {
            if ((key.startsWith(prefix) && key !== version) || key.startsWith(legacy)) await caches.delete(key);
        }
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', event => {
    const {request} = event;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    const scope = self.registration.scope;
    url.search = '';
    url.hash = '';
    const home = request.mode === 'navigate' && (url.href === scope || url.href === scope + 'index.html');
    if (!home && !assets.has(url.href)) return;
    const target = home ? scope + 'index.html' : url.href;
    event.respondWith(caches.open(version).then(async cache => await cache.match(target) || fetch(request)));
});
