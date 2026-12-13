import assert from "node:assert/strict";
import test from "node:test";

import { onRequestPost as completeScan } from "../api/cloud/index/complete.js";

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

function requestFor(targetPath = "/Books", scanId = "scan_123456789012") {
  return new Request("https://frame-reader.test/api/cloud/index/complete", {
    method: "POST",
    headers: {
      Origin: "https://frame-reader.test",
      "cf-access-jwt-assertion": accessToken(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      provider: "vps",
      library: "books",
      rootPath: "/Books",
      targetPath,
      scanId
    })
  });
}

function fakeDb(options = {}) {
  const statements = [];
  let deleteRuns = 0;
  return {
    statements,
    get deleteRuns() { return deleteRuns; },
    prepare(sql) {
      const statement = {
        sql,
        params: [],
        bind(...values) { this.params = values; return this; },
        async all() {
          if (/SELECT DISTINCT cover_hash FROM cloud_catalog/.test(sql)) {
            return { results: (options.oldHashes || [hashA, hashB]).map(cover_hash => ({ cover_hash })) };
          }
          return { results: [] };
        },
        async first() {
          if (/SELECT 1 AS found FROM cloud_catalog/.test(sql)) {
            return (options.sharedHashes || []).includes(statement.params[0]) ? { found: 1 } : null;
          }
          return null;
        },
        async run() {
          if (/DELETE FROM cloud_catalog/.test(sql)) deleteRuns++;
          return { meta: { changes: 3 } };
        }
      };
      statements.push(statement);
      return statement;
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

async function callComplete(options = {}) {
  const db = fakeDb(options.db || {});
  const bucket = fakeBucket(options.bucket || {});
  const response = await completeScan({
    request: options.request || requestFor(options.targetPath, options.scanId),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });
  return { response, data: await response.json(), db, bucket };
}

test("complete scan removes stale D1 rows and only orphaned R2 thumbnails", async () => {
  const { response, data, db, bucket } = await callComplete({
    db: { oldHashes: [hashA, hashB, hashA], sharedHashes: [hashB] }
  });

  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.removed, 3);
  assert.equal(data.deletedCoverObjects, 1);
  assert.deepEqual(data.deletedCoverHashes, [hashA]);
  assert.deepEqual(bucket.deleted, ["covers/" + hashA]);
  assert.equal(db.deleteRuns, 1);
});

test("folder-scoped complete scan keeps hashes referenced by another folder", async () => {
  const { response, data, bucket, db } = await callComplete({
    targetPath: "/Books/Series-A",
    db: { oldHashes: [hashA, hashB], sharedHashes: [hashA, hashB] }
  });

  assert.equal(response.status, 200);
  assert.equal(data.removed, 3);
  assert.deepEqual(data.deletedCoverHashes, []);
  assert.deepEqual(bucket.deleted, []);
  assert.equal(db.deleteRuns, 1);
});

test("R2 delete failure leaves stale D1 rows untouched for a safe retry", async () => {
  const { response, db, bucket } = await callComplete({
    db: { oldHashes: [hashA], sharedHashes: [] },
    bucket: { fail: true }
  });

  assert.equal(response.status, 503);
  assert.equal(db.deleteRuns, 0);
  assert.deepEqual(bucket.deleted, []);
});

test("invalid scan scope is rejected before D1 or R2 access", async () => {
  const db = fakeDb();
  const bucket = fakeBucket();
  const response = await completeScan({
    request: requestFor("/Outside"),
    env: { FRAME_READER_DB: db, FRAME_READER_COVERS: bucket }
  });
  assert.equal(response.status, 400);
  assert.equal(db.deleteRuns, 0);
  assert.deepEqual(bucket.deleted, []);
});
