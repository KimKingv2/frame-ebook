import assert from "node:assert/strict";
import { readVerifiedRange } from "../../pages/assets/cloud-book-source.js";

const original = Uint8Array.from({ length: 64 }, (_, index) => index);
const totalSize = original.byteLength;

function partialResponse(start, end, options = {}) {
  const body = original.slice(start, end + 1);
  const total = options.total === undefined ? totalSize : options.total;
  const range = options.contentRange === undefined
    ? "bytes " + start + "-" + end + "/" + total
    : options.contentRange;
  return new Response(options.body === undefined ? body : options.body, {
    status: options.status === undefined ? 206 : options.status,
    headers: range ? { "Content-Range": range } : {}
  });
}

const exact = await readVerifiedRange(
  async (start, end) => partialResponse(start, end),
  7,
  23,
  totalSize
);
assert.deepEqual(new Uint8Array(exact), original.slice(7, 23), "exact 206 range is returned byte-for-byte");

const requests = [];
const clamped = await readVerifiedRange(async (start, end) => {
  requests.push([start, end]);
  return partialResponse(start, Math.min(end, start + 2));
}, 4, 17, totalSize);
assert.deepEqual(new Uint8Array(clamped), original.slice(4, 17), "shorter valid 206 responses are assembled");
assert.deepEqual(requests, [[4, 16], [7, 16], [10, 16], [13, 16], [16, 16]], "each follow-up starts at the first missing byte");

const aligned = await readVerifiedRange(
  async () => partialResponse(4, 15),
  7,
  12,
  totalSize
);
assert.deepEqual(new Uint8Array(aligned), original.slice(7, 12), "an aligned response may begin before the requested start");

const unknownTotal = await readVerifiedRange(
  async (start, end) => partialResponse(start, end, { contentRange: "bytes " + start + "-" + end + "/*" }),
  9,
  19,
  totalSize
);
assert.deepEqual(new Uint8Array(unknownTotal), original.slice(9, 19), "an unknown Content-Range total is allowed when the indexed size bounds the range");

const corsRange = await readVerifiedRange(
  async (start, end) => ({
    status: 206,
    type: "cors",
    headers: new Headers(),
    body: null,
    arrayBuffer: async () => original.slice(start, end + 1).buffer
  }),
  2,
  10,
  totalSize,
  { allowMissingContentRangeFromCors: true }
);
assert.deepEqual(new Uint8Array(corsRange), original.slice(2, 10), "Local OpenList CORS may hide Content-Range when an exact-length 206 is returned");

await assert.rejects(
  () => readVerifiedRange(async (start, end) => ({
    status: 206,
    type: "cors",
    headers: new Headers(),
    body: null,
    arrayBuffer: async () => original.slice(start, end).buffer
  }), 2, 10, totalSize, { allowMissingContentRangeFromCors: true }),
  /回傳長度不等於請求長度/,
  "the CORS fallback rejects a 206 body whose length is not exact"
);

await assert.rejects(
  () => readVerifiedRange(async (start, end) => ({
    status: 206,
    type: "cors",
    headers: new Headers(),
    body: null,
    arrayBuffer: async () => original.slice(start, end + 1).buffer
  }), 2, 10, totalSize),
  /Content-Range 格式無效/,
  "a missing Content-Range is rejected outside the explicitly enabled Local OpenList CORS path"
);

await assert.rejects(
  () => readVerifiedRange(async () => partialResponse(0, 63, { status: 200 }), 0, 10, totalSize),
  /忽略了 HTTP Range/,
  "a 200 full-file response must never be accepted as a range"
);

await assert.rejects(
  () => readVerifiedRange(async (start, end) => partialResponse(start, end, { total: totalSize + 1 }), 0, 10, totalSize),
  /索引記錄的檔案大小與雲端來源不一致/,
  "a stale D1 file size must be reported rather than silently accepted"
);

await assert.rejects(
  () => readVerifiedRange(async () => partialResponse(6, 9), 5, 10, totalSize),
  /未覆蓋要求的位元組/,
  "a response that starts after the requested position must be rejected"
);

await assert.rejects(
  () => readVerifiedRange(async () => new Response(original.slice(0, 4), {
    status: 206,
    headers: { "Content-Range": "bytes 0-8/64" }
  }), 0, 9, totalSize),
  /回應長度不符/,
  "the response body length must match Content-Range"
);

const longData = Uint8Array.from({ length: 96 }, (_, index) => index & 255);
await assert.rejects(
  () => readVerifiedRange(async (start) => new Response(longData.slice(start, start + 1), {
    status: 206,
    headers: { "Content-Range": "bytes " + start + "-" + start + "/96" }
  }), 0, 65, 96),
  /超過 64 次/,
  "too many tiny range responses must be bounded"
);

process.stdout.write("Reader Range tests passed: exact, clamped, aligned, unknown total, no 200 fallback, stale size, uncovered range, body length and request bound.\n");
