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

export function createDeliveryModeTracker(onChange = () => {}) {
  const successfulModes = new Set();
  let currentMode = "delivery-checking";
  return {
    get currentMode() {
      return currentMode;
    },
    markSuccessful(mode) {
      if (mode !== "native-302-range" && mode !== "cloudflare-range") {
        return currentMode;
      }
      successfulModes.add(mode);
      const nextMode = successfulModes.size > 1 ? "mixed-range" : mode;
      if (nextMode !== currentMode) {
        currentMode = nextMode;
        try { onChange(currentMode); } catch (error) {
          console.warn("[FRAME Reader] Could not update delivery status:", error);
        }
      }
      return currentMode;
    }
  };
}

function makeRangeFile(record, readRange, deliveryMode, onDeliveryModeChange) {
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

  let currentDeliveryMode = String(deliveryMode || "range");
  return {
    name: fileName,
    type: getMimeType(format),
    size,
    lastModified: Number(record.lastModified) || Date.now(),
    get frameDeliveryMode() {
      return currentDeliveryMode;
    },
    setFrameDeliveryMode(mode) {
      const nextMode = String(mode || "");
      if (!nextMode || nextMode === currentDeliveryMode) return;
      currentDeliveryMode = nextMode;
      if (typeof onDeliveryModeChange === "function") {
        onDeliveryModeChange(currentDeliveryMode);
      }
    },
    async arrayBuffer(options = {}) {
      return readRange(0, size, options);
    },
    slice(start = 0, end = size) {
      const from = normalizeIndex(start, 0);
      const to = Math.max(from, normalizeIndex(end, size));
      return {
        size: to - from,
        type: getMimeType(format),
        async arrayBuffer(options = {}) {
          if (to <= from) return new ArrayBuffer(0);
          return readRange(from, to, options);
        }
      };
    }
  };
}

export async function readVerifiedRange(fetchRange, start, end, totalSize, options = {}) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      !Number.isSafeInteger(totalSize) || start < 0 || end < start || end > totalSize) {
    throw new Error("Reader 收到無效的 Range 範圍，已停止讀取。");
  }
  if (start === end) return new ArrayBuffer(0);

  const output = new Uint8Array(end - start);
  let position = start;
  let attempts = 0;
  const maxSubRanges = 64;

  while (position < end) {
    attempts += 1;
    if (attempts > maxSubRanges) {
      throw new Error("來源將 Range 切分成過多小區段（超過 " + maxSubRanges +
        " 次）；已停止讀取，避免無限制請求。");
    }

    if (options.signal && options.signal.aborted) {
      const error = new Error("Reader Range 讀取已取消。");
      error.name = "AbortError";
      throw error;
    }
    const response = await fetchRange(position, end - 1, { signal: options.signal });
    if (response.status !== 206) {
      const error = new Error(
        response.status === 200
          ? "來源伺服器忽略了 HTTP Range。為避免整本書被下載，FRAME 已停止這次讀取。"
          : "讀取雲端書檔 Range 失敗（HTTP " + response.status + "）。"
      );
      error.status = response.status;
      try { await response.body?.cancel(); } catch (_) {}
      throw error;
    }

    const contentRange = response.headers.get("Content-Range") || "";
    if (!contentRange && options.allowMissingContentRangeFromCors === true &&
        response.type === "cors") {
      // Local OpenList is fetched cross-origin. Browsers hide Content-Range
      // unless the server exposes it with Access-Control-Expose-Headers.
      // Accept only a 206 body exactly matching the requested length.
      const buffer = new Uint8Array(await response.arrayBuffer());
      const expectedLength = end - position;
      if (buffer.byteLength !== expectedLength) {
        throw new Error(
          "本地 OpenList 的跨來源 206 沒有提供可讀取的 Content-Range，且回傳長度不等於請求長度。" +
          "要求 " + expectedLength + " bytes，實際 " + buffer.byteLength +
          " bytes。請確認 OpenList／反向代理的 CORS 回應標頭。"
        );
      }
      output.set(buffer, position - start);
      position = end;
      console.warn("[FRAME Reader] Local OpenList CORS hid Content-Range; accepted exact-length HTTP 206 for the requested bytes only.");
      continue;
    }

    const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
    if (!match) {
      try { await response.body?.cancel(); } catch (_) {}
      throw new Error(
        "來源回傳 HTTP 206，但 Content-Range 格式無效。" +
        "請求 bytes=" + position + "-" + (end - 1) +
        "；收到「" + (contentRange || "未提供") + "」。"
      );
    }

    const actualStart = Number(match[1]);
    const actualEnd = Number(match[2]);
    const actualTotal = match[3] === "*" ? null : Number(match[3]);

    if (!Number.isSafeInteger(actualStart) || !Number.isSafeInteger(actualEnd) ||
        actualStart < 0 || actualEnd < actualStart ||
        actualEnd < position || actualStart > position || actualEnd >= totalSize) {
      try { await response.body?.cancel(); } catch (_) {}
      throw new Error(
        "來源回傳的 Content-Range 未覆蓋要求的位元組。" +
        "要求 bytes=" + position + "-" + (end - 1) +
        "；收到 bytes " + actualStart + "-" + actualEnd + "/" +
        (actualTotal === null ? "*" : actualTotal) + "。"
      );
    }

    if (actualTotal !== null && actualTotal !== totalSize) {
      try { await response.body?.cancel(); } catch (_) {}
      throw new Error(
        "書庫索引記錄的檔案大小與雲端來源不一致（索引 " +
        totalSize + " bytes，來源 " + actualTotal +
        " bytes）。請對這個資料夾執行增量掃描後再開啟。"
      );
    }

    const buffer = new Uint8Array(await response.arrayBuffer());
    const actualLength = actualEnd - actualStart + 1;
    if (buffer.byteLength !== actualLength) {
      throw new Error(
        "雲端 Range 回應長度不符：Content-Range 宣告 " + actualLength +
        " bytes，實際收到 " + buffer.byteLength + " bytes。"
      );
    }

    const copyStart = position - actualStart;
    const copyLength = Math.min(end - position, actualEnd - position + 1);
    output.set(buffer.subarray(copyStart, copyStart + copyLength), position - start);
    position += copyLength;
  }

  return output.buffer;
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

