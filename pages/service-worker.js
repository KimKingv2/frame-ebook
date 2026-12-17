/*
 * FRAME Reader PWA service worker.
 * App route HTML: network-first, then path-only shell snapshot.
 * Same-origin static UI assets: network-first, then Cache Storage.
 * APIs, Access, book files, signed URLs, local OpenList and Range reads: network only.
 * Book query strings are deliberately removed from shell cache keys.
 */
// Keep the legacy EPUB 2 fixed-layout parser in the versioned core asset graph.
const CACHE_VERSION = "20261217-pdf-highlight-vertical-bounds-r1";
const CACHE_PREFIX = "frame-reader-pwa-";
const FONT_CACHE = "frame-reader-fonts-v1";
const FONT_PATH = "/assets/fonts/NotoSansTC-VF.ttf";
const CORE_FONTS = ["/assets/fonts/NotoSansTC-VF.ttf?v=20261216-font-persistent-cache-r1"];
const SHELL_CACHE = CACHE_PREFIX + "shell-" + CACHE_VERSION;
const ASSET_CACHE = CACHE_PREFIX + "assets-" + CACHE_VERSION;

const APP_ROUTES = [
  "/",
  "/epub-lab/",
  "/reading-stats/",
  "/cloud/",
  "/device-link/"
];

const CORE_ASSETS = [
  "/assets/pwa-register.js?v=20261211-pwa-r2",
  "/assets/brand/frame-reader-icon.svg",
  "/assets/epub-lab-bootstrap.js?v=20261214-return-home-r1",
  "/mac/sync-bootstrap.js?v=20261212-csp-r1",
  "/assets/site.css?v=20261216-book-details-footer-r1",
  "/assets/site.css?v=20261116-cloud-only-r3",
  "/assets/site.css?v=20261116-cloud-manager-r1",
  "/assets/cloud-manager-overlay.css?v=20261212-android-library-fit-r1",
  "/assets/cloud-library.css?v=20261213-live-folder-shelf-r1",
  "/assets/epub-lab.css?v=20261217-pdf-highlight-vertical-bounds-r1",
  "/assets/epub-lab-comics-20261112.js?v=20261217-pdf-highlight-vertical-bounds-r1",
  "/assets/flutter-reader-parity.css?v=20261216-font-persistent-cache-r1",
  "/assets/reading-stats.css",
  "/assets/legacy-cleanup.js?v=20261116-cleanup-r1",
  "/assets/library.js?v=20261216-cloud-source-files-preserve-r1",
  "/assets/cloud-library.js?v=20261216-pdf-cover-r1",
  "/assets/search-normalization.js?v=20261214-bilingual-search-r1",
  "/assets/reading-stats.js?v=20261213-pdf-range-r1",
  "/assets/reader-embed-mode.js?v=20261118-r1",
  "/assets/epub-compat.js?v=20261212-local-session-r2",
  "/assets/epub-lab-comics-20261112.js?v=20261216-cloud-source-files-preserve-r1",
  "/assets/cloud-library-cache.js?v=20261213-pdf-range-r1",
  "/assets/cloud-library-cache.js?v=20261213-cloud-idb-cache-r1",
  "/assets/reader-progress.js?v=20261215-toc-warm-paper-r1",
  "/assets/library-store.js?v=20261216-cloud-source-files-preserve-r1",
  "/assets/reading-tracker.js?v=20261213-pdf-range-r2",
  "/assets/cloud-book-source.js?v=20261215-range-recovery-r1",
  "/assets/pdf-reader.js?v=20261217-pdf-highlight-vertical-bounds-r1",
  "/assets/local-openlist.js?v=20261215-range-recovery-r1",
  "/assets/local-openlist-range.js?v=20261215-range-recovery-r1",
  "/vendor/jszip/jszip.min.js",
  "/vendor/foliate-js/view.js?v=20261216-font-first-render-r1",
  "/vendor/foliate-js/paginator.js?v=20261216-font-first-render-r1",
  "/vendor/foliate-js/overlayer.js",
  "/vendor/foliate-js/epub.js?v=20261213-reader-cache-resume-r1",
  "/vendor/foliate-js/epubcfi.js",
  "/vendor/foliate-js/progress.js",
  "/vendor/foliate-js/text-walker.js",
  "/vendor/foliate-js/vendor/zip.js",
  "/vendor/foliate-js/comic-book.js?v=20261213-reader-cache-resume-r1",
  "/vendor/foliate-js/fixed-layout.js?v=20261215-range-recovery-r1",
  "/vendor/foliate-js/paginator.js?v=20261216-font-first-render-r1",
  "/mac/runtime.js",
  "/assets/icons/Icon-192.png?v=20261215-pwa-assets-r1",
  "/assets/icons/Icon-512.png?v=20261215-pwa-assets-r1",
  "/assets/icons/Icon-maskable-192.png?v=20261215-pwa-assets-r1",
  "/assets/icons/Icon-maskable-512.png?v=20261215-pwa-assets-r1",
  "/assets/covers/essay-preview.svg",
  "/assets/covers/fiction-preview.svg",
  "/assets/covers/frame-sample.svg",
  "/assets/covers/nature-preview.svg"
];

function canonicalAppRoute(pathname) {
  const normalized = pathname === "/" ? "/" : (pathname.endsWith("/") ? pathname : pathname + "/");
  return APP_ROUTES.includes(normalized) ? normalized : null;
}

