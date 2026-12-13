import { json, requireAuth, getDatabase, isSameOrigin, normalizePath, isWithinRoot } from "../../../_lib/common.js";

const PROVIDERS = new Set(["vps", "worker", "mobile", "local"]);
const LIBRARIES = new Set(["books", "comics"]);
const HASH_RE = /^[a-f0-9]{64}$/i;
const R2_DELETE_BATCH = 500;

export async function onRequestPost({ request, env }) {
  if (!isSameOrigin(request)) return json({ error: "不允許跨來源完成索引。" }, 403);
  const denied = await requireAuth(request, env);
  if (denied) return denied;
  const db = getDatabase(env);
  if (!db || typeof db.prepare !== "function") return json({ error: "FRAME_READER_DB 尚未綁定。" }, 503);

  let body;
  try { body = await request.json(); } catch { return json({ error: "索引完成資料格式無效。" }, 400); }
  const provider = String(body?.provider || "");
  const library = String(body?.library || "");
  const rootPath = normalizePath(body?.rootPath || "");
  const targetPath = normalizePath(body?.targetPath || rootPath || "");
  const scanId = String(body?.scanId || "");
  if (!PROVIDERS.has(provider) || !LIBRARIES.has(library) || !rootPath || !targetPath ||
      !isWithinRoot(targetPath, rootPath) || !/^[a-zA-Z0-9_-]{12,100}$/.test(scanId)) {
    return json({ error: "索引來源、分類、根目錄、目標資料夾或掃描識別碼無效。" }, 400);
  }

  const staleWhere = targetPath === rootPath
    ? "provider IN ('vps','worker','mobile','local') AND library=? AND root_path=? AND scan_id<>?"
    : "provider IN ('vps','worker','mobile','local') AND library=? AND root_path=? " +
      "AND (path=? OR substr(path,1,?)=?) AND scan_id<>?";
  const prefix = targetPath + "/";
  const staleBindings = targetPath === rootPath
    ? [library, rootPath, scanId]
    : [library, rootPath, targetPath, prefix.length, prefix, scanId];

  try {
    // Remove orphaned R2 thumbnails as part of a complete scan. A hash is
    // preserved whenever any current D1 catalogue row still references it.
    const oldCoverRows = await db.prepare(
      "SELECT DISTINCT cover_hash FROM cloud_catalog WHERE " + staleWhere + " AND cover_hash IS NOT NULL"
    ).bind(...staleBindings).all();
    const oldHashes = [...new Set((oldCoverRows?.results || [])
      .map(row => String(row.cover_hash || "").toLowerCase())
      .filter(hash => HASH_RE.test(hash)))];

    const orphanHashes = [];
    for (const hash of oldHashes) {
      const referenced = await db.prepare(
        "SELECT 1 AS found FROM cloud_catalog WHERE cover_hash=? AND NOT (" + staleWhere + ") LIMIT 1"
      ).bind(hash, ...staleBindings).first();
      if (!referenced) orphanHashes.push(hash);
    }

    const bucket = env.FRAME_READER_COVERS;
    if (orphanHashes.length && (!bucket || typeof bucket.delete !== "function")) {
      return json({ error: "R2 binding FRAME_READER_COVERS 尚未設定 delete 權限；D1 過期索引尚未清理。" }, 503);
    }
    for (let offset = 0; offset < orphanHashes.length; offset += R2_DELETE_BATCH) {
      const keys = orphanHashes.slice(offset, offset + R2_DELETE_BATCH).map(hash => "covers/" + hash);
      await bucket.delete(keys);
    }

    const statement = db.prepare("DELETE FROM cloud_catalog WHERE " + staleWhere).bind(...staleBindings);
    const result = await statement.run();
    return json({
      ok: true,
      removed: Number(result?.meta?.changes || 0),
      deletedCoverObjects: orphanHashes.length,
      deletedCoverHashes: orphanHashes,
      provider,
      library,
      rootPath,
      targetPath,
      scanId
    });
  } catch {
    return json({ error: "清理已不存在的 D1 索引或 R2 孤兒封面失敗。掃描進度仍保留，可重新完成清理。" }, 503);
  }
}
