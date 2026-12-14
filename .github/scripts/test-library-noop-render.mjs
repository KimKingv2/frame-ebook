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

const signatureSource = extractFunction("catalogRenderSignature", "\nfunction applyCatalogUpdate(");
const updateSource = extractFunction("applyCatalogUpdate", "\nfunction bookshelfCountSummary(");

function createUpdater(initialBooks = []) {
  const state = { books: initialBooks };
  let renderCount = 0;
  const updater = new Function("state", "render", "let hasRenderedCatalog = false;\n" + signatureSource + "\n" + updateSource +
    "\nreturn applyCatalogUpdate;")(state, () => { renderCount++; });
  return {
    state,
    apply: books => updater(books),
    renderCount: () => renderCount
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

test("a real catalog or reading-progress change still refreshes the visible shelf", () => {
  const harness = createUpdater();
  assert.equal(harness.apply([{ id: "book-a", progress: { percent: 10 }, cloudCoverHash: "cover-a" }]), true);
  assert.equal(harness.apply([{ id: "book-a", progress: { percent: 30 }, cloudCoverHash: "cover-a" }]), true);
  assert.equal(harness.renderCount(), 2, "a changed reading position is rendered");
  assert.equal(harness.apply([
    { id: "book-a", progress: { percent: 30 }, cloudCoverHash: "cover-a" },
    { id: "book-b", progress: { percent: 0 } }
  ]), true);
  assert.equal(harness.renderCount(), 3, "a newly indexed book is rendered");
  assert.equal(harness.apply([{ id: "book-a", progress: { percent: 30 }, cloudCoverHash: "cover-b" }]), true);
  assert.equal(harness.renderCount(), 4, "a changed cover is rendered");
});

test("both direct refresh and background cache events use the no-op render guard", () => {
  const refreshStart = source.indexOf("async function refresh()");
  const refreshEnd = source.indexOf("\nasync function showBookDetails(", refreshStart);
  assert.ok(refreshStart >= 0 && refreshEnd > refreshStart, "refresh function exists");
  assert.match(source.slice(refreshStart, refreshEnd), /applyCatalogUpdate\(books\)/);

  const eventStart = source.indexOf('window.addEventListener("frame-cloud-library-cache-updated"');
  const eventEnd = source.indexOf('window.addEventListener("frame-cloud-library-cache-refresh-error"', eventStart);
  assert.ok(eventStart >= 0 && eventEnd > eventStart, "background catalog event handler exists");
  const handler = source.slice(eventStart, eventEnd);
  assert.match(handler, /applyCatalogUpdate\(\[\]\)/);
  assert.match(handler, /applyCatalogUpdate\(cached\)/);
  assert.doesNotMatch(handler, /\brender\(/, "event handler must not bypass the render guard");
});
