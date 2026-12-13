function getRecordFormat(record) {
  const explicit = String(record && record.format || "").toUpperCase();
  if (["EPUB", "CBZ", "PDF"].includes(explicit)) return explicit;
  const name = String(record && (record.fileName || record.cloudSource && record.cloudSource.path) || "");
  const extension = name.split(".").pop().toUpperCase();
  return ["EPUB", "CBZ", "PDF"].includes(extension) ? extension : "EPUB";
}

function getMimeType(format) {
  if (format === "PDF") return "application/pdf";
  if (format === "CBZ") return "application/vnd.comicbook+zip";
  return "application/epub+zip";
}

function makeRangeFile(record, readRange, deliveryMode) {
  const format = getRecordFormat(record);
  const fileName = String(record.fileName || "book." + format.toLowerCase());
  const size = Number(record.size);
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error("雲端書庫沒有提供有效檔案大小，無法安全啟用 Range 閱讀。請重新掃描此檔案。");
  }

  const normalizeIndex = (value, fallback) => {
    if (value === undefined || value === null) return fallback;
    const number = Number(value);
    if (!Number.isFinite(number)) return 0;
    const integer = Math.trunc(number);
    return integer < 0 ? Math.max(size + integer, 0) : Math.min(integer, size);
  };

  return {
    name: fileName,
    type: getMimeType(format),
    size,
    lastModified: Number(record.lastModified) || Date.now(),
    frameDeliveryMode: String(deliveryMode || "range"),
    async arrayBuffer() {
      return readRange(0, size);
    },
    slice(start = 0, end = size) {
      const from = normalizeIndex(start, 0);
      const to = Math.max(from, normalizeIndex(end, size));
      return {
        size: to - from,
        type: getMimeType(format),
        async arrayBuffer() {
          if (to <= from) return new ArrayBuffer(0);
          return readRange(from, to);
        }
      };
    }
  };
}

function validateRangeResponse(response, start, end, totalSize) {
  if (response.status !== 206) {
    const error = new Error(
      response.status === 200
        ? "來源伺服器忽略了 HTTP Range。為避免整本書被下載，FRAME 已停止這次讀取。"
        : "讀取雲端書檔 Range 失敗（HTTP " + response.status + "）。"
    );
    error.status = response.status;
    return Promise.reject(error);
  }

  const expectedEnd = Math.min(end, totalSize) - 1;
  const contentRange = response.headers.get("Content-Range") || "";
  const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!match ||
      Number(match[1]) !== start ||
      Number(match[2]) !== expectedEnd ||
      Number(match[3]) !== totalSize) {
    try { response.body?.cancel(); } catch (_) {}
    return Promise.reject(new Error("雲端來源回傳的 Content-Range 與請求不一致，已中止讀取。"));
  }

  return response.arrayBuffer().then(buffer => {
    const expectedLength = expectedEnd - start + 1;
    if (buffer.byteLength !== expectedLength) {
      throw new Error("雲端 Range 資料長度不符：預期 " + expectedLength + " bytes，實際 " + buffer.byteLength + " bytes。");
    }
    return buffer;
  });
}

function buildServerFileUrl(record, delivery) {
  const source = record.cloudSource || {};
  const query = new URLSearchParams({
    provider: String(source.provider || ""),
    library: String(source.library || record.shelf || "books"),
    root_path: String(source.rootPath || ""),
    path: String(source.path || ""),
    delivery
  });
  return "/api/cloud/file?" + query.toString();
}

async function readServerRange(record, start, end, delivery) {
  const url = buildServerFileUrl(record, delivery);
  const response = await fetch(url, {
    method: "GET",
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store",
    headers: { Range: "bytes=" + start + "-" + (end - 1) }
  });
  return validateRangeResponse(response, start, end, Number(record.size));
}

