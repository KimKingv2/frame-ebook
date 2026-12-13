function makeWebDavMemoryFile(raw, record) {
  let bytes;
  if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else {
    throw new Error("WebDAV EPUB 記憶體通道沒有回傳二進位資料。");
  }
  if (!bytes.byteLength) throw new Error("WebDAV 回傳的 EPUB 檔案是空的。");
  const fileName = String(record.fileName || "book.epub");
  return {
    name: fileName,
    type: "application/epub+zip",
    size: bytes.byteLength,
    lastModified: Number(record.lastModified) || Date.now(),
    frameDeliveryMode: "webdav-native-ram",
    frameMemoryBytes: bytes
  };
}

function makeFile(rawBytes, record, deliveryMode) {
  const fileName = String(record.fileName || "book." + String(record.format || "epub").toLowerCase());
  const mime = String(record.format || "").toUpperCase() === "CBZ"
    ? "application/vnd.comicbook+zip"
    : "application/epub+zip";
  const modified = Number(record.lastModified) || Date.now();
  let bytes;
  if (rawBytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(rawBytes);
  } else if (ArrayBuffer.isView(rawBytes)) {
    bytes = new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  } else {
    throw new Error("雲端書檔沒有回傳可用的記憶體資料。");
  }
  if (!bytes.byteLength) throw new Error("雲端書檔是空的。");

  // Keep the original archive in a JavaScript Uint8Array, never wrap it in a
  // browser File/Blob that the user agent may choose to back with disk storage.
  // Foliate's ZIP BlobReader only needs size + slice().arrayBuffer().
  const size = bytes.byteLength;
  const normalizeIndex = (value, fallback) => {
    if (value === undefined || value === null) return fallback;
    const number = Number(value);
    if (!Number.isFinite(number)) return 0;
    const integer = Math.trunc(number);
    return integer < 0 ? Math.max(size + integer, 0) : Math.min(integer, size);
  };
  return {
    name: fileName,
    type: mime,
    size,
    lastModified: modified,
    frameDeliveryMode: String(deliveryMode || "stream"),
    frameMemoryBytes: bytes,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    slice(start = 0, end = size) {
      const from = normalizeIndex(start, 0);
      const to = Math.max(from, normalizeIndex(end, size));
      const part = bytes.subarray(from, to);
      return {
        size: part.byteLength,
        type: mime,
        async arrayBuffer() {
          return part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength);
        }
      };
    }
  };
}

function makeWebDavRangeFile(record, profileId, size) {
  const tauri = window.__TAURI__;
  const CHUNK_SIZE = 1024 * 1024;
  const fileName = String(record.fileName || "comic.cbz");
  const file = {
    name: fileName,
    type: "application/vnd.comicbook+zip",
    size: Number(size),
    lastModified: Number(record.lastModified) || Date.now(),
    frameDeliveryMode: "webdav-native-range",
    async arrayBuffer() {
      return readBytes(0, file.size);
    },
    slice(start = 0, end = file.size) {
      const normalize = (value, fallback) => {
        const number = value === undefined ? fallback : Math.trunc(Number(value) || 0);
        return number < 0 ? Math.max(0, file.size + number) : Math.min(file.size, Math.max(0, number));
      };
      const from = normalize(start, 0);
      const to = Math.max(from, normalize(end, file.size));
      return {
        size: to - from,
        async arrayBuffer() { return readBytes(from, to); }
      };
    }
  };

  async function readBytes(start, end) {
    const length = end - start;
    const output = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const count = Math.min(CHUNK_SIZE, length - offset);
      const raw = await tauri.core.invoke("webdav_read_range", {
        profileId: String(profileId),
        path: String(record.cloudSource.path || ""),
        start: start + offset,
        length: count
      });
      let chunk;
      if (raw instanceof ArrayBuffer) {
        chunk = new Uint8Array(raw);
      } else if (ArrayBuffer.isView(raw)) {
        chunk = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      } else {
        throw new Error("WebDAV Range 通道沒有回傳二進位資料。");
      }
      if (chunk.byteLength !== count) {
        throw new Error("漫畫 Range 資料長度不符：預期 " + count + " bytes，實際 " + chunk.byteLength + " bytes。");
      }
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output.buffer;
  }

  return file;
}

