const CACHE_NAME = "intern-doctor-v122";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css?v=122",
  "./generate.js?v=122",
  "./pdf.js?v=122",
  "./app.js?v=122",
  "./terms.js?v=122",
  "./firebase-config.js?v=122",
  "./manifest.webmanifest",
  "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      // cache:"reload" bypasses the HTTP cache so a new version never
      // precaches stale files. One failed file must not block install.
      .then((cache) => Promise.allSettled(
        APP_SHELL.map((url) => cache.add(new Request(url, { cache: "reload" })))
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  // Firebase / library / translation requests are never cached.
  if (url.origin !== self.location.origin) return;
  // The worker script itself always comes from the network so updates
  // are detected immediately (registration also uses updateViaCache:"none").
  if (url.pathname.endsWith("/sw.js")) return;

  const isVersionedAsset = url.searchParams.has("v");

  if (isVersionedAsset) {
    // Versioned assets (?v=NNN) are immutable: cache-first, exact match.
    // A new version link requests different URLs, so it can never be
    // served the old files, and repeat opens are instant.
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        });
      })
    );
    return;
  }

  // Page navigations and unversioned files: stale-while-revalidate.
  // Serve the cached copy instantly, refresh it in the background so
  // the next open has the newest page. Offline falls back to cache.
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      const network = fetch(request, { cache: "no-store" })
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached || caches.match("./index.html"));
      if (cached) {
        event.waitUntil(network.catch(() => {}));
        return cached;
      }
      return network;
    })
  );
});
