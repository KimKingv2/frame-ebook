import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../../pages/assets/library-store.js", import.meta.url), "utf8");
const helperStart = source.indexOf("function resolveCloudFolderContext(descriptor)");
const helperEnd = source.indexOf("\nfunction descriptorQuery(", helperStart);
assert.ok(helperStart >= 0 && helperEnd > helperStart, "folder context resolver is present");

const resolverSource = source.slice(helperStart, helperEnd);
const resolveCloudFolderContext = new Function(resolverSource + "\nreturn resolveCloudFolderContext;")();

test("nested manga files retain the same first-level folder grouping as the D1 bookshelf API", () => {
  assert.deepEqual(
    resolveCloudFolderContext({ rootPath: "/Books", path: "/Books/漫畫/系列A/第01卷.cbz" }),
    { folderPath: "/Books/漫畫", folderTitle: "漫畫" }
  );
});

test("root-level libraries derive folder context from the first directory", () => {
  assert.deepEqual(
    resolveCloudFolderContext({ rootPath: "/", path: "/漫畫/系列A/第01卷.cbz" }),
    { folderPath: "/漫畫", folderTitle: "漫畫" }
  );
});

test("a book directly inside its configured root remains an individual book", () => {
  assert.deepEqual(
    resolveCloudFolderContext({ rootPath: "/Books", path: "/Books/獨立作品.epub" }),
    { folderPath: "", folderTitle: "" }
  );
});

test("path separators are normalized before folder grouping is derived", () => {
  assert.deepEqual(
    resolveCloudFolderContext({ rootPath: "\\Books\\", path: "\\Books\\漫畫\\Vol01.cbz" }),
    { folderPath: "/Books/漫畫", folderTitle: "漫畫" }
  );
});

test("getBook reconstructs folder context before a reader update can upsert the catalog item", () => {
  const start = source.indexOf("async function getBook(bookOrId)");
  const end = source.indexOf("\nasync function updateBook(", start);
  assert.ok(start >= 0 && end > start, "getBook descriptor path is present");
  const method = source.slice(start, end);
  assert.match(method, /const folderContext = resolveCloudFolderContext\(descriptor\)/);
  assert.match(method, /folderTitle: folderContext\.folderTitle/);
  assert.match(method, /folderPath: folderContext\.folderPath/);
});
