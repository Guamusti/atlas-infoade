const CACHE = 'atlas-infoade-v33';
const CORE = ['./', './index.html', './manifest.webmanifest', './chart.umd.min.js', './study.js', './personal.js', './assistant.js', './ai-worker.js', './ssoo-examen.js', './agenda-publish.js', './push.js', './ssoo-examen/meta.json', './ssoo-examen/teoria.json', './ssoo-examen/practica.json', './ssoo-examen/simulacros.json', './ssoo-examen/plan.json', './ssoo-examen/resumen.json', './atlas-icon-192.png', './atlas-icon-512.png', './dm-sans-400.ttf', './dm-sans-500.ttf', './dm-sans-600.ttf', './dm-sans-700.ttf', './dm-serif-400.ttf', './dm-serif-italic.ttf'];
self.addEventListener('install', event => event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(CORE)).then(() => self.skipWaiting())));
self.addEventListener('activate', event => event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())));
self.addEventListener('message', event => { if (event.data === 'SKIP_WAITING') self.skipWaiting(); });
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  event.respondWith(caches.match(event.request).then(cached => cached || fetch(event.request).then(response => {
    if (!response || response.status !== 200) return response;
    const copy = response.clone();
    caches.open(CACHE).then(cache => cache.put(event.request, copy));
    return response;
  }).catch(() => event.request.mode === 'navigate' ? caches.match('./index.html') : undefined)));
});
// Avisos push (api/push.js): clases, lo de mañana y exámenes del día.
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { title: 'Atlas', body: event.data ? event.data.text() : '' }; }
  event.waitUntil(self.registration.showNotification(data.title || 'Atlas', { body: data.body || '', tag: data.tag || undefined, icon: './atlas-icon-192.png', badge: './atlas-icon-192.png', data: { url: data.url || '/' } }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const open = list.find(c => c.url.startsWith(self.location.origin));
    return open ? open.focus() : self.clients.openWindow(target);
  }));
});
