import { json, getDatabase, requireAuth, isSameOrigin, getAccessIdentity } from "../../_lib/common.js";
import { resolveReaderBook, migrateLegacyReaderBookIds } from "../../_lib/reader-data.js";

const ANNOTATION_TYPES = new Set(["highlight", "note", "bookmark"]);

function cleanText(value, maxLength) {
  return String(value == null ? "" : value).slice(0, maxLength);
}

async function resolveContext(request, env, rawBook) {
  const denied = await requireAuth(request, env);
  if (denied) return { error: denied };
  const db = getDatabase(env);
  if (!db || typeof db.prepare !== "function") {
    return { error: json({ error: "FRAME_READER_DB 尚未綁定。" }, 503) };
  }

  let identity;
  try {
    identity = await getAccessIdentity(request, env);
  } catch (error) {
    return { error: json({ error: error && error.message ? error.message : "Cloudflare Access 身分驗證失敗。" }, error.status || 503) };
  }

  try {
    const book = await resolveReaderBook(db, rawBook);
    if (book.error) return book;
    await migrateLegacyReaderBookIds(db, identity.userId);
    return { db, userId: identity.userId, book };
  } catch (error) {
    return { error: json({ error: "驗證或遷移雲端標註資料失敗：" + cleanText(error && error.message, 180) }, 503) };
  }
}

function annotationFromRow(row) {
  return {
    id: String(row.annotationId),
    bookId: String(row.bookId),
    type: String(row.type),
    cfi: String(row.cfi || ""),
    quote: String(row.quote || ""),
    text: String(row.text || ""),
    color: String(row.color || "yellow"),
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0
  };
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const context = await resolveContext(request, env, {
    id: url.searchParams.get("book_id"),
    provider: url.searchParams.get("provider"),
    library: url.searchParams.get("library"),
    rootPath: url.searchParams.get("root_path"),
    path: url.searchParams.get("path")
  });
  if (context.error) return context.error;

  try {
    const result = await context.db.prepare(
      "SELECT annotation_id AS annotationId, book_id AS bookId, type, cfi, quote, note_text AS text, color, created_at AS createdAt, updated_at AS updatedAt " +
      "FROM reader_annotations WHERE user_id=? AND book_id=? ORDER BY created_at ASC, annotation_id ASC"
    ).bind(context.userId, context.book.bookId).all();
    return json({
      ok: true,
      bookId: context.book.bookId,
      annotations: (result.results || []).map(annotationFromRow)
    });
  } catch (error) {
    return json({ error: "雲端標註讀取失敗：" + cleanText(error && error.message, 180) }, 503);
  }
}

export async function onRequestPost({ request, env }) {
  if (!isSameOrigin(request)) return json({ error: "不允許跨來源寫入雲端標註。" }, 403);
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 64 * 1024) return json({ error: "單筆標註內容過大。" }, 413);

  let body;
  try { body = await request.json(); } catch (_) {
    return json({ error: "雲端標註資料格式無效。" }, 400);
  }
  const context = await resolveContext(request, env, body && body.book);
  if (context.error) return context.error;

  const input = body && body.annotation;
  const id = cleanText(input && input.id, 120);
  const type = String(input && input.type || "note");
  const cfi = cleanText(input && input.cfi, 4000);
  const quote = cleanText(input && input.quote, 12000);
  const noteText = cleanText(input && input.text, 20000);
  const color = cleanText(input && input.color || "yellow", 32);
  if (!id || !ANNOTATION_TYPES.has(type) || !cfi) {
    return json({ error: "標註缺少有效識別碼、類型或 EPUB 定位資訊。" }, 400);
  }

  const deletion = await context.db.prepare(
    "SELECT MAX(created_at) AS deletedAt FROM reader_sync_changes " +
    "WHERE user_id=? AND entity_type='state' AND entity_id=? AND operation='delete'"
  ).bind(context.userId, context.book.bookId).first();
  const deletedAt = Number(deletion?.deletedAt) || 0;
  const inputTimestamp = Number(input && (input.updatedAt || input.createdAt)) || Date.now();
  if (deletedAt && inputTimestamp <= deletedAt) {
    return json({ ok: true, ignored: true, reason: "這筆標註早於資料夾刪除時間，未重新寫入。" });
  }
  const now = Math.max(Date.now(), deletedAt + 1);
  try {
    await context.db.batch([
      context.db.prepare(
        "INSERT INTO reader_annotations " +
        "(user_id, book_id, annotation_id, provider, library, root_path, book_path, type, cfi, quote, note_text, color, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(user_id, book_id, annotation_id) DO UPDATE SET " +
        "provider=excluded.provider, library=excluded.library, root_path=excluded.root_path, book_path=excluded.book_path, " +
        "type=excluded.type, cfi=excluded.cfi, quote=excluded.quote, note_text=excluded.note_text, color=excluded.color, updated_at=excluded.updated_at"
      ).bind(
        context.userId, context.book.bookId, id,
        context.book.provider, context.book.library, context.book.rootPath, context.book.path,
        type, cfi, quote, noteText, color, Number(input && input.createdAt) || now, now
      ),
      context.db.prepare(
        "INSERT INTO reader_sync_changes (user_id,entity_type,entity_id,operation,payload_json,created_at) VALUES (?,'annotation',?,'upsert',?,?)"
      ).bind(context.userId,context.book.bookId+":"+id,JSON.stringify({
        book:{id:context.book.bookId,provider:context.book.provider==="local"?"vps":context.book.provider,library:context.book.library,rootPath:context.book.rootPath,path:context.book.path},
        annotation:{id,bookId:context.book.bookId,type,cfi,quote,text:noteText,color,createdAt:Number(input && input.createdAt)||now,updatedAt:now}
      }),now)
    ]);

    return json({
      ok: true,
      annotation: {
        id, bookId: context.book.bookId, type, cfi, quote, text: noteText, color,
        createdAt: Number(input && input.createdAt) || now,
        updatedAt: now
      }
    });
  } catch (error) {
    return json({ error: "雲端標註儲存失敗：" + cleanText(error && error.message, 180) }, 503);
  }
}

export async function onRequestDelete({ request, env }) {
  if (!isSameOrigin(request)) return json({ error: "不允許跨來源刪除雲端標註。" }, 403);
  let body;
  try { body = await request.json(); } catch (_) {
    return json({ error: "刪除標註資料格式無效。" }, 400);
  }
  const context = await resolveContext(request, env, body && body.book);
  if (context.error) return context.error;
  const id = cleanText(body && body.id, 120);
  if (!id) return json({ error: "缺少標註識別碼。" }, 400);

  try {
    const results = await context.db.batch([
      context.db.prepare(
        "DELETE FROM reader_annotations WHERE user_id=? AND book_id=? AND annotation_id=?"
      ).bind(context.userId, context.book.bookId, id),
      context.db.prepare(
        "INSERT INTO reader_sync_changes (user_id,entity_type,entity_id,operation,payload_json,created_at) VALUES (?,'annotation',?,'delete',?,?)"
      ).bind(context.userId,context.book.bookId+":"+id,JSON.stringify({
        book:{id:context.book.bookId,provider:context.book.provider==="local"?"vps":context.book.provider,library:context.book.library,rootPath:context.book.rootPath,path:context.book.path},id
      }),Date.now())
    ]);
    return json({ ok: true, deleted: Number(results[0]?.meta?.changes) || 0 });
  } catch (error) {
    return json({ error: "雲端標註刪除失敗：" + cleanText(error && error.message, 180) }, 503);
  }
}
