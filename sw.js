const CACHE_NAME = "intern-doctor-v101";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css?v=101",
  "./generate.js?v=101",
  "./pdf.js?v=101",
  "./app.js?v=101",
  "./terms.js?v=101",
  "./firebase-config.js?v=101",
  "./manifest.webmanifest",
  "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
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
  // طلبات Firebase وقاعدة البيانات ما تتخزنش في الكاش.
  if (url.origin !== self.location.origin) return;

  // الصفحة والملفات الأساسية: النت الأول عشان أي تعديل جديد يظهر على طول،
  // والكاش بديل بس لو النت قاطع (أوفلاين).
  event.respondWith(
    fetch(request, { cache: "no-store" })
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request, { ignoreSearch: true })
        .then((cached) => cached || caches.match("./index.html")))
  );
});
