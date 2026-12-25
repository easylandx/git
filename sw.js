/* Gatit service worker: app shell works offline; every API call goes straight to the network. */
const VERSION = "gatit-v4";
const SHELL = [
  "./", "index.html", "manifest.webmanifest", "favicon.svg", "favicon-32.png",
  "apple-touch-icon.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png"
];
/* third-party static files the page may need; cached after first use (edit to match index.html) */
const STATIC_HOSTS = ["cdnjs.cloudflare.com", "fonts.googleapis.com", "fonts.gstatic.com", "cdn.jsdelivr.net"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith("gatit-") && k !== VERSION)   /* other apps share this origin: leave their caches alone */
    .map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;                 /* POSTs, uploads, tokens: never touched */
  const url = new URL(req.url);
  const same = url.origin === self.location.origin;
  if (!same && !STATIC_HOSTS.includes(url.hostname)) return;   /* Workers and other APIs go to the network */

  if (req.mode === "navigate") {                    /* page: fresh when online, cached when offline */
    e.respondWith(fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put("index.html", copy)); }
      return res;
    }).catch(() => caches.match("index.html").then(r => r || caches.match("./"))));
    return;
  }
  e.respondWith(caches.match(req).then(hit => {
    const net = fetch(req).then(res => {
      if (res && (res.ok || res.type === "opaque")) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => hit);
    return hit || net;
  }));
});
