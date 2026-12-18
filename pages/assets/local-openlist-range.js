const REFRESHABLE_HTTP_STATUSES = new Set([200, 401, 403, 404, 410]);

function shouldRefreshResponse(response) {
  return REFRESHABLE_HTTP_STATUSES.has(Number(response?.status)) ||
    (Number(response?.status) >= 500 && Number(response?.status) <= 599);
}

function isTransientFetchFailure(error) {
  return error?.name === "TypeError" || error?.name === "NetworkError";
}

async function cancelResponseBody(response) {
  try { await response?.body?.cancel(); } catch (_) {}
}

/**
 * Retry one failed Local OpenList Range request after resolving a fresh raw_url.
 * The retry is deliberately bounded to one additional /api/fs/get and one Range
 * fetch. HTTP 200 is never treated as a valid range and is left to the strict
 * readVerifiedRange validator.
 */
export async function fetchRangeWithFreshUrl({ getInfo, refreshInfo, fetchRange, signal = null }) {
  if (typeof getInfo !== "function" ||
      typeof refreshInfo !== "function" ||
      typeof fetchRange !== "function") {
    throw new TypeError("Local OpenList Range recovery requires getInfo, refreshInfo and fetchRange callbacks.");
  }

  let response;
  let firstFailure = null;
  if (signal && signal.aborted) {
    const error = new Error("本地 OpenList Range 請求已取消。");
    error.name = "AbortError";
    throw error;
  }
  try {
    response = await fetchRange(await getInfo());
  } catch (error) {
    if (signal && signal.aborted) throw error;
    if (!isTransientFetchFailure(error)) throw error;
    firstFailure = error;
  }

  if (response && !shouldRefreshResponse(response)) return response;
  if (response) {
    firstFailure = new Error("HTTP " + response.status);
    await cancelResponseBody(response);
  }

  if (signal && signal.aborted) {
    const error = new Error("本地 OpenList Range 請求已取消。");
    error.name = "AbortError";
    throw error;
  }
  let freshInfo;
  try {
    freshInfo = await refreshInfo();
  } catch (error) {
    const refreshMessage = error?.message || String(error);
    const firstMessage = firstFailure?.message || String(firstFailure || "Range request failed");
    throw new Error(
      "本地 OpenList Range 讀取失敗（" + firstMessage +
      "）；重新取得檔案下載位址也失敗：" + refreshMessage
    );
  }

  let retried;
  try {
    retried = await fetchRange(freshInfo);
  } catch (error) {
    throw new Error(
      "本地 OpenList Range 讀取失敗；已重新取得下載位址並重試一次，仍然失敗：" +
      (error?.message || String(error))
    );
  }

  if (shouldRefreshResponse(retried)) {
    const status = Number(retried.status);
    await cancelResponseBody(retried);
    if (status === 200) {
      throw new Error(
        "本地 OpenList 在刷新下載位址後仍忽略 HTTP Range（HTTP 200）。" +
        "為避免下載完整漫畫，FRAME 已停止這次讀取。"
      );
    }
    throw new Error(
      "本地 OpenList Range 讀取仍失敗（HTTP " + status +
      "）；已重新取得下載位址並重試一次。請檢查 OpenList 連線、檔案存取權限與 Tailscale 網路。"
    );
  }

  return retried;
}
