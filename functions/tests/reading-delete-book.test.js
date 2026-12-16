import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) globalThis.crypto = webcrypto;

import { readerBookIdForFilename } from "../_lib/reader-data.js";
import { onRequestPost as deleteBook } from "../api/reading/delete-book.js";

const hashA = "a".repeat(64);
const hashB = "b".repeat(64);

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function accessToken() {
  return b64({ alg: "none", typ: "JWT" }) + "." + b64({
    iss: "https://frame-test.cloudflareaccess.com",
    aud: ["frame-reader-test"],
    sub: "kim@example.com",
    email: "kim@example.com"
  }) + ".test-signature";
}

async function requestFor(bookId, overrides = {}) {
  return new Request("https://frame-reader.test/api/reading/delete-book", {
    method: "POST",
    headers: {
      Origin: "https://frame-reader.test",
      "cf-access-jwt-assertion": accessToken(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      book: {
        id: bookId,
        provider: "vps",
        library: "books",
        rootPath: "/Books",
        path: "/Books/Book.epub",
        ...(overrides.book || {})
      }
    })
  });
}

function fakeDb(options = {}) {
  const statements = [];
  let batchCalls = 0;
  const indexed = options.indexed === undefined
    ? { name: "Book.epub", format: "EPUB" }
    : options.indexed;
  return {
    statements,
    get batchCalls() { return batchCalls; },
    prepare(sql) {
      const statement = {
        sql,
        params: [],
        bind(...values) { this.params = values; return this; },
        async first() {
          if (/SELECT name,format FROM cloud_catalog/.test(sql)) return indexed;
          if (/sqlite_master/.test(sql)) return options.comicTable === false ? null : { name: "reader_comic_metadata" };
          if (/MAX\(created_at\) AS deletedAt/.test(sql)) return { deletedAt: 0 };
          return null;
        },
        async all() {
          if (/cover_hash IN \(/.test(sql)) {
            return { results: (options.sharedHashes || []).map(cover_hash => ({ cover_hash })) };
          }
          if (/SELECT DISTINCT name,path,library,root_path FROM cloud_catalog/.test(sql)) {
            return { results: options.duplicateRows || [] };
          }
          if (/SELECT DISTINCT cover_hash FROM cloud_catalog/.test(sql)) {
            return { results: (options.oldHashes || [hashA, hashB]).map(cover_hash => ({ cover_hash })) };
          }
          if (/FROM reader_annotations WHERE/.test(sql)) {
            return { results: options.annotations === undefined ? [{ id: "note-1" }, { id: "bookmark-1" }] : options.annotations };
          }
          if (/FROM reader_reading_events WHERE/.test(sql)) {
            return { results: options.events === undefined ? [{ id: "event-1" }] : options.events };
          }
          return { results: [] };
        }
      };
      statements.push(statement);
      return statement;
    },
    async batch(items) {
      batchCalls += 1;
      return items.map(statement => ({
        meta: { changes: /DELETE FROM cloud_catalog/.test(statement.sql) ? 1 : 1 }
      }));
    }
  };
}

function fakeBucket(options = {}) {
  const deleted = [];
  return {
    deleted,
    async delete(keys) {
      if (options.fail) throw new Error("R2 delete failed");
      deleted.push(...(Array.isArray(keys) ? keys : [keys]));
    }
  };
}

async function callDelete(options = {}) {
  const fileName = options.fileName || options.db?.indexed?.name || "Book.epub";
  const id = await readerBookIdForFilename(fileName);
  const db = fakeDb(options.db || {});
  const bucket = fakeBucket(options.bucket || {});
  const response = await deleteBook({
    request: options.request || await requestFor(id, options.requestOverrides || {}),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });
  return { response, data: await response.json(), db, bucket, id };
}

test("single-book deletion clears personal data and only orphan cover objects", async () => {
  const { response, data, db, bucket, id } = await callDelete({
    db: { oldHashes: [hashA, hashB, hashA], sharedHashes: [hashB] }
  });

  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.bookId, id);
  assert.equal(data.deletedIndexRows, 1);
  assert.equal(data.deletedCoverObjects, 1);
  assert.equal(data.preservedSharedCoverObjects, 1);
  assert.equal(data.personalDataDeleted, true);
  assert.equal(data.purgedAnnotations, 2);
  assert.equal(data.purgedReadingEvents, 1);
  assert.deepEqual(bucket.deleted, ["covers/" + hashA]);

  const sql = db.statements.map(statement => statement.sql).join("\n");
  assert.match(sql, /INSERT INTO reader_sync_changes .*'state'.*'delete'/s);
  assert.match(sql, /INSERT INTO reader_sync_changes .*'annotation'.*'delete'/s);
  assert.match(sql, /INSERT INTO reader_sync_changes .*'event'.*'delete'/s);
  assert.match(sql, /DELETE FROM reader_book_state/);
  assert.match(sql, /DELETE FROM reader_annotations/);
  assert.match(sql, /DELETE FROM reader_reading_events/);
  assert.match(sql, /DELETE FROM reader_comic_metadata/);
  assert.match(sql, /DELETE FROM cloud_catalog/);
  assert.doesNotMatch(sql, /DELETE FROM cloud_scan_state/);
});

