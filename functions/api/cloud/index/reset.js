import { json, requireAuth, getDatabase, isSameOrigin, normalizePath, isWithinRoot } from "../../../_lib/common.js";

const PROVIDERS = new Set(["vps", "worker", "mobile", "local"]);
const LIBRARIES = new Set(["books", "comics"]);
const CATALOG_PROVIDER = "vps";
const HASH_RE = /^[a-f0-9]{64}$/i;
const HASH_QUERY_BATCH = 80;
const R2_DELETE_BATCH = 500;

async function folderStateKey(library, rootPath, targetPath) {
  const input = targetPath === rootPath
    ? CATALOG_PROVIDER + "\n" + library + "\n" + rootPath
    : CATALOG_PROVIDER + "\n" + library + "\n" + rootPath + "\n" + targetPath;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  return "reader_scan_" + hex;
}

function scopePredicate(targetPath, rootPath) {
  if (targetPath === rootPath) {
    return "provider IN ('vps','worker','mobile','local') AND library=? AND root_path=?";
  }
  const prefix = targetPath + "/";
  return "provider IN ('vps','worker','mobile','local') AND library=? AND root_path=? AND (path=? OR substr(path,1,?)=?)";
}

function scopeBindings(library, rootPath, targetPath) {
  if (targetPath === rootPath) return [library, rootPath];
  const prefix = targetPath + "/";
  return [library, rootPath, targetPath, prefix.length, prefix];
}

export async function onRequestPost({ request, env }) {
  if (!isSameOrigin(request)) return json({ error: "不允許跨來源清空資料夾索引。" }, 403);
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const db = getDatabase(env);
  const bucket = env.FRAME_READER_COVERS;
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    return json({ error: "FRAME_READER_DB 尚未綁定。" }, 503);
  }
  if (!bucket || typeof bucket.delete !== "function") {
    return json({ error: "R2 binding FRAME_READER_COVERS 尚未設定 delete 權限；D1 尚未清除。" }, 503);
  }

  let body;
  try { body = await request.json(); }
  catch { return json({ error: "資料夾重掃參數格式無效。" }, 400); }

  const provider = String(body?.provider || "");
  const library = String(body?.library || "");
  const rootPath = normalizePath(body?.rootPath || "");
  const targetPath = normalizePath(body?.targetPath || "");
  if (!PROVIDERS.has(provider) || !LIBRARIES.has(library) || !rootPath || !targetPath ||
      !isWithinRoot(targetPath, rootPath)) {
    return json({ error: "掃描目標無效，必須位於目前書庫根目錄內。" }, 400);
  }

  const scopeSql = scopePredicate(targetPath, rootPath);
  const scopeParams = scopeBindings(library, rootPath, targetPath);
  try {
    // Collect the old hashes before deleting the catalogue rows. Covers are
    // content-addressed and may be shared by books in other folders/libraries.
    const oldCoverRows = await db.prepare(
      "SELECT DISTINCT cover_hash FROM cloud_catalog WHERE " + scopeSql + " AND cover_hash IS NOT NULL"
    ).bind(...scopeParams).all();
    const oldHashes = [...new Set((oldCoverRows?.results || [])
      .map(row => String(row.cover_hash || "").toLowerCase())
      .filter(hash => HASH_RE.test(hash)))];

    const sharedHashes = new Set();
    for (let offset = 0; offset < oldHashes.length; offset += HASH_QUERY_BATCH) {
      const chunk = oldHashes.slice(offset, offset + HASH_QUERY_BATCH);
      const placeholders = chunk.map(() => "?").join(",");
      const outsideRows = await db.prepare(
        "SELECT DISTINCT cover_hash FROM cloud_catalog WHERE cover_hash IN (" + placeholders + ") AND NOT (" + scopeSql + ")"
      ).bind(...chunk, ...scopeParams).all();
      for (const row of outsideRows?.results || []) {
        const hash = String(row.cover_hash || "").toLowerCase();
        if (HASH_RE.test(hash)) sharedHashes.add(hash);
      }
    }

    const orphanCandidates = oldHashes.filter(hash => !sharedHashes.has(hash));
    // R2 deletes are idempotent. If a batch fails, leave D1 untouched so this
    // same reset can safely be retried with the original hash list still present.
    for (let offset = 0; offset < orphanCandidates.length; offset += R2_DELETE_BATCH) {
      const keys = orphanCandidates.slice(offset, offset + R2_DELETE_BATCH).map(hash => "covers/" + hash);
      await bucket.delete(keys);
    }

    const catalogDelete = db.prepare(
      "DELETE FROM cloud_catalog WHERE " + scopeSql
    ).bind(...scopeParams);

    let stateDelete;
    if (targetPath === rootPath) {
      stateDelete = db.prepare(
        "DELETE FROM cloud_scan_state WHERE library=? AND root_path=?"
      ).bind(library, rootPath);
    } else {
      const key = await folderStateKey(library, rootPath, targetPath);
      const prefix = targetPath + "/";
      stateDelete = db.prepare(
        "DELETE FROM cloud_scan_state WHERE library=? AND root_path=? AND (" +
        "scan_key=? OR json_extract(state_json,'$.targetPath')=? OR " +
        "substr(json_extract(state_json,'$.targetPath'),1,?)=?)"
      ).bind(library, rootPath, key, targetPath, prefix.length, prefix);
    }

    const results = await db.batch([catalogDelete, stateDelete]);
    return json({
      ok: true,
      library,
      rootPath,
      targetPath,
      deletedIndexRows: Number(results?.[0]?.meta?.changes || 0),
      deletedScanStateRows: Number(results?.[1]?.meta?.changes || 0),
      deletedCoverObjects: orphanCandidates.length,
      preservedSharedCoverObjects: sharedHashes.size,
      preserved: ["original_files", "reading_progress", "reading_events", "annotations", "bookmarks", "reading_appearance", "reading_preferences", "reading_history", "shared_R2_cover_objects"]
    });
  } catch (error) {
    return json({
      error: "完整清理失敗：" + String(error?.message || error).slice(0, 300) +
        "。若 R2 已部分清理，原 D1 索引仍保留；可安全重試，原始書檔與個人閱讀資料未被刪除。"
    }, 503);
  }
}
