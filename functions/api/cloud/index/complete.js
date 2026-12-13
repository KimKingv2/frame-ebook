import { json, requireAuth, getDatabase, isSameOrigin, normalizePath, isWithinRoot } from "../../../_lib/common.js";

const PROVIDERS = new Set(["vps", "worker", "mobile", "local"]);
const LIBRARIES = new Set(["books", "comics"]);
const CATALOG_PROVIDER = "vps";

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

  const bucket = env.FRAME_READER_COVERS;
  if (!bucket || typeof bucket.delete !== "function") {
    return json({ error: "R2 binding FRAME_READER_COVERS 尚未設定 delete 權限；D1 尚未清除。" }, 503);
  }

  try {
    const deleteWhere = targetPath === rootPath
      ? "provider IN ('vps','worker','mobile','local') AND library=? AND root_path=? AND scan_id<>?"
      : (() => {
          const prefix = targetPath + "/";
          return "provider IN ('vps','worker','mobile','local') AND library=? AND root_path=? " +
            "AND (path=? OR substr(path,1,?)=?) AND scan_id<>?";
        })();
    const deleteBindings = targetPath === rootPath
      ? [library, rootPath, scanId]
      : [library, rootPath, targetPath, (targetPath + "/").length, targetPath + "/", scanId];

    // Resolve old content-addressed R2 covers before removing stale D1 rows.
    // A hash is deleted only when no catalogue row outside this stale scope
    // still references it. R2 deletion is idempotent, so the operation can
    // safely be retried if the following D1 delete fails.
    const oldCoverRows = await db.prepare(
      "SELECT DISTINCT cover_hash FROM cloud_catalog WHERE " + deleteWhere + " AND cover_hash IS NOT NULL"
    ).bind(...deleteBindings).all();
    const oldHashes = [...new Set((oldCoverRows?.results || [])
      .map(row => String(row.cover_hash || "").toLowerCase())
      .filter(hash => /^[a-f0-9]{64}$/.test(hash)))];
    const sharedHashes = new Set();
    for (let offset = 0; offset < oldHashes.length; offset += 80) {
      const chunk = oldHashes.slice(offset, offset + 80);
      const marks = chunk.map(() => "?").join(",");
      const references = await db.prepare(
        "SELECT DISTINCT cover_hash FROM cloud_catalog WHERE cover_hash IN (" + marks + ") AND NOT (" + deleteWhere + ")"
      ).bind(...chunk, ...deleteBindings).all();
      for (const row of references?.results || []) {
        const hash = String(row.cover_hash || "").toLowerCase();
        if (/^[a-f0-9]{64}$/.test(hash)) sharedHashes.add(hash);
      }
    }
    const orphanHashes = oldHashes.filter(hash => !sharedHashes.has(hash));
    for (let offset = 0; offset < orphanHashes.length; offset += 500) {
      await bucket.delete(orphanHashes.slice(offset, offset + 500).map(hash => "covers/" + hash));
    }

    const result = await db.prepare(
      "DELETE FROM cloud_catalog WHERE " + deleteWhere
    ).bind(...deleteBindings).run();
    return json({
      ok: true,
      removed: Number(result?.meta?.changes || 0),
      deletedCoverObjects: orphanHashes.length,
      preservedSharedCoverObjects: sharedHashes.size,
      provider,
      library,
      rootPath,
      targetPath,
      scanId
    });
  } catch (error) {
    return json({
      error: "清理已不存在的索引項目或 R2 孤兒封面失敗：" +
        String(error?.message || error).slice(0, 240) +
        "。掃描進度仍保留，可重新完成清理。"
    }, 503);
  }
}
