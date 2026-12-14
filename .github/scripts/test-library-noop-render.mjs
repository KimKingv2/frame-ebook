import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../../pages/assets/library.js", import.meta.url), "utf8");

function extractFunction(name, nextMarker) {
  const start = source.indexOf("function " + name + "(");
  const end = source.indexOf(nextMarker, start);
  assert.ok(start >= 0 && end > start, name + " source is present");
  return source.slice(start, end).trim();
}

const signatureSource = extractFunction("catalogRenderSignature", "\nfunction catalogStructureSignature(");
const structureSource = extractFunction("catalogStructureSignature", "\nfunction applyCatalogUpdate(");
const updateSource = extractFunction("applyCatalogUpdate", "\nfunction bookshelfCountSummary(");

function createUpdater(initialBooks = []) {
  const state = { books: initialBooks };
  let renderCount = 0;
  let progressPatchCount = 0;
  const updater = new Function("state", "render", "patchProgress",
    "let hasRenderedCatalog = false;\n" + signatureSource + "\n" + structureSource +
    "\nfunction patchCatalogProgress() { patchProgress(); return true; }\n" + updateSource +
    "\nreturn applyCatalogUpdate;")(
      state, () => { renderCount++; }, () => { progressPatchCount++; }
    );
  return {
    state,
    apply: books => updater(books),
    renderCount: () => renderCount,
    progressPatchCount: () => progressPatchCount
  };
}

test("the first empty catalog still renders the real empty-shelf state", () => {
  const harness = createUpdater();
  assert.equal(harness.apply([]), true);
  assert.equal(harness.renderCount(), 1);
  assert.equal(harness.apply([]), false);
  assert.equal(harness.renderCount(), 1);
});

test("an identical catalog does not rebuild the shelf when object keys or book order differ", () => {
  const first = [
    { id: "book-b", title: "B", progress: { percent: 20, label: "閱讀中" }, cloudSource: { path: "/b", library: "Books" } },
    { id: "book-a", title: "A", progress: { percent: 0 }, cloudCoverHash: "abc" }
  ];
  const second = [
    { cloudCoverHash: "abc", progress: { percent: 0 }, title: "A", id: "book-a" },
    { cloudSource: { library: "Books", path: "/b" }, progress: { label: "閱讀中", percent: 20 }, title: "B", id: "book-b" }
  ];
  const harness = createUpdater();
  assert.equal(harness.apply(first), true);
  assert.equal(harness.apply(second), false);
  assert.equal(harness.renderCount(), 1);
  assert.strictEqual(harness.state.books, second, "the freshest data reference is retained even when rendering is skipped");
});

test("reading progress and last-opened time update existing cards without rebuilding the whole shelf", () => {
  const harness = createUpdater();
  const initial = [{ id: "book-a", progress: { percent: 10 }, lastOpenedAt: 100, cloudCoverHash: "cover-a" }];
  assert.equal(harness.apply(initial), true);
  const progressed = [{ id: "book-a", progress: { percent: 30, label: "閱讀中" }, lastOpenedAt: 200, cloudCoverHash: "cover-a" }];
  assert.equal(harness.apply(progressed), true);
  assert.equal(harness.renderCount(), 1, "progress-only changes preserve the existing shelf DOM");
  assert.equal(harness.progressPatchCount(), 1, "visible progress and recent-order updates are patched in place");
  assert.strictEqual(harness.state.books, progressed, "the freshest progress data is retained");

  assert.equal(harness.apply([
    ...progressed,
    { id: "book-b", progress: { percent: 0 } }
  ]), true);
  assert.equal(harness.renderCount(), 2, "a newly indexed book still triggers a structural render");
  assert.equal(harness.apply([{ ...progressed[0], cloudCoverHash: "cover-b" }]), true);
  assert.equal(harness.renderCount(), 3, "a changed cover still triggers a structural render");
});