function makeWebDavRangeFile(record, profileId, size) {
  const CHUNK_SIZE = 1024 * 1024;
  const format = getRecordFormat(record);
  return makeRangeFile(
    { ...record, size },
    async (start, end) => {
      const length = end - start;
      const output = new Uint8Array(length);
      let offset = 0;
      while (offset < length) {
        const count = Math.min(CHUNK_SIZE, length - offset);
        const raw = await window.__TAURI__.core.invoke("webdav_read_range", {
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
          throw new Error("WebDAV Range 資料長度不符：預期 " + count + " bytes，實際 " + chunk.byteLength + " bytes。");
        }
        output.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return output.buffer;
    },
    "webdav-native-range-" + format.toLowerCase()
  );
}

async function responseError(response) {
  let data = {};
  try { data = await response.json(); } catch (_) {}
  const error = new Error(data.error || "雲端書檔讀取失敗：HTTP " + response.status);
  error.status = response.status;
  return error;
}

export async function getCloudBookPdfUrl(record) {
  if (!record || !record.cloudSource || getRecordFormat(record) !== "PDF") {
    throw new Error("這筆書籍不是有效的雲端 PDF。");
  }
  const source = record.cloudSource;
  if (String(source.provider || "") === "local") {
    const local = await import("/assets/local-openlist.js?v=20261213-range-reader-r1");
    return local.getLocalFileUrl(String(source.path || ""));
  }
  if (![ "vps", "worker", "mobile" ].includes(String(source.provider || ""))) {
    throw new Error("目前 PDF 閱讀不支援這個來源。");
  }
  const isAndroidNativeShell = String(navigator.userAgent || "").indexOf("FRAMEReaderAndroid/1") >= 0;
  return new URL(buildServerFileUrl(record, isAndroidNativeShell ? "redirect" : "stream"), location.origin).href;
}

export async function fetchCloudBookFile(record) {
  if (!record || !record.cloudSource) {
    throw new Error("這筆書籍沒有 Alist／OpenList 雲端來源資訊。");
  }

  const source = record.cloudSource;
  const format = getRecordFormat(record);

  if (String(source.provider || "") === "webdav") {
    const tauri = window.__TAURI__;
    if (!tauri || !tauri.core || !tauri.core.invoke) {
      throw new Error("Mac 原生 WebDAV 通道尚未啟動，請重新開啟 FRAME Ebook。");
    }
    const profileId = String(source.profileId || "");
    const size = await tauri.core.invoke("webdav_get_file_size", {
      profileId,
      path: String(source.path || "")
    });
    if (!Number.isSafeInteger(Number(size)) || Number(size) <= 0) {
      throw new Error("WebDAV 回報的檔案大小不正確。");
    }
    return makeWebDavRangeFile(record, profileId, Number(size));
  }

  if (String(source.provider || "") === "local") {
    const local = await import("/assets/local-openlist.js?v=20261213-range-reader-r1");
    const info = await local.getLocalFileDetails(String(source.path || ""));
    const size = Number(info && info.size) || Number(record.size) || 0;
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new Error("本地 OpenList 沒有提供有效檔案大小，請重新掃描此檔案。");
    }
    return makeRangeFile(
      { ...record, size },
      async (start, end) => {
        const response = await local.fetchLocalFileRange(String(source.path || ""), start, end - 1);
        return validateRangeResponse(response, start, end, size);
      },
      "local-openlist-range"
    );
  }

  if (![ "vps", "worker", "mobile" ].includes(String(source.provider || ""))) {
    throw new Error("FRAME Reader 不支援這個 Alist／OpenList 來源。");
  }

  const isAndroidNativeShell = String(navigator.userAgent || "").indexOf("FRAMEReaderAndroid/1") >= 0;
  const primaryDelivery = isAndroidNativeShell ? "redirect" : "stream";
  const fallbackDelivery = primaryDelivery === "redirect" ? "stream" : "";
  const readRange = async (start, end) => {
    try {
      return await readServerRange(record, start, end, primaryDelivery);
    } catch (error) {
      if (!fallbackDelivery || error && error.status === 401) throw error;
      console.warn("[FRAME Reader] Native 302 Range failed; retrying through Cloudflare Pages.", error);
      return readServerRange(record, start, end, fallbackDelivery);
    }
  };

  return makeRangeFile(
    record,
    readRange,
    isAndroidNativeShell ? "native-302-range" : "cloudflare-range"
  );
}
