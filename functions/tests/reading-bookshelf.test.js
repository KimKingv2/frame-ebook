import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) globalThis.crypto = webcrypto;

import { onRequestGet as getBookshelf } from "../api/reading/bookshelf.js";

const BOOKS_ROOT = "/中國移動雲盤/Kim King/04 Boooooks/01 Books 歸檔";
const FILE_NAME = "新编日语 第1册(重排本) (周平,陈小芬) (Z-Library).pdf";
const FOLDER_PATH = BOOKS_ROOT + "/01 推理小說";
const FILE_PATH = FOLDER_PATH + "/" + FILE_NAME;
const COVER_HASH = "9".repeat(64);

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

function fakeDb({ legacySchema = false } = {}) {
  const catalogRow = {
    provider: "vps",
    path: FILE_PATH,
    parent_path: FOLDER_PATH,
    name: FILE_NAME,
    format: "PDF",
    size_bytes: 123456,
    modified_at: "2026-12-16T08:00:00.000Z",
    cover_hash: COVER_HASH,
    cover_type: "image/webp",
    cover_status: "ready",
    book_title: "",
    book_creator: "",
    book_language: "",
    book_description: "",
    book_publisher: "",
    book_date: "",
    book_identifier: "",
    book_subjects_json: "[]",
    book_metadata_status: "pending",
    indexed_at: "2026-12-16T08:30:00.000Z"
  };
  const queries = [];
  return {
    queries,
    prepare(sql) {
      const statement = {
        sql,
        params: [],
        bind(...values) { this.params = values; return this; },
        async first() {
          if (/SELECT value_json AS valueJson FROM reader_preferences/.test(sql)) {
            return { valueJson: '"done"' };
          }
          return null;
        },
        async all() {
          queries.push({ sql, params: [...this.params] });
          if (/SELECT setting_key AS key,value_json AS valueJson FROM reader_preferences/.test(sql)) {
            return { results: [
              { key: "activeProvider", valueJson: '"vps"' },
              { key: "roots", valueJson: JSON.stringify({
                shared: { books: BOOKS_ROOT, comics: "/Comics" }
              }) }
            ] };
          }
          if (/WITH ranked AS/.test(sql)) {
            const library = this.params[0];
            if (library !== "books") return { results: [] };
            if (legacySchema && sql.includes("book_title")) {
              throw new Error("no such column: book_title");
            }
            assert.match(sql, /AND format IN \('EPUB','PDF'\)/,
              "the electronic-books query must include PDF alongside EPUB");
            return { results: [catalogRow] };
          }
          if (/SELECT book_id AS bookId,state_json AS stateJson FROM reader_book_state/.test(sql)) {
            return { results: [] };
          }
          if (/SELECT book_id AS bookId,metadata_json AS metadataJson FROM reader_comic_metadata/.test(sql)) {
            return { results: [] };
          }
          return { results: [] };
        }
      };
      return statement;
    }
  };
}

async function readBookshelf({ legacySchema = false } = {}) {
  const db = fakeDb({ legacySchema });
  const request = new Request("https://frame-reader.test/api/reading/bookshelf", {
    headers: { "cf-access-jwt-assertion": accessToken() }
  });
  const response = await getBookshelf({
    request,
    env: { FRAME_READER_DB: db }
  });
  return { response, data: await response.json(), db };
}

for (const legacySchema of [false, true]) {
  test(
    legacySchema
      ? "PDF books appear in the bookshelf when using the legacy metadata-column fallback query"
      : "PDF books appear in the D1 bookshelf response with their indexed R2 cover",
    async () => {
      const { response, data, db } = await readBookshelf({ legacySchema });
      assert.equal(response.status, 200);
      assert.equal(data.ok, true);
      assert.equal(data.count, 1);
      assert.equal(data.items.length, 1);

      const [book] = data.items;
      assert.equal(book.fileName, FILE_NAME);
      assert.equal(book.format, "PDF");
      assert.equal(book.title, FILE_NAME.replace(/\.pdf$/i, ""));
      assert.equal(book.path, FILE_PATH);
      assert.equal(book.cloudCoverStatus, "ready");
      assert.equal(book.cloudCoverHash, COVER_HASH);
      assert.equal(book.cloudSource.folderPath, FOLDER_PATH);
      assert.equal(book.cloudSource.files.length, 1);
      assert.equal(book.cloudSource.files[0].format, "PDF");
      assert.ok(db.queries.some(query => query.sql.includes("WITH ranked AS")),
        "the bookshelf route must query the D1 catalogue");
      if (legacySchema) {
        assert.ok(db.queries.some(query => !query.sql.includes("book_title") && /format IN \('EPUB','PDF'\)/.test(query.sql)),
          "the legacy schema fallback must retain PDF support");
      }
    }
  );
}