async function responseError(response) {
  let data = {};
  try { data = await response.json(); } catch (_) {}
  const error = new Error(data.error || "雲端書檔讀取失敗：HTTP " + response.status);
  error.status = response.status;
  return error;
}

export async function fetchCloudBookFile(record) {
  if (!record || !record.cloudSource) throw new Error("這筆書籍沒有 Alist／OpenList 雲端來源資訊。");
  const source = record.cloudSource;
  if (String(source.provider || "") === "webdav") {
    const tauri = window.__TAURI__;
    if (!tauri || !tauri.core || !tauri.core.invoke) {
      throw new Error("Mac 原生 WebDAV 通道尚未啟動，請重新開啟 FRAME Ebook。");
    }
    const profileId = String(source.profileId || "");
    const isCbz = String(record.format || "").toLowerCase() === "cbz"
      || /\.cbz$/i.test(String(record.fileName || source.path || ""));
    if (isCbz) {
      const size = await tauri.core.invoke("webdav_get_file_size", {
        profileId,
        path: String(source.path || "")
      });
      if (!Number.isSafeInteger(Number(size)) || Number(size) <= 0) {
        throw new Error("WebDAV 回報的 CBZ 檔案大小不正確。");
      }
      return makeWebDavRangeFile(record, profileId, Number(size));
    }

    const raw = await tauri.core.invoke("webdav_download_file_memory", {
      profileId,
      path: String(source.path || "")
    });
    return makeWebDavMemoryFile(raw, record);
  }
  if (String(source.provider || "") === "local") {
    const local = await import("/assets/local-openlist.js?v=20261213-ram-only-r1");
    const bytes = await local.fetchLocalFileArrayBuffer(String(source.path || ""));
    return makeFile(bytes, record, "local-direct");
  }
  if (!["vps", "worker", "mobile"].includes(String(source.provider || ""))) {
    throw new Error("FRAME Reader 不支援這個 Alist／OpenList 來源。");
  }

  const baseParams = {
    provider: String(source.provider),
    library: String(source.library || record.shelf || "books"),
    root_path: String(source.rootPath || ""),
    path: String(source.path || "")
  };
  const sourceLibrary = String(source.library || record.shelf || "books").toLowerCase();
  const isComicLibrary = sourceLibrary === "comics";
  const isAndroidNativeShell = (navigator.userAgent || "").indexOf("FRAMEReaderAndroid/1") >= 0;
  let directError = null;

  // The Android WebView shell requests a native-followed 302 for both EPUB
  // and CBZ. The WebViewClient intercepts this same-origin request and returns
  // the upstream body as a same-origin response, so CDN CORS is not required.
  // Ordinary browsers retain the existing browser-CORS redirect attempt for CBZ.
  if (isAndroidNativeShell || isComicLibrary) {
    const redirectQuery = new URLSearchParams({ ...baseParams, delivery: "redirect" });
    try {
      const directResponse = await fetch("/api/cloud/file?" + redirectQuery.toString(), {
        method: "GET",
        mode: "cors",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "follow"
      });
      if (directResponse.ok) {
        return makeFile(await directResponse.arrayBuffer(), record, isAndroidNativeShell ? "native-302" : "redirect");
      }
      directError = await responseError(directResponse);
      try { await directResponse.body?.cancel(); } catch (_) {}
      if (directResponse.status === 401) throw directError;
    } catch (error) {
      // A CDN CORS rejection or native direct-transport failure falls back to
      // the same-origin Cloudflare stream. Access expiry remains a hard error.
      if (error && error.status === 401) throw error;
      directError = error;
    }
    console.info("[FRAME Reader] Direct redirect unavailable; falling back to Cloudflare Pages stream.",
      String(directError && directError.message || directError || "unknown error").slice(0, 180));
  }

  const streamQuery = new URLSearchParams({ ...baseParams, delivery: "stream" });
  const response = await fetch("/api/cloud/file?" + streamQuery.toString(), {
    method: "GET",
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store"
  });
  if (!response.ok) throw await responseError(response);
  return makeFile(await response.arrayBuffer(), record, "cloudflare-proxy");
}