async function readServerRange(record, start, end, delivery, signal) {
  const url = buildServerFileUrl(record, delivery);
  return readVerifiedRange(async (from, to, options = {}) => fetch(url, {
    method: "GET",
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store",
    signal: options.signal || signal,
    headers: { Range: "bytes=" + from + "-" + to }
  }), start, end, Number(record.size), { signal });
}

function makeWebDavRangeFile(record, profileId, size) {
  const CHUNK_SIZE = 1024 * 1024;
  const format = getRecordFormat(record);
  return makeRangeFile(
    { ...record, size },
    async (start, end, options = {}) => {
      const length = end - start;
      const output = new Uint8Array(length);
      let offset = 0;
      while (offset < length) {
        if (options.signal && options.signal.aborted) {
          const error = new Error("WebDAV Range 讀取已取消。");
          error.name = "AbortError";
          throw error;
        }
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
        } else if (Array.isArray(raw) && raw.every(value =>
          Number.isInteger(value) && value >= 0 && value <= 255
        )) {
          chunk = Uint8Array.from(raw);
        } else {
          throw new Error("WebDAV Range 通道沒有回傳有效的二進位資料。");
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

export async function fetchCloudBookFile(record, options = {}) {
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
    const local = await import("/assets/local-openlist.js?v=20261218-pdf-range-recovery-r1");
    const info = await local.getLocalFileDetails(String(source.path || ""));
    const size = Number(info && info.size) || Number(record.size) || 0;
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new Error("本地 OpenList 沒有提供有效檔案大小，請重新掃描此檔案。");
    }
    return makeRangeFile(
      { ...record, size },
      async (start, end, options = {}) => readVerifiedRange(
        (from, to) => local.fetchLocalFileRange(String(source.path || ""), from, to, options),
        start,
        end,
        size,
        { allowMissingContentRangeFromCors: true, signal: options.signal }
      ),
      "local-openlist-range"
    );
  }

  if (![ "vps", "worker", "mobile" ].includes(String(source.provider || ""))) {
    throw new Error("FRAME Reader 不支援這個 Alist／OpenList 來源。");
  }

  const isAndroidNativeShell = String(navigator.userAgent || "").indexOf("FRAMEReaderAndroid/1") >= 0;
  const primaryDelivery = isAndroidNativeShell ? "redirect" : "stream";
  const fallbackDelivery = primaryDelivery === "redirect" ? "stream" : "";
  let rangeFile = null;
  const deliveryTracker = createDeliveryModeTracker(mode => {
    if (rangeFile && typeof rangeFile.setFrameDeliveryMode === "function") {
      rangeFile.setFrameDeliveryMode(mode);
    }
  });
  const readRange = async (start, end, options = {}) => {
    const signal = options.signal || null;
    try {
      const result = await readServerRange(record, start, end, primaryDelivery, signal);
      deliveryTracker.markSuccessful(isAndroidNativeShell ? "native-302-range" : "cloudflare-range");
      return result;
    } catch (error) {
      if (signal && signal.aborted) throw error;
      if (!fallbackDelivery || error && error.status === 401) throw error;
      console.warn("[FRAME Reader] Native 302 Range failed; retrying through Cloudflare Pages.", error);
      const result = await readServerRange(record, start, end, fallbackDelivery, signal);
      deliveryTracker.markSuccessful("cloudflare-range");
      return result;
    }
  };

  rangeFile = makeRangeFile(
    record,
    readRange,
    "delivery-checking",
    options.onDeliveryModeChange
  );
  return rangeFile;
}
