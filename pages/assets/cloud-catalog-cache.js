/*
 * FRAME Reader durable cloud catalogue and cover cache.
 *
 * D1 and R2 remain authoritative. This IndexedDB database stores only a
 * rebuildable bookshelf snapshot and small cover thumbnails. EPUB/CBZ bytes,
 * file responses and Range responses must never be written here.
 */
const DB_NAME = "frame-reader-cloud-cache";
const DB_VERSION = 1;
const CATALOG_KEY = "bookshelf-v1";
const MAX_COVER_BYTES = 2 * 1024 * 1024;
const HASH_RE = /^[a-f0-9]{64}$/i;

let databasePromise = null;
let catalogRefreshPromise = null;
let prefetchPromise = null;
let persistPromise = null;
const coverObjectUrls = new Map();
const coverFetchPromises = new Map();

function openDatabase() {
  if (!globalThis.indexedDB) return Promise.reject(new Error("此瀏覽器不支援 IndexedDB。"));
  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("catalogs")) db.createObjectStore("catalogs", { keyPath: "key" });
      if (!db.objectStoreNames.contains("covers")) db.createObjectStore("covers", { keyPath: "hash" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try { db.close(); } catch (_) {}
        databasePromise = null;
      };
      resolve(db);
      requestPersistentStorage();
    };
    request.onerror = () => reject(request.error || new Error("無法開啟本機書庫快取。"));
    request.onblocked = () => reject(new Error("本機書庫快取正被其他分頁更新，請關閉舊分頁後重試。"));
  }).catch(error => {
    databasePromise = null;
    throw error;
  });
  return databasePromise;
}

function requestPersistentStorage() {
  if (persistPromise) return persistPromise;
  persistPromise = (async () => {
    try {
      if (navigator.storage && typeof navigator.storage.persist === "function") {
        await navigator.storage.persist();
      }
    } catch (_) {}
  })();
  return persistPromise;
}

function runTransaction(storeNames, mode, action) {
  return openDatabase().then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction(storeNames, mode);
    let value;
    let hasValue = false;
    const setValue = next => { value = next; hasValue = true; };
    transaction.oncomplete = () => resolve(hasValue ? value : undefined);
    transaction.onerror = () => reject(transaction.error || new Error("本機書庫快取交易失敗。"));
    transaction.onabort = () => reject(transaction.error || new Error("本機書庫快取交易已中止。"));
    try { action(transaction, setValue); }
    catch (error) {
      try { transaction.abort(); } catch (_) {}
      reject(error);
    }
  }));
}

function validHash(value) {
  const hash = String(value || "").toLowerCase();
  return HASH_RE.test(hash) ? hash : "";
}

function coverHashes(items) {
  const hashes = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.cloudCoverStatus === "ready") {
      const hash = validHash(item.cloudCoverHash);
      if (hash) hashes.add(hash);
    }
    for (const value of Array.isArray(item?.cloudCoverHashes) ? item.cloudCoverHashes : []) {
      const hash = validHash(value);
      if (hash) hashes.add(hash);
    }
    for (const file of Array.isArray(item?.cloudSource?.files) ? item.cloudSource.files : []) {
      if (file?.coverStatus === "ready") {
        const hash = validHash(file.coverHash);
        if (hash) hashes.add(hash);
      }
    }
  }
  return hashes;
}

function revokeCoverObjectUrl(hash) {
  const url = coverObjectUrls.get(hash);
  if (url) {
    try { URL.revokeObjectURL(url); } catch (_) {}
    coverObjectUrls.delete(hash);
  }
}

function notifyCatalogUpdated(detail = {}) {
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("frame-cloud-catalog-updated", { detail }));
  }
}

export async function readCachedCloudCatalog() {
  try {
    return await runTransaction(["catalogs"], "readonly", (tx, set) => {
      const request = tx.objectStore("catalogs").get(CATALOG_KEY);
      request.onsuccess = () => set(request.result || null);
      request.onerror = () => { try { tx.abort(); } catch (_) {} };
    });
  } catch (_) {
    return null;
  }
}

export async function writeCachedCloudCatalog(items, options = {}) {
  if (!Array.isArray(items)) throw new Error("雲端書架資料格式無效，無法更新本機快取。");
  const now = Date.now();
  const referencedHashes = coverHashes(items);
  const shouldPrune = options.completeSnapshot !== false;

  await runTransaction(["catalogs", "covers", "meta"], "readwrite", (tx, set) => {
    tx.objectStore("catalogs").put({
      key: CATALOG_KEY,
      version: 1,
      items,
      itemCount: items.length,
      fetchedAt: now,
      completeSnapshot: shouldPrune
    });
    tx.objectStore("meta").put({ key: "lastCatalogSyncAt", value: now });

    if (shouldPrune) {
      const request = tx.objectStore("covers").getAll();
      request.onsuccess = () => {
        for (const cover of request.result || []) {
          if (!referencedHashes.has(String(cover.hash || ""))) {
            tx.objectStore("covers").delete(cover.hash);
            revokeCoverObjectUrl(String(cover.hash || ""));
          }
        }
      };
    }
    set({ itemCount: items.length, fetchedAt: now, completeSnapshot: shouldPrune });
  });

  notifyCatalogUpdated({ items, fetchedAt: now, source: "cloud" });
  return items;
}

