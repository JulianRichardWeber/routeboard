/* Route Board service worker — cache-first for the shell, versioned by build. */
const BUILD = "89da9211977d";
const BASE = "/routeboard/";
const CACHE = "routeboard-" + BUILD;
const ASSETS = ["index.html", "app.js", "app.css", "leaflet.js", "leaflet.css", "maplibre-gl.js", "maplibre-gl.css", "leaflet-maplibre-gl.js", "maplibre-LICENSE.txt", "leaflet-maplibre-LICENSE.txt", "manifest.webmanifest", "icon.svg", "icon-180.png", "icon-192.png", "icon-512.png", "favicon-32.png", "data.json", "./"];

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(ASSETS.map((a) => BASE + (a === "./" ? "" : a)));
    const cs = await self.clients.matchAll();
    cs.forEach((cl) => cl.postMessage({ type: "READY", build: BUILD }));
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith("routeboard-") && k !== CACHE)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (e) => {
  if (e.data && e.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // never cache basemap tiles: provider policy, and they are not ours
  if (url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cached = await caches.match(req, { ignoreSearch: true });
    if (cached) return cached;
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === "basic") {
        const c = await caches.open(CACHE);
        c.put(req, res.clone());
      }
      return res;
    } catch (err) {
      const shell = await caches.match(BASE + "index.html");
      if (shell && req.mode === "navigate") return shell;
      throw err;
    }
  })());
});
