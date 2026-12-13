/* FRAME Reader persistent cache for D1 catalog metadata and R2 cover thumbnails.
 * Original EPUB/CBZ files are deliberately excluded. This module never receives
 * book-file responses and stores only JSON catalog rows plus <=2 MiB image Blobs.
 */
const DB_NAME = "frame-reader-cloud-cache";
const DB_VERSION = 1;
const MAX_COVER_BYTES = 2 * 1024 * 1024;
const CACHE_EVENT = "frame-cloud-library-cache-updated";
let databasePromise = null;
const objectUrls = new Map();
let channel = null;

function ensureChannel() {
  if (typeof BroadcastChannel === "undefined" || channel) return;
  try {
    channel = new BroadcastChannel("frame-reader-cloud-cache-v1");
    channel.onmessage = event => {
      const data = event.data;
      if (!data || data.channel !== "frame-reader-cloud-cache-v1") return;
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(CACHE_EVENT, { detail: data }));
      }
    };
  } catch (_) {}
}

function publish(type, detail = {}) {
  const message = { channel: "frame-reader-cloud-cache-v1", type, detail, at: Date.now() };
  try {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(CACHE_EVENT, { detail: message }));
    }
    ensureChannel();
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", revokeAllObjectUrls, { once: true });
}
    channel?.postMessage(message);
  } catch (_) {}
}
function revokeObjectUrl(key) {
  const url = objectUrls.get(key);
  if (url) {
    try { URL.revokeObjectURL(url); } catch (_) {}
    objectUrls.delete(key);
  }
}
function revokeAllObjectUrls() {
  for (const key of objectUrls.keys()) revokeObjectUrl(key);
}
function openDatabase() {
  if (databasePromise) return databasePromise;
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("此瀏覽器不支援 IndexedDB，無法建立書架長期快取。"));
  }
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("catalog")) {
        db.createObjectStore("catalog", { keyPath: "cacheKey" });
      }
      if (!db.objectStoreNames.contains("covers")) {
        db.createObjectStore("covers", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try { db.close(); } catch (_) {}
        databasePromise = null;
      };
      try {
        if (navigator.storage && typeof navigator.storage.persist === "function") {
          void navigator.storage.persist().catch(() => false);
        }
      } catch (_) {}
      resolve(db);
    };
    request.onerror = () => reject(new Error("無法開啟書架 IndexedDB：" + (request.error?.message || "IndexedDB error")));
    request.onblocked = () => reject(new Error("書架快取資料庫正在被舊版頁面佔用，請關閉其他 FRAME Reader 分頁後重試。"));
  }).catch(error => {
    databasePromise = null;
    throw error;
  });
  return databasePromise;
}
function transaction(stores, mode, execute) {
  return openDatabase().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result;
    let hasResult = false;
    const setResult = value => { result = value; hasResult = true; };
    tx.oncomplete = () => resolve(hasResult ? result : undefined);
    tx.onerror = () => reject(new Error("書架本機快取交易失敗：" + (tx.error?.message || "IndexedDB transaction error")));
    tx.onabort = () => reject(new Error("書架本機快取交易已中止。"));
    try { execute(tx, setResult); }
    catch (error) { try { tx.abort(); } catch (_) {} reject(error); }
  }));
}
function cacheKeyFor(item) {
  const source = item?.cloudSource || item?.source || item || {};
  const id = String(item?.id || source?.id || "");
  const provider = String(source?.provider || item?.provider || "");
  const library = String(source?.library || item?.library || item?.shelf || "");
  const rootPath = String(source?.rootPath || item?.rootPath || "");
  const path = String(source?.path || item?.path || "");
  return path ? [provider, library, rootPath, path].join("\n") : id;
}
function stripBinaryValues(value) {
  if (value == null || typeof value !== "object") return value;
  if (typeof Blob !== "undefined" && value instanceof Blob) return undefined;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return undefined;
  if (Array.isArray(value)) {
    return value.map(stripBinaryValues).filter(item => item !== undefined);
  }
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (/^(?:blob|fileblob|contentblob|bookblob|archiveblob|filebytes|bookbytes|arraybuffer|binarydata|rawfile|fullbook|epubdata|cbzdata)$/i.test(key)) continue;
    const clean = stripBinaryValues(item);
    if (clean !== undefined) output[key] = clean;
  }
  return output;
}
function catalogRecord(item) {
  const clean = stripBinaryValues(item);
  if (!clean || typeof clean !== "object" || !clean.id) return null;
  return { ...clean, cacheKey: cacheKeyFor(clean), _cacheStoredAt: Date.now() };
}
function coverHashesFor(items) {
  const hashes = new Set();
  const add = value => {
    const hash = String(value || "").toLowerCase();
    if (/^[a-f0-9]{64}$/.test(hash)) hashes.add(hash);
  };
  for (const item of items || []) {
    add(item?.cloudCoverHash);
    for (const hash of item?.cloudCoverHashes || []) add(hash);
    for (const file of item?.cloudSource?.files || []) add(file?.coverHash);
  }
  return hashes;
}
async function ensureScope(scope) {
  const value = String(scope || "");
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error("雲端帳戶快取識別碼無效。");
  const changed = await transaction(["catalog", "covers", "meta"], "readwrite", (tx, set) => {
    const meta = tx.objectStore("meta");
    const request = meta.get("cacheScope");
    request.onsuccess = () => {
      const previous = String(request.result?.value || "");
      const didChange = !!previous && previous !== value;
      if (didChange) {
        tx.objectStore("catalog").clear();
        tx.objectStore("covers").clear();
        meta.delete("catalogReady");
        meta.delete("catalogRefreshedAt");
      }
      meta.put({ key: "cacheScope", value });
      set(didChange);
    };
  });
  if (changed) revokeAllObjectUrls();
  return changed;
}
export async function getCacheScope() {
  return transaction(["meta"], "readonly", (tx, set) => {
    const request = tx.objectStore("meta").get("cacheScope");
    request.onsuccess = () => set(String(request.result?.value || ""));
  });
}
export async function readCatalog() {
  return transaction(["catalog", "meta"], "readonly", (tx, set) => {
    let records = [];
    let ready = false;
    let done = 0;
    const finish = () => {
      if (++done !== 2) return;
      set(ready ? records.map(({ cacheKey, _cacheStoredAt, ...item }) => item) : null);
    };
    const booksRequest = tx.objectStore("catalog").getAll();
    booksRequest.onsuccess = () => { records = booksRequest.result || []; finish(); };
    const readyRequest = tx.objectStore("meta").get("catalogReady");
    readyRequest.onsuccess = () => { ready = readyRequest.result?.value === true; finish(); };
  });
}
export async function replaceCatalog(scope, items) {
  const value = String(scope || "");
  await ensureScope(value);
  const records = (Array.isArray(items) ? items : []).map(catalogRecord).filter(Boolean);
  const usedHashes = coverHashesFor(records);
  await transaction(["catalog", "covers", "meta"], "readwrite", (tx, set) => {
    const catalog = tx.objectStore("catalog");
    catalog.clear();
    records.forEach(record => catalog.put(record));
    const covers = tx.objectStore("covers");
    const request = covers.getAll();
    request.onsuccess = () => {
      for (const cover of request.result || []) {
        if (cover.scope === value && !usedHashes.has(String(cover.hash || ""))) {
          covers.delete(cover.key);
          revokeObjectUrl(cover.key);
        }
      }
    };
    const meta = tx.objectStore("meta");
    meta.put({ key: "catalogReady", value: true });
    meta.put({ key: "catalogRefreshedAt", value: Date.now() });
    set(records.length);
  });
  publish("catalog-replaced", { count: records.length });
  return records.length;
}
export async function upsertCatalogBook(scope, item) {
  const value = String(scope || "");
  await ensureScope(value);
  const record = catalogRecord(item);
  if (!record) return false;
  await transaction(["catalog"], "readwrite", tx => {
    tx.objectStore("catalog").put(record);
  });
  publish("catalog-updated", { id: String(item.id || "") });
  return true;
}
function pathMatches(item, descriptor) {
  const source = item?.cloudSource || item?.source || item || {};
  if (descriptor.id && String(item?.id || "") !== String(descriptor.id)) return false;
  if (descriptor.library && String(source.library || item?.library || item?.shelf || "") !== String(descriptor.library)) return false;
  if (descriptor.rootPath && String(source.rootPath || item?.rootPath || "") !== String(descriptor.rootPath)) return false;
  if (descriptor.path && String(source.path || item?.path || "") !== String(descriptor.path)) return false;
  return true;
}
function cleanupUnusedCovers(tx, scope, records) {
  const used = coverHashesFor(records);
  const covers = tx.objectStore("covers");
  const request = covers.getAll();
  request.onsuccess = () => {
    for (const cover of request.result || []) {
      if (cover.scope === scope && !used.has(String(cover.hash || ""))) {
        covers.delete(cover.key);
        revokeObjectUrl(cover.key);
      }
    }
  };
}
export async function removeCatalogEntry(descriptor = {}) {
  const scope = await getCacheScope();
  if (!scope) return 0;
  return transaction(["catalog", "covers"], "readwrite", (tx, set) => {
    const store = tx.objectStore("catalog");
    const request = store.getAll();
    request.onsuccess = () => {
      const records = request.result || [];
      let removed = 0;
      for (const item of records) {
        if (pathMatches(item, descriptor)) {
          store.delete(item.cacheKey);
          removed++;
        }
      }
      cleanupUnusedCovers(tx, scope, records.filter(item => !pathMatches(item, descriptor)));
      set(removed);
    };
  }).then(removed => {
    publish("catalog-invalidated", { removed });
    return removed;
  });
}
export async function invalidateCatalogScope({ library = "", rootPath = "", targetPath = "" } = {}) {
  const scope = await getCacheScope();
  if (!scope) return 0;
  const base = String(rootPath || "").replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const target = String(targetPath || base).replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (target !== base && !(base === "/" ? target.startsWith("/") : target.startsWith(base + "/"))) {
    throw new Error("本機快取清理範圍不在書庫根目錄內。");
  }
  return transaction(["catalog", "covers"], "readwrite", (tx, set) => {
    const store = tx.objectStore("catalog");
    const request = store.getAll();
    request.onsuccess = () => {
      const records = request.result || [];
      const keep = [];
      let removed = 0;
      for (const item of records) {
        const source = item?.cloudSource || item?.source || item || {};
        const itemLibrary = String(source.library || item?.library || item?.shelf || "");
        const itemRoot = String(source.rootPath || item?.rootPath || "").replace(/\\/g, "/").replace(/\/+$/, "") || "/";
        const itemPath = String(source.path || item?.path || "").replace(/\\/g, "/");
        const inTarget = target === base
          ? itemPath === base || itemPath.startsWith(base === "/" ? "/" : base + "/")
          : itemPath === target || itemPath.startsWith(target + "/");
        if ((!library || itemLibrary === library) && itemRoot === base && inTarget) {
          store.delete(item.cacheKey);
          removed++;
        } else keep.push(item);
      }
      cleanupUnusedCovers(tx, scope, keep);
      set(removed);
    };
  }).then(removed => {
    publish("catalog-invalidated", { removed, library, rootPath: base, targetPath: target });
    return removed;
  });
}
export async function getCoverObjectUrl(hashValue) {
  const hash = String(hashValue || "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("封面雜湊格式無效。");
  const scope = await getCacheScope();
  if (!scope) throw new Error("尚未取得目前 Cloudflare Access 帳戶的書庫快取識別碼。");
  const key = scope + "::" + hash;
  if (objectUrls.has(key)) return objectUrls.get(key);
  const read = () => transaction(["covers"], "readonly", (tx, set) => {
    const request = tx.objectStore("covers").get(key);
    request.onsuccess = () => set(request.result || null);
  });
  let record = await read();
  let blob = record?.blob instanceof Blob ? record.blob : null;
  if (!blob) {
    const response = await fetch("/api/cloud/covers?hash=" + encodeURIComponent(hash), {
      credentials: "same-origin",
      cache: "no-store"
    });
    if (!response.ok) throw new Error("讀取 R2 封面失敗：HTTP " + response.status);
    blob = await response.blob();
    const mime = String(blob.type || response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!blob.size || blob.size > MAX_COVER_BYTES || !["image/webp", "image/jpeg", "image/png"].includes(mime)) {
      throw new Error("R2 封面縮圖格式或大小不符合本機快取限制。");
    }
    if (blob.type !== mime) blob = blob.slice(0, blob.size, mime);
    const activeScope = await getCacheScope();
    if (activeScope !== scope) throw new Error("Cloudflare Access 帳戶已切換，已取消舊帳戶封面快取。");
    record = { key, scope, hash, blob, mime, size: blob.size, cachedAt: Date.now(), lastUsedAt: Date.now() };
    try {
      await transaction(["covers"], "readwrite", tx => { tx.objectStore("covers").put(record); });
    } catch (_) {
      // Keep the current view usable even when the browser denies persistent storage.
    }
  } else {
    record.lastUsedAt = Date.now();
    try { await transaction(["covers"], "readwrite", tx => { tx.objectStore("covers").put(record); }); } catch (_) {}
  }
  const url = URL.createObjectURL(blob);
  objectUrls.set(key, url);
  return url;
}
export async function getCacheDiagnostics() {
  const scope = await getCacheScope();
  return transaction(["catalog", "covers", "meta"], "readonly", (tx, set) => {
    let catalogCount = 0, coverCount = 0, ready = false, refreshedAt = 0, remaining = 0;
    const finish = () => {
      if (++remaining !== 4) return;
      set({ scope, catalogCount, coverCount, catalogReady: ready, refreshedAt });
    };
    const a = tx.objectStore("catalog").count();
    a.onsuccess = () => { catalogCount = Number(a.result || 0); finish(); };
    const b = tx.objectStore("covers").count();
    b.onsuccess = () => { coverCount = Number(b.result || 0); finish(); };
    const c = tx.objectStore("meta").get("catalogReady");
    c.onsuccess = () => { ready = c.result?.value === true; finish(); };
    const d = tx.objectStore("meta").get("catalogRefreshedAt");
    d.onsuccess = () => { refreshedAt = Number(d.result?.value || 0); finish(); };
  });
}


ensureChannel();
