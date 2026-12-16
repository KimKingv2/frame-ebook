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


function extractSource(startMarker, endMarker, label) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, label + " source is present");
  return source.slice(start, end).trim();
}
const normalizeDescriptorSource = extractSource("function normalizeDescriptor(book)", "\nfunction resolveCloudFolderContext(", "normalizeDescriptor");
const descriptorQuerySource = extractSource("function descriptorQuery(book)", "\nfunction remember(", "descriptorQuery");
const getBookSource = extractSource("async function getBook(bookOrId)", "\nasync function updateBook(", "getBook");
const updateBookSource = extractSource("async function updateBook(id, patch = {})", "\nasync function saveAnnotation(", "updateBook");

function createLibraryStoreHarness({ cachedBook, cacheApi }) {
  const api = async (path, options = {}) => {
    if (path.startsWith("/api/reading/state?")) return { state: { progress: { percent: 18, label: "閱讀中", index: 3 }, lastOpenedAt: 1000 } };
    if (path === "/api/reading/state" && options.method === "POST") return { state: JSON.parse(options.body).state };
    throw new Error("Unexpected library-store API request: " + path);
  };
  const cloudLibraryCache = {
    readCatalog: async () => [structuredClone(cachedBook)],
    getCacheScope: async () => "a".repeat(64),
    upsertCatalogBook: async (scope, book) => { cacheApi.upserted.push(structuredClone(book)); return true; }
  };
  const factory = new Function("api", "isLocalMacApp", "cloudLibraryCache", `
    const bookCache = new Map();
    const remember = book => { if (book && book.id) bookCache.set(String(book.id), book); return book; };
    ${normalizeDescriptorSource}
    ${resolverSource}
    ${descriptorQuerySource}
    ${getBookSource}
    ${updateBookSource}
    return { getBook, updateBook };
  `);
  return factory(api, () => false, cloudLibraryCache);
}

test("Reader getBook and progress upsert preserve cloudSource.files from the cached D1 catalog", async () => {
  const files = [
    { path: "/Books/漫畫/系列A/第01卷.cbz", name: "第01卷.cbz", format: "CBZ", size: 1024 },
    { path: "/Books/漫畫/系列A/第02卷.cbz", name: "第02卷.cbz", format: "CBZ", size: 2048 }
  ];
  const cachedBook = {
    id: "cloud:" + "b".repeat(64),
    title: "系列 A 第 01 卷", author: "作者", format: "CBZ",
    progress: { percent: 12, label: "閱讀中", index: 2 },
    cloudSource: {
      provider: "vps", library: "comics", rootPath: "/Books",
      path: "/Books/漫畫/系列A/第01卷.cbz", folderPath: "/Books/漫畫",
      folderTitle: "漫畫", profileId: "cached-profile", sourceId: "cached-source",
      files, futureSourceMetadata: { keep: true }
    }
  };
  const cacheApi = { upserted: [] };
  const store = createLibraryStoreHarness({ cachedBook, cacheApi });
  const descriptor = {
    id: cachedBook.id,
    cloudSource: {
      provider: "vps", library: "comics", rootPath: "/Books",
      path: "/Books/漫畫/系列A/第01卷.cbz",
      profileId: "cached-profile", sourceId: "cached-source"
    }
  };
  const loaded = await store.getBook(descriptor);
  assert.deepEqual(loaded.cloudSource.files, files, "getBook must retain the full folder-volume manifest");
  assert.deepEqual(loaded.cloudSource.futureSourceMetadata, { keep: true }, "other source metadata must survive reconstruction");
  assert.equal(loaded.cloudSource.folderPath, "/Books/漫畫", "the verified folder context remains authoritative");
  const updated = await store.updateBook(cachedBook.id, {
    progress: { percent: 24, label: "閱讀中", index: 8 }, lastOpenedAt: 2000
  });
  assert.deepEqual(updated.cloudSource.files, files, "progress updates must not discard the volume manifest");
  assert.equal(cacheApi.upserted.length, 1, "the updated book is written to the persistent catalog");
  assert.deepEqual(cacheApi.upserted[0].cloudSource.files, files, "the actual catalog upsert must keep cloudSource.files");
  assert.deepEqual(cacheApi.upserted[0].cloudSource.futureSourceMetadata, { keep: true });
});

const bookshelfUi = readFileSync(new URL("../../pages/assets/library.js", import.meta.url), "utf8");
const folderVolumeTitleStart = bookshelfUi.indexOf("function folderVolumeTitle(volume)");
const folderVolumeTitleEnd = bookshelfUi.indexOf("\\nfunction folderVolumeAuthor(", folderVolumeTitleStart);
assert.ok(folderVolumeTitleStart >= 0 && folderVolumeTitleEnd > folderVolumeTitleStart,
  "folder volume title formatter is present");
const folderVolumeTitleSource = bookshelfUi.slice(folderVolumeTitleStart, folderVolumeTitleEnd);
const folderVolumeTitle = new Function("getBookShelf",
  folderVolumeTitleSource + "\\nreturn folderVolumeTitle;"
)(book => book?.format === "CBZ" || book?.shelf === "comics" ? "comics" : "books");
test("PDF volume titles remove the .pdf extension inside folder cards", () => {
  assert.equal(folderVolumeTitle({
    fileName: "新编日语 第1册.pdf",
    format: "PDF",
    title: "01 推理小說",
    folderTitle: "01 推理小說"
  }), "新编日语 第1册");
});