test("same filename elsewhere preserves the shared Book ID personal data", async () => {
  const duplicate = { name: "Book.epub", path: "/Other/Book.epub", library: "books", root_path: "/Other" };
  const { response, data, db, bucket } = await callDelete({
    db: { duplicateRows: [duplicate], oldHashes: [hashA], sharedHashes: [] }
  });

  assert.equal(response.status, 200);
  assert.equal(data.deletedIndexRows, 1);
  assert.equal(data.personalDataDeleted, false);
  assert.equal(data.preservedPersonalDataReason, "same_filename_elsewhere");
  assert.equal(data.duplicateFilenameReferences, 1);
  assert.deepEqual(bucket.deleted, ["covers/" + hashA]);
  const sql = db.statements.map(statement => statement.sql).join("\n");
  assert.doesNotMatch(sql, /DELETE FROM reader_book_state/);
  assert.doesNotMatch(sql, /DELETE FROM reader_annotations/);
  assert.doesNotMatch(sql, /DELETE FROM reader_reading_events/);
});

test("R2 failure leaves D1 book and personal data untouched for retry", async () => {
  const { response, db } = await callDelete({
    db: { oldHashes: [hashA] },
    bucket: { fail: true }
  });
  assert.equal(response.status, 503);
  assert.equal(db.batchCalls, 0);
});

test("book ID mismatch refuses deletion before touching R2 or D1", async () => {
  const db = fakeDb();
  const bucket = fakeBucket();
  const response = await deleteBook({
    request: await requestFor("cloud:" + "f".repeat(64)),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });
  assert.equal(response.status, 409);
  assert.equal(db.batchCalls, 0);
  assert.equal(bucket.deleted.length, 0);
});

test("path outside the configured root is rejected", async () => {
  const { response, db, bucket } = await callDelete({
    requestOverrides: { book: { path: "/Outside/Book.epub" } }
  });
  assert.equal(response.status, 400);
  assert.equal(db.statements.length, 0);
  assert.equal(bucket.deleted.length, 0);
});

test("missing catalogue entry is reported without deleting any data", async () => {
  const { response, db, bucket } = await callDelete({ db: { indexed: null } });
  assert.equal(response.status, 404);
  assert.equal(db.batchCalls, 0);
  assert.equal(bucket.deleted.length, 0);
});


test("PDF books can be deleted and PDF filename duplicates preserve shared reading data", async () => {
  const fileName = "Book.pdf";
  const duplicate = {
    name: fileName,
    path: "/Other/Book.pdf",
    library: "books",
    root_path: "/Other"
  };
  const { response, data, db } = await callDelete({
    fileName,
    db: {
      indexed: { name: fileName, format: "PDF" },
      duplicateRows: [duplicate],
      oldHashes: []
    },
    requestOverrides: {
      book: { path: "/Books/" + fileName }
    }
  });

  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.fileName, fileName);
  assert.equal(data.personalDataDeleted, false);
  assert.equal(data.preservedPersonalDataReason, "same_filename_elsewhere");
  const duplicateQuery = db.statements.find(statement =>
    /SELECT DISTINCT name,path,library,root_path FROM cloud_catalog/.test(statement.sql)
  );
  assert.ok(duplicateQuery);
  assert.match(duplicateQuery.sql, /format IN \('EPUB','CBZ','PDF'\)/);
});
