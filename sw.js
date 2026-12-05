// Service worker: appka funguje i offline (sbírka, uložené ceny), API se bere ze sítě.
const VERSION = 'kartoscan-v2';
const SHELL = [
  './', './index.html', './css/app.css', './manifest.webmanifest',
  './js/app.js', './js/api.js', './js/db.js', './js/scanner.js', './js/charts.js', './js/visual.js', './js/embed-core.js',
  './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(k => k.startsWith('kartoscan-') && k !== VERSION && k !== 'kartoscan-static' && k !== 'kartoscan-index').map(k => caches.delete(k))
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Obrázky karet a OCR knihovna/jazyková data: cache-first (nemění se).
  if (url.hostname === 'assets.tcgdex.net' || url.hostname === 'cdn.jsdelivr.net' || url.hostname.endsWith('tessdata.projectnaptha.com')) {
    e.respondWith(caches.open('kartoscan-static').then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') c.put(req, res.clone());
      return res;
    }));
    return;
  }

  // API: vždy síť (data se ukládají v IndexedDB v appce).
  if (url.origin !== location.origin) return;

  // Databáze otisků karet: verzované soubory cache-first, info.json vždy ze sítě.
  if (url.pathname.includes('/index/')) {
    e.respondWith(caches.open('kartoscan-index').then(async (c) => {
      if (url.searchParams.has('v')) {
        const hit = await c.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) {
          for (const k of await c.keys()) {
            const ku = new URL(k.url);
            if (ku.pathname === url.pathname && ku.search !== url.search) await c.delete(k);
          }
          await c.put(req, res.clone());
        }
        return res;
      }
      try {
        const res = await fetch(req);
        if (res.ok) c.put(req, res.clone());
        return res;
      } catch {
        return (await c.match(req, { ignoreSearch: true })) || Response.error();
      }
    }));
    return;
  }

  // Vlastní soubory appky: stale-while-revalidate.
  e.respondWith(caches.open(VERSION).then(async (c) => {
    const hit = await c.match(req, { ignoreSearch: true });
    const net = fetch(req).then(res => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
