import { json, requireAuth, getDatabase, isSameOrigin, normalizePath, isWithinRoot, getAccessIdentity } from "../../../_lib/common.js";
import { readerBookIdForFilename } from "../../../_lib/reader-data.js";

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

async function purgeFolderReadingData(db, userId, scopeSql, scopeParams, catalogFiles) {
  const names = Array.from(new Set((catalogFiles || [])
    .map(row => String(row.name || ""))
    .filter(Boolean)));
  const outside = new Set();
  for (let offset = 0; offset < names.length; offset += HASH_QUERY_BATCH) {
    const chunk = names.slice(offset, offset + HASH_QUERY_BATCH);
    const marks = chunk.map(() => "?").join(",");
    const rows = await db.prepare(
      "SELECT DISTINCT name FROM cloud_catalog WHERE provider IN ('vps','worker','mobile','local') " +
      "AND is_dir=0 AND format IN ('EPUB','CBZ') AND name IN (" + marks + ") AND NOT (" + scopeSql + ")"
    ).bind(...chunk, ...scopeParams).all();
    for (const row of rows.results || []) outside.add(String(row.name || ""));
  }

  const books = [];
  for (const name of names) {
    if (outside.has(name)) continue;
    const row = (catalogFiles || []).find(item => String(item.name || "") === name);
    books.push({ id: await readerBookIdForFilename(name), name, path: String(row?.path || "") });
  }
  const ids = books.map(book => book.id);
  if (!ids.length) return { books: 0, annotations: 0, events: 0 };

  const annotations = [];
  const events = [];
  for (let offset = 0; offset < ids.length; offset += HASH_QUERY_BATCH) {
    const chunk = ids.slice(offset, offset + HASH_QUERY_BATCH);
    const marks = chunk.map(() => "?").join(",");
    const [a,e] = await Promise.all([
      db.prepare("SELECT book_id AS bookId,annotation_id AS id FROM reader_annotations WHERE user_id=? AND book_id IN (" + marks + ")").bind(userId,...chunk).all(),
      db.prepare("SELECT event_id AS id,book_id AS bookId FROM reader_reading_events WHERE user_id=? AND book_id IN (" + marks + ")").bind(userId,...chunk).all()
    ]);
    annotations.push(...(a.results || []));
    events.push(...(e.results || []));
  }

  const now = Date.now();
  const tombstones = books.map(book => db.prepare(
    "INSERT INTO reader_sync_changes (user_id,entity_type,entity_id,operation,payload_json,created_at) VALUES (?,'state',?,'delete',?,?)"
  ).bind(userId,book.id,JSON.stringify({book:{id:book.id,provider:CATALOG_PROVIDER,path:book.path}}),now));
  for (const row of annotations) {
    tombstones.push(db.prepare(
      "INSERT INTO reader_sync_changes (user_id,entity_type,entity_id,operation,payload_json,created_at) VALUES (?,'annotation',?,'delete',?,?)"
    ).bind(userId,String(row.bookId)+":"+String(row.id),JSON.stringify({book:{id:String(row.bookId)},id:String(row.id)}),now));
  }
  for (const row of events) {
    tombstones.push(db.prepare(
      "INSERT INTO reader_sync_changes (user_id,entity_type,entity_id,operation,payload_json,created_at) VALUES (?,'event',?,'delete',?,?)"
    ).bind(userId,String(row.id),JSON.stringify({id:String(row.id),bookId:String(row.bookId)}),now));
  }
  for (let offset = 0; offset < tombstones.length; offset += 80) {
    await db.batch(tombstones.slice(offset,offset+80));
  }

  const comic = await db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='reader_comic_metadata'"
  ).first();
  const deletes = [];
  for (let offset = 0; offset < ids.length; offset += HASH_QUERY_BATCH) {
    const chunk = ids.slice(offset,offset+HASH_QUERY_BATCH);
    const marks = chunk.map(() => "?").join(",");
    deletes.push(
      db.prepare("DELETE FROM reader_book_state WHERE user_id=? AND book_id IN (" + marks + ")").bind(userId,...chunk),
      db.prepare("DELETE FROM reader_annotations WHERE user_id=? AND book_id IN (" + marks + ")").bind(userId,...chunk),
      db.prepare("DELETE FROM reader_reading_events WHERE user_id=? AND book_id IN (" + marks + ")").bind(userId,...chunk)
    );
    if (comic) deletes.push(db.prepare(
      "DELETE FROM reader_comic_metadata WHERE user_id=? AND book_id IN (" + marks + ")"
    ).bind(userId,...chunk));
  }
  for (let offset = 0; offset < deletes.length; offset += 80) {
    await db.batch(deletes.slice(offset,offset+80));
  }
  return { books: ids.length, annotations: annotations.length, events: events.length };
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
  const purgePersonalData = body?.purgePersonalData === true;
  if (!PROVIDERS.has(provider) || !LIBRARIES.has(library) || !rootPath || !targetPath ||
      !isWithinRoot(targetPath, rootPath)) {
    return json({ error: "掃描目標無效，必須位於目前書庫根目錄內。" }, 400);
  }
  if (purgePersonalData && targetPath === rootPath) {
    return json({ error: "刪除書庫資料只允許指定子資料夾，不能清空整個根目錄的個人資料。" }, 400);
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

    let personalPurge = { books: 0, annotations: 0, events: 0 };
    if (purgePersonalData) {
      const files = await db.prepare(
        "SELECT DISTINCT name,path FROM cloud_catalog WHERE " + scopeSql + " AND is_dir=0 AND format IN ('EPUB','CBZ')"
      ).bind(...scopeParams).all();
      let identity;
      try { identity = await getAccessIdentity(request, env); }
      catch (error) {
        return json({ error: error?.message || "無法確認書架資料所有者。" }, error?.status || 401);
      }
      personalPurge = await purgeFolderReadingData(db, identity.userId, scopeSql, scopeParams, files.results || []);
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
      deletedCoverHashes: orphanCandidates,
      preservedSharedCoverObjects: sharedHashes.size,
      purgedBooks: personalPurge.books,
      purgedAnnotations: personalPurge.annotations,
      purgedReadingEvents: personalPurge.events,
      purgePersonalData,
      preserved: purgePersonalData
        ? ["original_files", "reader_preferences", "shared_R2_cover_objects", "other_books_with_same_filename"]
        : ["original_files", "reading_progress", "reading_events", "annotations", "bookmarks", "reading_appearance", "reader_preferences", "reading_history", "shared_R2_cover_objects"]
    });
  } catch (error) {
    return json({
      error: "完整清理失敗：" + String(error?.message || error).slice(0, 300) +
        "。若流程中斷可安全重試；Alist／OpenList 原始書檔不會被刪除。"
    }, 503);
  }
}
