import {
  json, getDatabase, requireAuth, isSameOrigin, getAccessIdentity,
  normalizePath, isWithinRoot
} from "../../_lib/common.js";
import { readerBookIdForFilename } from "../../_lib/reader-data.js";

const PROVIDERS = new Set(["vps", "worker", "mobile", "local"]);
const LIBRARIES = new Set(["books", "comics"]);
const CATALOG_PROVIDERS_SQL = "'vps','worker','mobile','local'";
const HASH_RE = /^[a-f0-9]{64}$/i;
const HASH_QUERY_BATCH = 80;
const R2_DELETE_BATCH = 500;

function validBookFormat(library, format) {
  const value = String(format || "").toUpperCase();
  return library === "books" ? value === "EPUB" : value === "EPUB" || value === "CBZ";
}

async function findRows(db, sql, values) {
  const rows = await db.prepare(sql).bind(...values).all();
  return rows.results || [];
}

export async function onRequestPost({ request, env }) {
  if (!isSameOrigin(request)) {
    return json({ error: "不允許跨來源刪除書籍資料。" }, 403);
  }
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const db = getDatabase(env);
  const bucket = env.FRAME_READER_COVERS;
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    return json({ error: "FRAME_READER_DB 尚未綁定。" }, 503);
  }
  if (!bucket || typeof bucket.delete !== "function") {
    return json({ error: "R2 binding FRAME_READER_COVERS 尚未設定 delete 權限；資料尚未清除。" }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch (_) {
    return json({ error: "刪除書籍參數格式無效。" }, 400);
  }

  const raw = body && body.book && typeof body.book === "object" ? body.book : {};
  const provider = String(raw.provider || "");
  const library = String(raw.library || "");
  const rawRoot = String(raw.rootPath || raw.root_path || "").trim();
  const rawPath = String(raw.path || raw.bookPath || "").trim();
  const rootPath = rawRoot ? normalizePath(rawRoot) : null;
  const path = rawPath ? normalizePath(rawPath) : null;
  const suppliedId = String(raw.id || raw.bookId || raw.book_id || "");

  if (!PROVIDERS.has(provider) || !LIBRARIES.has(library) || !rootPath || !path ||
      path === rootPath || !isWithinRoot(path, rootPath) ||
      !/^cloud:[a-f0-9]{64}$/.test(suppliedId)) {
    return json({ error: "書籍來源或路徑無效，無法刪除。" }, 400);
  }

  let identity;
  try {
    identity = await getAccessIdentity(request, env);
  } catch (error) {
    return json({ error: error?.message || "無法確認書架資料所有者。", }, error?.status || 401);
  }

  try {
    // The bookshelf endpoint completes legacy identity migration before rendering its actions.

    const indexed = await db.prepare(
      "SELECT name,format FROM cloud_catalog WHERE provider IN (" + CATALOG_PROVIDERS_SQL + ") " +
      "AND library=? AND root_path=? AND path=? AND is_dir=0 " +
      "ORDER BY indexed_at DESC,CASE WHEN provider='vps' THEN 1 ELSE 0 END DESC LIMIT 1"
    ).bind(library, rootPath, path).first();

    if (!indexed || !validBookFormat(library, indexed.format)) {
      return json({ error: "找不到這本書的 FRAME 書目索引；請重新整理書架。" }, 404);
    }

    const fileName = String(indexed.name || "");
    const expectedId = await readerBookIdForFilename(fileName);
    if (suppliedId !== expectedId) {
      return json({ error: "書籍識別碼與目前索引不相符，為避免誤刪已取消。" }, 409);
    }

    // Book IDs are filename-derived. If another indexed file has the same
    // filename, its reading data shares this ID and must not be purged.
    const duplicateRows = await findRows(
      db,
      "SELECT DISTINCT name,path,library,root_path FROM cloud_catalog " +
      "WHERE provider IN (" + CATALOG_PROVIDERS_SQL + ") AND is_dir=0 " +
      "AND format IN ('EPUB','CBZ') AND name=? " +
      "AND NOT (library=? AND root_path=? AND path=?)",
      [fileName, library, rootPath, path]
    );
    const sharedBookIdentity = duplicateRows.length > 0;

    const oldCoverRows = await findRows(
      db,
      "SELECT DISTINCT cover_hash FROM cloud_catalog WHERE provider IN (" + CATALOG_PROVIDERS_SQL + ") " +
      "AND library=? AND root_path=? AND path=? AND is_dir=0 AND cover_hash IS NOT NULL",
      [library, rootPath, path]
    );
    const oldHashes = [...new Set(oldCoverRows
      .map(row => String(row.cover_hash || "").toLowerCase())
      .filter(hash => HASH_RE.test(hash)))];

    const sharedHashes = new Set();
    for (let offset = 0; offset < oldHashes.length; offset += HASH_QUERY_BATCH) {
      const chunk = oldHashes.slice(offset, offset + HASH_QUERY_BATCH);
      const marks = chunk.map(() => "?").join(",");
      const references = await findRows(
        db,
        "SELECT DISTINCT cover_hash FROM cloud_catalog WHERE cover_hash IN (" + marks + ") " +
        "AND NOT (provider IN (" + CATALOG_PROVIDERS_SQL + ") AND library=? AND root_path=? AND path=? AND is_dir=0)",
        [...chunk, library, rootPath, path]
      );
      for (const row of references) {
        const hash = String(row.cover_hash || "").toLowerCase();
        if (HASH_RE.test(hash)) sharedHashes.add(hash);
      }
    }

    const orphanHashes = oldHashes.filter(hash => !sharedHashes.has(hash));
    for (let offset = 0; offset < orphanHashes.length; offset += R2_DELETE_BATCH) {
      const keys = orphanHashes.slice(offset, offset + R2_DELETE_BATCH).map(hash => "covers/" + hash);
      await bucket.delete(keys);
    }

    const statements = [];
    let purgedAnnotations = 0;
    let purgedEvents = 0;

    if (!sharedBookIdentity) {
      const [annotationRows, eventRows, comicTable, previousDelete] = await Promise.all([
        db.prepare(
          "SELECT annotation_id AS id FROM reader_annotations WHERE user_id=? AND book_id=?"
        ).bind(identity.userId, expectedId).all(),
        db.prepare(
          "SELECT event_id AS id FROM reader_reading_events WHERE user_id=? AND book_id=?"
        ).bind(identity.userId, expectedId).all(),
        db.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='reader_comic_metadata'"
        ).first(),
        db.prepare(
          "SELECT MAX(created_at) AS deletedAt FROM reader_sync_changes " +
          "WHERE user_id=? AND entity_type='state' AND entity_id=? AND operation='delete'"
        ).bind(identity.userId, expectedId).first()
      ]);

      const annotations = annotationRows.results || [];
      const events = eventRows.results || [];
      purgedAnnotations = annotations.length;
      purgedEvents = events.length;
      const now = Math.max(Date.now(), (Number(previousDelete?.deletedAt) || 0) + 1);
      const bookPayload = {
        id: expectedId,
        provider: "vps",
        library,
        rootPath,
        path
      };

      // A state tombstone removes stale per-book state and annotations/events
      // from other devices. Entity-level tombstones keep incremental sync exact.
      statements.push(db.prepare(
        "INSERT INTO reader_sync_changes (user_id,entity_type,entity_id,operation,payload_json,created_at) " +
        "VALUES (?,'state',?,'delete',?,?)"
      ).bind(identity.userId, expectedId, JSON.stringify({ book: bookPayload }), now));

      for (const row of annotations) {
        statements.push(db.prepare(
          "INSERT INTO reader_sync_changes (user_id,entity_type,entity_id,operation,payload_json,created_at) " +
          "VALUES (?,'annotation',?,'delete',?,?)"
        ).bind(
          identity.userId,
          expectedId + ":" + String(row.id),
          JSON.stringify({ book: { id: expectedId }, id: String(row.id) }),
          now
        ));
      }

      for (const row of events) {
        statements.push(db.prepare(
          "INSERT INTO reader_sync_changes (user_id,entity_type,entity_id,operation,payload_json,created_at) " +
          "VALUES (?,'event',?,'delete',?,?)"
        ).bind(
          identity.userId,
          String(row.id),
          JSON.stringify({ id: String(row.id), bookId: expectedId }),
          now
        ));
      }

      statements.push(
        db.prepare("DELETE FROM reader_book_state WHERE user_id=? AND book_id=?")
          .bind(identity.userId, expectedId),
        db.prepare("DELETE FROM reader_annotations WHERE user_id=? AND book_id=?")
          .bind(identity.userId, expectedId),
        db.prepare("DELETE FROM reader_reading_events WHERE user_id=? AND book_id=?")
          .bind(identity.userId, expectedId)
      );

      if (comicTable) {
        statements.push(
          db.prepare("DELETE FROM reader_comic_metadata WHERE user_id=? AND book_id=?")
            .bind(identity.userId, expectedId)
        );
      }
    }

    const catalogDeleteIndex = statements.length;
    statements.push(db.prepare(
      "DELETE FROM cloud_catalog WHERE provider IN (" + CATALOG_PROVIDERS_SQL + ") " +
      "AND library=? AND root_path=? AND path=? AND is_dir=0 AND name=? AND format=?"
    ).bind(library, rootPath, path, fileName, String(indexed.format || "").toUpperCase()));

    const results = await db.batch(statements);
    return json({
      ok: true,
      fileName,
      bookId: expectedId,
      deletedIndexRows: Number(results?.[catalogDeleteIndex]?.meta?.changes || 0),
      deletedCoverObjects: orphanHashes.length,
      deletedCoverHashes: orphanHashes,
      preservedSharedCoverObjects: sharedHashes.size,
      personalDataDeleted: !sharedBookIdentity,
      preservedPersonalDataReason: sharedBookIdentity ? "same_filename_elsewhere" : null,
      duplicateFilenameReferences: duplicateRows.length,
      purgedAnnotations,
      purgedReadingEvents: purgedEvents,
      preserved: sharedBookIdentity
        ? ["original_files", "shared_book_identity_reading_data", "shared_R2_cover_objects"]
        : ["original_files", "reader_preferences", "shared_R2_cover_objects"]
    });
  } catch (error) {
    return json({
      error: "刪除 FRAME 書籍資料失敗：" + String(error?.message || error).slice(0, 300) +
        "。如果封面清理已完成但資料庫操作中斷，原始書檔仍不會受到影響；請重新整理後再試。"
    }, 503);
  }
}
