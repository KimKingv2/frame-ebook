import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) globalThis.crypto=webcrypto;

import { onRequestPost as resetFolderIndex } from "../api/cloud/index/reset.js";
import { onRequestPost as completeScan } from "../api/cloud/index/complete.js";

function req(path, body) {
  return new Request("https://frame-reader.test" + path, {
    method: "POST",
    headers: {
      Origin: "https://frame-reader.test",
      "cf-access-jwt-assertion": "test",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });
}

function fakeDb({ oldHashes = [], sharedHashes = [] } = {}) {
  const statements = [];
  let batchCalls = 0;
  return {
    statements,
    get batchCalls() { return batchCalls; },
    prepare(sql) {
      const statement = {
        sql,
        params: [],
        bind(...values) { this.params = values; return this; },
        async all() {
          if (/cover_hash IN \(/.test(this.sql)) {
            return { results: sharedHashes.map(cover_hash => ({ cover_hash })) };
          }
          if (/SELECT DISTINCT cover_hash FROM cloud_catalog/.test(this.sql)) {
            return { results: oldHashes.map(cover_hash => ({ cover_hash })) };
          }
          return { results: [] };
        },
        async run() { return { meta: { changes: 4 } }; }
      };
      statements.push(statement);
      return statement;
    },
    async batch(items) {
      batchCalls += 1;
      return items.map((_, index) => ({ meta: { changes: index === 0 ? 7 : 2 } }));
    }
  };
}

function fakeBucket({ fail = false } = {}) {
  const deleted = [];
  return {
    deleted,
    async delete(keys) {
      if (fail) throw new Error("R2 delete failed");
      deleted.push(...(Array.isArray(keys) ? keys : [keys]));
    }
  };
}

test("folder reset clears its D1 subtree and only unreferenced R2 covers", async () => {
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  const db = fakeDb({ oldHashes: [hashA, hashB, hashA], sharedHashes: [hashB] });
  const bucket = fakeBucket();
  const response = await resetFolderIndex({
    request: req("/api/cloud/index/reset", {
      provider: "vps", library: "books", rootPath: "/Books", targetPath: "/Books/Series A"
    }),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.deletedIndexRows, 7);
  assert.equal(data.deletedScanStateRows, 2);
  assert.equal(data.deletedCoverObjects, 1);
  assert.equal(data.preservedSharedCoverObjects, 1);
  assert.deepEqual(bucket.deleted, ["covers/" + hashA]);

  assert.match(db.statements[0].sql, /SELECT DISTINCT cover_hash FROM cloud_catalog/);
  assert.match(db.statements[1].sql, /cover_hash IN \([? ,]+\) AND NOT \(/);
  assert.match(db.statements[2].sql, /DELETE FROM cloud_catalog WHERE/);
  assert.match(db.statements[2].sql, /path=\? OR substr\(path,1,\?\)=\?/);
  assert.deepEqual(db.statements[2].params, [
    "books", "/Books", "/Books/Series A", "/Books/Series A/".length, "/Books/Series A/"
  ]);
  assert.match(db.statements[3].sql, /DELETE FROM cloud_scan_state/);
  assert.match(db.statements[3].sql, /json_extract\(state_json,'\$.targetPath'\)/);
});

test("full library reset permits the selected root and clears every scan cursor in that scope", async () => {
  const db = fakeDb({ oldHashes: ["d".repeat(64)] });
  const bucket = fakeBucket();
  const response = await resetFolderIndex({
    request: req("/api/cloud/index/reset", {
      provider: "vps", library: "comics", rootPath: "/Comics", targetPath: "/Comics"
    }),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.deletedIndexRows, 7);
  assert.equal(data.deletedScanStateRows, 2);
  assert.equal(data.deletedCoverObjects, 1);
  assert.deepEqual(bucket.deleted, ["covers/" + "d".repeat(64)]);
  assert.match(db.statements[0].sql, /SELECT DISTINCT cover_hash/);
  assert.match(db.statements[2].sql, /DELETE FROM cloud_catalog WHERE provider IN/);
  assert.doesNotMatch(db.statements[2].sql, /substr\(path/);
  assert.match(db.statements[3].sql, /DELETE FROM cloud_scan_state WHERE library=\? AND root_path=\?/);
  assert.deepEqual(db.statements[3].params, ["comics", "/Comics"]);
});

test("folder reset rejects targets outside the selected root", async () => {
  const db = fakeDb();
  const bucket = fakeBucket();
  const response = await resetFolderIndex({
    request: req("/api/cloud/index/reset", {
      provider: "vps", library: "books", rootPath: "/Books", targetPath: "/Elsewhere"
    }),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });

  assert.equal(response.status, 400);
  assert.equal(db.statements.length, 0);
  assert.equal(bucket.deleted.length, 0);
});

test("R2 failure leaves D1 catalogue and scan state untouched so reset can be retried", async () => {
  const db = fakeDb({ oldHashes: ["c".repeat(64)] });
  const bucket = fakeBucket({ fail: true });
  const response = await resetFolderIndex({
    request: req("/api/cloud/index/reset", {
      provider: "vps", library: "books", rootPath: "/Books", targetPath: "/Books/Series A"
    }),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });

  assert.equal(response.status, 503);
  assert.equal(db.batchCalls, 0);
});

test("folder completion prunes stale rows only from its target subtree", async () => {
  const db = fakeDb();
  const bucket = fakeBucket();
  const response = await completeScan({
    request: req("/api/cloud/index/complete", {
      provider: "vps", library: "comics", rootPath: "/Comics",
      targetPath: "/Comics/Series B", scanId: "scan_12345678901234567890"
    }),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.removed, 4);
  assert.equal(data.deletedCoverObjects, 0);
  assert.equal(data.targetPath, "/Comics/Series B");
  assert.match(db.statements[0].sql, /SELECT DISTINCT cover_hash FROM cloud_catalog/);
  assert.match(db.statements[1].sql, /DELETE FROM cloud_catalog WHERE/);
  assert.match(db.statements[1].sql, /path=\? OR substr\(path,1,\?\)=\?/);
  assert.deepEqual(db.statements[1].params, [
    "comics", "/Comics", "/Comics/Series B", "/Comics/Series B/".length,
    "/Comics/Series B/", "scan_12345678901234567890"
  ]);
  assert.deepEqual(bucket.deleted, []);
});

test("completed scans delete orphaned R2 covers but preserve hashes still referenced outside the scan", async () => {
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  const db = fakeDb({ oldHashes: [hashA, hashB], sharedHashes: [hashB] });
  const bucket = fakeBucket();
  const response = await completeScan({
    request: req("/api/cloud/index/complete", {
      provider: "vps", library: "books", rootPath: "/Books",
      targetPath: "/Books/Series C", scanId: "scan_12345678901234567890"
    }),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.deletedCoverObjects, 1);
  assert.equal(data.preservedSharedCoverObjects, 1);
  assert.deepEqual(bucket.deleted, ["covers/" + hashA]);
  assert.match(db.statements[0].sql, /SELECT DISTINCT cover_hash/);
  assert.match(db.statements[1].sql, /cover_hash IN \([? ,]+\) AND NOT \(/);
  assert.match(db.statements[2].sql, /DELETE FROM cloud_catalog WHERE/);
});

test("R2 failure leaves stale catalogue rows untouched when completing a scan", async () => {
  const db = fakeDb({ oldHashes: ["c".repeat(64)] });
  const bucket = fakeBucket({ fail: true });
  const response = await completeScan({
    request: req("/api/cloud/index/complete", {
      provider: "vps", library: "books", rootPath: "/Books",
      targetPath: "/Books", scanId: "scan_12345678901234567890"
    }),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });

  assert.equal(response.status, 503);
  assert.equal(db.statements.some(statement => /DELETE FROM cloud_catalog/.test(statement.sql)), false);
});

test("folder completion rejects a path outside its selected root", async () => {
  const db = fakeDb();
  const response = await completeScan({
    request: req("/api/cloud/index/complete", {
      provider: "vps", library: "books", rootPath: "/Books",
      targetPath: "/Elsewhere", scanId: "scan_12345678901234567890"
    }),
    env: { FRAME_READER_DB: db }
  });

  assert.equal(response.status, 400);
  assert.equal(db.statements.length, 0);
});


test("personal data purge refuses to target the entire library root", async () => {
  const db = fakeDb();
  const bucket = fakeBucket();
  const response = await resetFolderIndex({
    request: req("/api/cloud/index/reset", {
      provider: "vps", library: "books",
      rootPath: "/Books", targetPath: "/Books", purgePersonalData: true
    }),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });
  assert.equal(response.status, 400);
  assert.equal(db.statements.length, 0);
  assert.equal(db.batchCalls, 0);
  assert.equal(bucket.deleted.length, 0);
});