function isAppShellResponse(response) {
  if (!response || !response.ok || response.status !== 200 || response.redirected) return false;
  if (response.type !== "basic") return false;
  if (!response.url || new URL(response.url).origin !== self.location.origin) return false;
  return (response.headers.get("Content-Type") || "").toLowerCase().includes("text/html");
}

function isCacheableStaticResponse(response) {
  if (!response || !response.ok || response.status !== 200 || response.redirected) return false;
  if (response.type !== "basic") return false;
  const type = (response.headers.get("Content-Type") || "").toLowerCase();
  if (type.includes("text/html")) return false;
  if ((response.headers.get("Cache-Control") || "").toLowerCase().includes("no-store")) return false;
  if ((response.headers.get("Content-Disposition") || "").toLowerCase().includes("attachment")) return false;
  return true;
}

function isStaticUiAsset(url) {
  if (url.origin !== self.location.origin) return false;
  const path = url.pathname;
  if (path.startsWith("/api/") || path === "/health.json" || path.startsWith("/cdn-cgi/")) return false;
  if (path === "/service-worker.js" || path === "/manifest.webmanifest") return false;
  if (path.startsWith("/assets/") || path.startsWith("/vendor/")) return true;
  if (path === "/mac/runtime.js" || path === "/mac/sync.js") return true;
  return false;
}

async function precacheRoute(path) {
  const url = new URL(path, self.location.origin);
  const request = new Request(url.href, { method: "GET", credentials: "same-origin", cache: "reload" });
  try {
    const response = await fetch(request);
    if (isAppShellResponse(response)) {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(new Request(url.href), response.clone());
    }
  } catch (_) {
    // A temporarily unavailable route must not block PWA installation.
  }
}

async function precacheAsset(path) {
  const url = new URL(path, self.location.origin);
  const request = new Request(url.href, { method: "GET", credentials: "same-origin", cache: "reload" });
  try {
    const response = await fetch(request);
    if (isCacheableStaticResponse(response)) {
      const cache = await caches.open(ASSET_CACHE);
      await cache.put(request, response.clone());
    }
  } catch (_) {
    // Runtime requests can fill this entry on a later online visit.
  }
}

async function pruneFontVersions(cache, currentUrl) {
  const current = new URL(currentUrl);
  const keys = await cache.keys();
  await Promise.all(keys.filter(key => {
    const candidate = new URL(key.url);
    return candidate.pathname === current.pathname && candidate.href !== current.href;
  }).map(key => cache.delete(key)));
}

async function precachePersistentFont(path) {
  const url = new URL(path, self.location.origin);
  const request = new Request(url.href, { method: "GET", credentials: "same-origin", cache: "reload" });
  const cache = await caches.open(FONT_CACHE);
  if (await cache.match(request)) {
    await pruneFontVersions(cache, url.href);
    return;
  }
  try {
    const response = await fetch(request);
    if (isCacheableStaticResponse(response)) {
      await cache.put(request, response.clone());
      await pruneFontVersions(cache, url.href);
    }
  } catch (_) {
    // Keep a previously cached font if the new version cannot be downloaded.
  }
}

async function handlePersistentFontAsset(request) {
  const cache = await caches.open(FONT_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (isCacheableStaticResponse(response)) {
      await cache.put(request, response.clone());
    }
    return response;
  } catch (_) {
    return new Response("FRAME Reader：字體尚未下載完成，請先在線上開啟一次。", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
    });
  }
}

async function trimAssetCache(cache) {
  const keys = await cache.keys();
  const excess = keys.length - 220;
  if (excess <= 0) return;
  await Promise.all(keys.slice(0, excess).map(key => cache.delete(key)));
}

async function handleNavigation(request, route) {
  const cacheKey = new Request(new URL(route, self.location.origin).href);
  try {
    const response = await fetch(request);
    if (isAppShellResponse(response)) {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(cacheKey, response.clone()).catch(() => {});
    }
    return response;
  } catch (_) {
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    return new Response("FRAME Reader：目前離線，而且這個頁面尚未快取。請在網路連線時先開啟一次。", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
    });
  }
}

async function handleStaticAsset(request) {
  const cache = await caches.open(ASSET_CACHE);
  try {
    const response = await fetch(request);
    if (isCacheableStaticResponse(response)) {
      await cache.put(request, response.clone()).catch(() => {});
      await trimAssetCache(cache).catch(() => {});
    }
    return response;
  } catch (_) {
    const cached = await cache.match(request);
    if (cached) return cached;
    return new Response("FRAME Reader：這項介面資源尚未快取，請先在線上開啟一次。", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
    });
  }
}

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    await Promise.all(APP_ROUTES.map(precacheRoute));
    await Promise.all(CORE_ASSETS.map(precacheAsset));
    await Promise.all(CORE_FONTS.map(precachePersistentFont));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
    await Promise.all(keys
      .filter(key => key.startsWith(CACHE_PREFIX) && !keep.has(key))
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  if ((self.navigator && self.navigator.userAgent || "").indexOf("FRAMEReaderAndroid/1") >= 0) return;
  const request = event.request;
  if (request.method !== "GET" || request.headers.has("range") || request.headers.has("authorization")) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    const route = canonicalAppRoute(url.pathname);
    if (route) event.respondWith(handleNavigation(request, route));
    return;
  }

  // API, Access, signed file delivery, health and user-selected OpenList URLs
  // never enter this branch and are never written into Cache Storage.
  if (url.pathname === FONT_PATH) {
    event.respondWith(handlePersistentFontAsset(request));
    return;
  }
  if (isStaticUiAsset(url)) event.respondWith(handleStaticAsset(request));
});
