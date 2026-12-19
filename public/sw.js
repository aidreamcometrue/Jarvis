const CACHE_NAME = "jarvis-pwa-v1.4";
const STATE_CACHE = "jarvis-state-v1.4";
const ALLOWED_CACHES = new Set([CACHE_NAME, STATE_CACHE]);
const STATIC_ASSETS = ["/", "/index.html", "/styles.css", "/app.js", "/manifest.json"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => !ALLOWED_CACHES.has(k)).map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  // Never intercept or cache mutating requests (POST/PUT/DELETE)
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);

  // Network-first with offline read-only cache fallback for /api/state
  if (url.pathname === "/api/state") {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(STATE_CACHE).then((cache) => cache.put(event.request, copy));
          }
          return res;
        })
        .catch(async () => {
          const cached = await caches.match(event.request);
          if (cached) {
            const headers = new Headers(cached.headers);
            headers.set("X-Jarvis-Offline-Cache", "1");
            return new Response(cached.body, {
              status: cached.status,
              statusText: cached.statusText,
              headers,
            });
          }
          return new Response(JSON.stringify({ ok: false, offline: true }), {
            status: 503,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        })
    );
    return;
  }

  // Never cache other live /api/* endpoints
  if (url.pathname.startsWith("/api/")) return;

  // Static assets: network-first, updating versioned cache, falling back to cache offline
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
