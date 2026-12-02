// EcoSync's own files, kept on the phone so the app opens with no signal.
//
// Only this site's files: the page, its scripts and styles (/assets/), icons and
// logos. Never the database (that's the app's own offline store) and never map
// tiles (the imagery and street map terms don't allow keeping copies).
//
//   page:     from the network when there is one (so updates arrive), else the kept copy
//   /assets/: kept copy first (their names change with every build)
//   icons:    kept copy, refreshed in the background

const SHELL = "ecosync-shell-v1";
const ASSETS = "ecosync-assets-v1";
const KEEP_ASSETS = 80; // old builds' files are dropped beyond this

self.addEventListener("install", (e) => {
  // one at a time, so a missing icon can't stop the rest being kept
  e.waitUntil(caches.open(SHELL)
    .then((c) => Promise.all(["/", "/manifest.webmanifest", "/favicon.svg", "/icon-192.png"].map((u) => c.add(u).catch(() => undefined))))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("ecosync-") && k !== SHELL && k !== ASSETS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// the page's files that loaded before this was running (first visit): keep them too
self.addEventListener("message", (e) => {
  const urls = (e.data && e.data.keep) || [];
  e.waitUntil(caches.open(ASSETS).then((c) => Promise.all(urls.filter((u) => new URL(u).origin === location.origin && new URL(u).pathname.startsWith("/assets/"))
    .map((u) => c.match(u).then((hit) => hit || c.add(u).catch(() => undefined))))).then(trim));
});

async function trim() {
  const c = await caches.open(ASSETS);
  const keys = await c.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_ASSETS))) await c.delete(k);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // database, tiles, weather: not ours to keep
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/map/")) return; // live lookups; clients' shared maps

  if (req.mode === "navigate") {
    e.respondWith(
      fetch(req)
        .then((r) => {
          if (r.ok) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put("/", copy)); }
          return r;
        })
        .catch(() => caches.match("/", { cacheName: SHELL }).then((r) => r || Response.error())),
    );
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    e.respondWith(
      caches.match(req, { cacheName: ASSETS }).then((hit) => hit || fetch(req).then((r) => {
        if (r.ok) { const copy = r.clone(); caches.open(ASSETS).then((c) => c.put(req, copy)).then(trim); }
        return r;
      })),
    );
    return;
  }

  // icons, logos, manifest
  e.respondWith(
    caches.open(SHELL).then((c) => c.match(req).then((hit) => {
      const fresh = fetch(req).then((r) => { if (r.ok) c.put(req, r.clone()); return r; }).catch(() => hit || Response.error());
      return hit || fresh;
    })),
  );
});