async function readCachedCover(hash) {
  if (!validHash(hash)) return null;
  try {
    return await runTransaction(["covers"], "readonly", (tx, set) => {
      const request = tx.objectStore("covers").get(String(hash).toLowerCase());
      request.onsuccess = () => set(request.result || null);
      request.onerror = () => { try { tx.abort(); } catch (_) {} };
    });
  } catch (_) {
    return null;
  }
}

async function fetchAndCacheCover(hash) {
  const key = validHash(hash);
  if (!key) return null;
  if (coverFetchPromises.has(key)) return coverFetchPromises.get(key);

  const promise = (async () => {
    const cached = await readCachedCover(key);
    if (cached?.blob instanceof Blob && cached.blob.size > 0) return cached.blob;

    const response = await fetch("/api/cloud/covers?hash=" + encodeURIComponent(key), {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store"
    });
    if (!response.ok) throw new Error("封面下載失敗（HTTP " + response.status + "）。");
    const type = String(response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (!["image/webp", "image/jpeg", "image/png"].includes(type)) {
      throw new Error("封面回應不是受支援的圖片格式。");
    }
    const blob = await response.blob();
    if (!blob.size || blob.size > MAX_COVER_BYTES) throw new Error("封面縮圖大小無效或超過 2 MiB。");

    try {
      await runTransaction(["covers"], "readwrite", tx => {
        tx.objectStore("covers").put({
          hash: key,
          blob,
          mime: type,
          sizeBytes: blob.size,
          cachedAt: Date.now()
        });
      });
    } catch (_) {}
    return blob;
  })().finally(() => coverFetchPromises.delete(key));

  coverFetchPromises.set(key, promise);
  return promise;
}

export async function getCloudCoverObjectUrl(hash) {
  const key = validHash(hash);
  if (!key) return null;
  if (coverObjectUrls.has(key)) return coverObjectUrls.get(key);

  try {
    const blob = await fetchAndCacheCover(key);
    if (!blob) return null;
    if (coverObjectUrls.has(key)) return coverObjectUrls.get(key);
    const url = URL.createObjectURL(blob);
    coverObjectUrls.set(key, url);
    return url;
  } catch (_) {
    return null;
  }
}

async function hasCachedCover(hash) {
  const record = await readCachedCover(hash);
  return !!(record?.blob instanceof Blob && record.blob.size > 0);
}

async function cacheCoverWithoutObjectUrl(hash) {
  try {
    await fetchAndCacheCover(hash);
    return true;
  } catch (_) {
    return false;
  }
}

export async function prefetchCloudCovers(items, options = {}) {
  if (!Array.isArray(items)) return { total: 0, cached: 0, failed: 0 };
  if (prefetchPromise && options.force !== true) return prefetchPromise;

  prefetchPromise = (async () => {
    const hashes = [...coverHashes(items)];
    let cached = 0;
    let failed = 0;
    let cursor = 0;
    const concurrency = Math.max(1, Math.min(4, Number(options.concurrency) || 3));

    async function worker() {
      while (cursor < hashes.length) {
        const hash = hashes[cursor++];
        if (await hasCachedCover(hash)) {
          cached++;
          continue;
        }
        const ok = await cacheCoverWithoutObjectUrl(hash);
        if (ok) cached++;
        else failed++;
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, hashes.length) }, () => worker()));
    return { total: hashes.length, cached, failed };
  })().finally(() => { prefetchPromise = null; });

  return prefetchPromise;
}

export async function refreshCloudCatalogCache(options = {}) {
  if (catalogRefreshPromise && options.force !== true) return catalogRefreshPromise;
  if (catalogRefreshPromise && options.force === true) {
    try { await catalogRefreshPromise; } catch (_) {}
  }

  catalogRefreshPromise = (async () => {
    const response = await fetch("/api/reading/bookshelf", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store"
    });
    let data = {};
    try { data = await response.json(); } catch (_) {}
    if (!response.ok || data?.ok === false || data?.error || !Array.isArray(data?.items)) {
      throw new Error(data?.error || "讀取 D1 雲端書架失敗（HTTP " + response.status + "）。");
    }

    const completeSnapshot = data.truncated !== true;
    try { await writeCachedCloudCatalog(data.items, { completeSnapshot }); } catch (_) {}
    if (options.prefetchCovers !== false) {
      void prefetchCloudCovers(data.items).catch(() => {});
    }
    return data.items;
  })().finally(() => { catalogRefreshPromise = null; });

  return catalogRefreshPromise;
}

export async function clearCloudCatalogCache() {
  await runTransaction(["catalogs", "covers", "meta"], "readwrite", tx => {
    tx.objectStore("catalogs").clear();
    tx.objectStore("covers").clear();
    tx.objectStore("meta").clear();
  });
  for (const hash of [...coverObjectUrls.keys()]) revokeCoverObjectUrl(hash);
  coverFetchPromises.clear();
  notifyCatalogUpdated({ items: [], cleared: true, source: "cloud" });
  return true;
}

export async function removeCachedCloudCovers(hashes = []) {
  const keys = [...new Set((Array.isArray(hashes) ? hashes : []).map(validHash).filter(Boolean))];
  if (!keys.length) return 0;
  await runTransaction(["covers"], "readwrite", tx => {
    const store = tx.objectStore("covers");
    keys.forEach(hash => store.delete(hash));
  });
  keys.forEach(revokeCoverObjectUrl);
  return keys.length;
}