test("both direct refresh and background cache events use the no-op render guard", () => {
  const refreshStart = source.indexOf("function refresh()");
  const refreshEnd = source.indexOf("\nasync function showBookDetails(", refreshStart);
  assert.ok(refreshStart >= 0 && refreshEnd > refreshStart, "refresh function exists");
  assert.match(source.slice(refreshStart, refreshEnd), /applyCatalogUpdate\(books\)/);
  assert.match(source, /window\.addEventListener\("pageshow", event =>\s*\{\s*if \(event\.persisted\) void refresh\(\);/);
  assert.match(source, /catalogRefreshPromise/, "focus and pageshow refreshes are deduplicated");

  const eventStart = source.indexOf('window.addEventListener("frame-cloud-library-cache-updated"');
  const eventEnd = source.indexOf('window.addEventListener("frame-cloud-library-cache-refresh-error"', eventStart);
  assert.ok(eventStart >= 0 && eventEnd > eventStart, "background catalog event handler exists");
  const handler = source.slice(eventStart, eventEnd);
  assert.match(handler, /applyCatalogUpdate\(\[\]\)/);
  assert.match(handler, /applyCatalogUpdate\(cached\)/);
  assert.doesNotMatch(handler, /\brender\(/, "event handler must not bypass the render guard");
});


test("returning from Reader reuses the previous shelf history entry and flushes final progress first", async () => {
  const bootstrap = readFileSync(new URL("../../pages/assets/epub-lab-bootstrap.js", import.meta.url), "utf8");
  const reader = readFileSync(new URL("../../pages/assets/epub-lab-comics-20261112.js", import.meta.url), "utf8");
  const readerHtml = readFileSync(new URL("../../pages/epub-lab/index.html", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../../pages/service-worker.js", import.meta.url), "utf8");
  assert.match(bootstrap, /new URL\(document\.referrer\)/);
  assert.match(bootstrap, /referrer\.pathname === "\/"/);
  assert.match(bootstrap, /window\.FRAME_READER_FLUSH_BEFORE_RETURN/);
  assert.match(bootstrap, /\.finally\(\(\) => history\.back\(\)\)/);
  assert.match(reader, /window\.FRAME_READER_FLUSH_BEFORE_RETURN = flushLibraryProgress/);
  assert.match(readerHtml, /epub-lab-bootstrap\.js\?v=20261214-return-home-r1/);
  assert.match(worker, /CACHE_VERSION = "20261214-bilingual-search-r1"/);
  assert.match(worker, /epub-lab-bootstrap\.js\?v=20261214-return-home-r1/);
  assert.match(reader, /var progressFlushPromise = null/);
  assert.match(reader, /await progressFlushPromise/);
  assert.match(reader, /return flushLibraryProgress\(\)/);
});

test("progress-only shelf updates retain existing card nodes and avoid redundant DOM moves", () => {
  const syncCards = extractFunction("syncProgressCards", "\nfunction folderGroupKey(");
  assert.match(syncCards, /grid\.insertBefore\(card, current\)/);
  assert.doesNotMatch(syncCards, /replaceChildren|grid\.appendChild/);
  assert.match(source, /function patchCatalogProgress\(\)/);
  assert.match(source, /catalogStructureSignature\(state\.books\)/);
});


test("folder volume cards reserve two title lines and align actions across each grid row", () => {
  const bookshelfCss = readFileSync(new URL("../../pages/assets/site.css", import.meta.url), "utf8");
  const libraryHtml = readFileSync(new URL("../../pages/index.html", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../../pages/service-worker.js", import.meta.url), "utf8");

  assert.ok(bookshelfCss.includes(".folder-books-grid {\n  grid-template-columns: repeat(auto-fill, minmax(142px, 1fr));\n  align-items: stretch;"), "folder-volume grid stretches cards to a shared row height");
  assert.ok(bookshelfCss.includes(".folder-books-grid .library-book-meta {\n  box-sizing: border-box;\n  min-height: 70px;"), "volume metadata reserves a consistent title and metadata area");
  assert.ok(bookshelfCss.includes(".folder-books-grid .library-book-meta h3 {\n  display: -webkit-box;\n  overflow: hidden;\n  min-height: 2.9em;") && bookshelfCss.includes("-webkit-line-clamp: 2;"), "book titles keep a reserved two-line slot");
  assert.ok(bookshelfCss.includes(".folder-books-grid .library-card-actions {\n  margin-top: auto;\n  padding-top: 8px;"), "card actions align at the bottom of the grid row");
  assert.ok(libraryHtml.includes("site.css?v=20261214-folder-card-alignment-r1"), "homepage links to the aligned bookshelf stylesheet");
  assert.ok(worker.includes("/assets/site.css?v=20261214-folder-card-alignment-r1"), "Service Worker precaches the aligned bookshelf stylesheet");
  assert.match(worker, /CACHE_VERSION = "20261214-bilingual-search-r1"/);
});


test("folder volume cards keep cover navigation but omit the redundant continue-reading action", () => {
  const cardStart = source.indexOf("function createCard(");
  const cardEnd = source.indexOf("function updateCardProgress(", cardStart);
  assert.ok(cardStart >= 0 && cardEnd > cardStart, "createCard source is present");
  const cardSource = source.slice(cardStart, cardEnd);

  assert.ok(cardSource.includes("open.appendChild(makeCover(book, compact))"), "the cover remains the reader-opening surface");
  assert.ok(cardSource.includes('if (book._isFolderVolume) {\n      actions.appendChild(utilityActions);\n    } else {\n      actions.append(continueLink, utilityActions);\n    }'), "folder volumes render only utility actions, while other standalone cards retain their continue button");
  assert.ok(cardSource.includes('details.textContent = "作品資訊"'), "folder volumes retain the details action");
  assert.ok(cardSource.includes('removeBook.textContent = "刪除書籍"'), "folder volumes retain the delete action");
});
test("folder-volume action change is delivered through the versioned homepage script and Service Worker", () => {
  const libraryHtml = readFileSync(new URL("../../pages/index.html", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../../pages/service-worker.js", import.meta.url), "utf8");
  assert.ok(libraryHtml.includes("library.js?v=20261214-bilingual-search-r1"), "homepage loads the updated library module");
  assert.ok(worker.includes("/assets/library.js?v=20261214-bilingual-search-r1"), "Service Worker precaches the updated library module");
  assert.match(worker, /CACHE_VERSION = "20261214-bilingual-search-r1"/);
});

test("作品資訊 action uses the premium violet utility-button treatment", () => {
  const stylesheet = readFileSync(new URL("../../pages/assets/site.css", import.meta.url), "utf8");
  const buttonStart = stylesheet.indexOf(".library-details-button {");
  const buttonEnd = stylesheet.indexOf(".library-delete-button {", buttonStart);
  assert.ok(buttonStart >= 0 && buttonEnd > buttonStart, "the details button has a dedicated style block");
  const buttonStyle = stylesheet.slice(buttonStart, buttonEnd);
  assert.match(buttonStyle, /border-color:\\s*rgba\\(173,145,225/);
  assert.match(buttonStyle, /linear-gradient\\(135deg/);
  assert.match(buttonStyle, /box-shadow:inset/);
  assert.match(buttonStyle, /::before/);
  assert.match(buttonStyle, /:hover/);
  const homepage = readFileSync(new URL("../../pages/index.html", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../../pages/service-worker.js", import.meta.url), "utf8");
  assert.ok(homepage.includes("site.css?v=20261214-details-button-r1"), "homepage loads the polished button stylesheet");
  assert.ok(worker.includes("/assets/site.css?v=20261214-details-button-r1") && worker.includes('CACHE_VERSION = "20261214-details-button-r1"'), "Service Worker precaches the new stylesheet version");
});
