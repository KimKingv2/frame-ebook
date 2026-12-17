import assert from "node:assert/strict";
import fs from "node:fs";

const helperPath = new URL("../../pages/assets/search-normalization.js", import.meta.url);
const helperSource = fs.readFileSync(helperPath, "utf8");
const helperUrl = "data:text/javascript;base64," + Buffer.from(helperSource, "utf8").toString("base64");
const { normalizeSearchText, matchesSearch } = await import(helperUrl);

assert.equal(normalizeSearchText("数学"), "数学");
assert.equal(normalizeSearchText("數學"), "数学");
assert.equal(normalizeSearchText("頭髮"), "头发");
assert.equal(normalizeSearchText("头发"), "头发");
assert.equal(normalizeSearchText("乾乾淨淨"), "干干净净");

const titles = ["数学", "數學", "高等数学", "高等數學", "物理"];
const expected = ["数学", "數學", "高等数学", "高等數學"];
for (const query of ["数学", "數學"]) assert.deepEqual(titles.filter(title => matchesSearch(query, title)), expected);
assert.equal(matchesSearch("數學", "高等数学／第 1 冊"), true);
assert.equal(matchesSearch("髮型", "发型設計"), true);
assert.equal(matchesSearch("頭髮", "繁體檔名／頭髮研究"), true);
assert.equal(matchesSearch("數學", "物理"), false);
assert.equal(matchesSearch("  ", "任何書名"), true);

const library = fs.readFileSync(new URL("../../pages/assets/library.js", import.meta.url), "utf8");
const cloudLibrary = fs.readFileSync(new URL("../../pages/assets/cloud-library.js", import.meta.url), "utf8");
const home = fs.readFileSync(new URL("../../pages/index.html", import.meta.url), "utf8");
const cloudPage = fs.readFileSync(new URL("../../pages/cloud/index.html", import.meta.url), "utf8");
const worker = fs.readFileSync(new URL("../../pages/service-worker.js", import.meta.url), "utf8");
assert.ok(library.includes("return matchesSearch(query, book.title"));
assert.ok(cloudLibrary.includes("matchesSearch(query, item.name)"));
assert.ok(home.includes("library.js?v=20261216-cloud-source-files-preserve-r1"));
assert.ok(cloudPage.includes("cloud-library.js?v=20261216-pdf-cover-r1"));
assert.ok(worker.includes('CACHE_VERSION = "20261217-pdf-highlight-vertical-bounds-r1"') &&
  worker.includes("/assets/search-normalization.js?v=20261214-bilingual-search-r1"));
console.log("FRAME Reader bilingual search tests passed.");
