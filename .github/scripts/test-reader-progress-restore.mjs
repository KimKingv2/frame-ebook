import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createReaderRestorePlan, flattenTOC } from "../../pages/assets/reader-progress.js";

const fixedLayoutSource = readFileSync(
  new URL("../../pages/vendor/foliate-js/fixed-layout.js", import.meta.url),
  "utf8"
);
const viewSource = readFileSync(
  new URL("../../pages/vendor/foliate-js/view.js", import.meta.url),
  "utf8"
);
const readerSource = readFileSync(
  new URL("../../pages/assets/epub-lab-comics-20261112.js", import.meta.url),
  "utf8"
);

test("flattens nested Foliate TOC entries in parent-first document order", () => {
  const nested = [
    { label: "Part 1", subitems: [
      { label: "Chapter 1" },
      { label: "Chapter 2", subitems: [{ label: "Section 2.1" }] }
    ] },
    { label: "Part 2" }
  ];
  assert.deepEqual(
    flattenTOC(nested).map(item => item.label),
    ["Part 1", "Chapter 1", "Chapter 2", "Section 2.1", "Part 2"]
  );
});

test("accepts compatible children arrays and safely ignores invalid or cyclic TOC entries", () => {
  const cyclic = { label: "Cycle" };
  cyclic.children = [cyclic, null, "invalid", { label: "Child" }];
  assert.deepEqual(
    flattenTOC([null, "invalid", cyclic, { label: "Other", children: [{ label: "Nested" }] }])
      .map(item => item.label),
    ["Cycle", "Child", "Other", "Nested"]
  );
});

test("Reader chapter progress uses the shared TOC helper without making it a load-time failure", () => {
  assert.ok(
    readerSource.includes("readerProgressHelpers = restoreHelper;"),
    "the imported progress helper is assigned before initial navigation"
  );
  assert.ok(
    readerSource.includes("readerProgressHelpers.flattenTOC(book.toc || [])"),
    "chapter progress uses the exported flatten helper"
  );
  assert.ok(
    readerSource.includes("if (!readerProgressHelpers || typeof readerProgressHelpers.flattenTOC !== 'function') return null;"),
    "missing optional TOC support safely skips chapter progress"
  );
});

test("Foliate outer page background follows the current Reader theme", () => {
  assert.ok(readerSource.includes("function applyFoliatePageTheme(theme)"));
  assert.ok(readerSource.includes("applyFoliatePageTheme(THEMES[appearance.theme] || THEMES.sepia);"),
    "the palette is applied before first navigation");
  const paginatorSource = readFileSync(
    new URL("../../pages/vendor/foliate-js/paginator.js", import.meta.url),
    "utf8"
  );
  assert.ok(
    paginatorSource.includes("'var(--frame-reader-page-background, ' + background + ')'"),
    "the outer paginator surface inherits the theme and retains the EPUB background as fallback"
  );
});

test("uses saved section index for fixed-layout comic EPUBs", () => {
  const plan = createReaderRestorePlan(
    { cfi: "epubcfi(/6/2)", index: 17 },
    { isFixedLayout: true, sectionCount: 80, resolveNavigation: () => ({ index: 1 }) }
  );
  assert.deepEqual(plan, { cfi: null, index: 17, mode: "index" });
});

test("restores legacy fixed-layout position from a valid saved CFI when index is absent", () => {
  const plan = createReaderRestorePlan(
    { cfi: "epubcfi(/6/36)" },
    { isFixedLayout: true, sectionCount: 80, resolveNavigation: () => ({ index: 17 }) }
  );
  assert.deepEqual(plan, { cfi: null, index: 17, mode: "index" });
});

test("does not treat an unresolved fixed-layout CFI as section zero", () => {
  const plan = createReaderRestorePlan(
    { cfi: "epubcfi(broken)" },
    { isFixedLayout: true, sectionCount: 80, resolveNavigation: () => null }
  );
  assert.deepEqual(plan, { cfi: null, index: null, mode: "start" });
});

test("prefers a valid CFI when it points to the saved section", () => {
  const plan = createReaderRestorePlan(
    { cfi: "epubcfi(/6/36)", index: 17 },
    { sectionCount: 80, resolveNavigation: () => ({ index: 17 }) }
  );
  assert.deepEqual(plan, { cfi: "epubcfi(/6/36)", index: 17, mode: "cfi" });
});

test("falls back to the saved index when a CFI is invalid", () => {
  const plan = createReaderRestorePlan(
    { cfi: "epubcfi(broken)", index: 23 },
    { sectionCount: 80, resolveNavigation: () => null }
  );
  assert.deepEqual(plan, { cfi: null, index: 23, mode: "index" });
});

test("falls back to the saved index when CFI and index disagree", () => {
  const plan = createReaderRestorePlan(
    { cfi: "epubcfi(/6/4)", index: 23 },
    { sectionCount: 80, resolveNavigation: () => ({ index: 1 }) }
  );
  assert.deepEqual(plan, { cfi: null, index: 23, mode: "index" });
});

test("clamps a stale section index to the last available section", () => {
  const plan = createReaderRestorePlan(
    { index: 99 },
    { sectionCount: 12 }
  );
  assert.deepEqual(plan, { cfi: null, index: 11, mode: "index" });
});

test("starts at the beginning when no saved position can be resolved", () => {
  const plan = createReaderRestorePlan(
    { cfi: "not-a-cfi", index: null },
    { sectionCount: 0, resolveNavigation: () => null }
  );
  assert.deepEqual(plan, { cfi: null, index: null, mode: "start" });
});


test("same-spread restore selects the requested page side and emits the relocated index", () => {
  const start = fixedLayoutSource.indexOf("async goToSpread(index, side, reason)");
  const end = fixedLayoutSource.indexOf("    async select(target)", start);
  assert.ok(start >= 0 && end > start, "FixedLayout.goToSpread method is present");
  const method = fixedLayoutSource.slice(start, end);
  assert.ok(method.includes("this.#side = side ?? this.#side"), "same-spread navigation updates the active page side");
  assert.ok(method.includes("this.#render(this.#side)"), "same-spread navigation renders the selected side");
  assert.ok(method.includes("this.#reportLocation(reason)"), "same-spread navigation publishes the restored section index");
});

 
test("keeps the section index in the normalized relocation event", () => {
  const start = viewSource.indexOf("#onRelocate({ reason, range, index, fraction, size })");
  const end = viewSource.indexOf("    #onLoad(", start);
  assert.ok(start >= 0 && end > start, "Foliate relocation method is present");
  const method = viewSource.slice(start, end);
  assert.ok(
    method.includes("this.lastLocation = { ...progress, index, sectionFraction: fraction,"),
    "the section index survives normalization so the reader can persist it to D1"
  );
});


test("opens a saved section as the first navigation instead of showing the start page first", () => {
  const navigationLog = readerSource.indexOf("[FRAME Reader] First layout navigation started:");
  const start = readerSource.indexOf("      if (restoreCfi) {", navigationLog);
  const end = readerSource.indexOf("    } catch (navigationError)", start);
  assert.ok(navigationLog >= 0 && start > navigationLog && end > start, "initial navigation block is present");
  const navigation = readerSource.slice(start, end);
  const savedIndexStart = navigation.indexOf("} else if (restorePageIndex !== null && parsedBook.sections?.length) {");
  const startFallback = navigation.indexOf("} else {", savedIndexStart);
  assert.ok(savedIndexStart >= 0 && startFallback > savedIndexStart, "saved section index has its own initial-navigation branch");
  const savedIndexBranch = navigation.slice(savedIndexStart, startFallback);
  assert.ok(savedIndexBranch.includes("await view.goTo(Math.min(restorePageIndex, parsedBook.sections.length - 1))"),
    "the saved section is the first rendered destination");
  assert.ok(!savedIndexBranch.includes("view.init({ showTextStart: true })"),
    "the start page is not opened before the saved section");
  assert.ok(navigation.slice(startFallback).includes("await view.init({ showTextStart: true })"),
    "books without a saved position still open at the normal start page");
});

test("does not switch comic flow mode before the initial saved-page navigation", () => {
  const restorePlan = readerSource.indexOf("Saved reading position restore plan:");
  const setupStart = readerSource.indexOf("    if (view.isFixedLayout) {", restorePlan);
  const setupEnd = readerSource.indexOf("    var locationMessage", setupStart);
  assert.ok(restorePlan >= 0 && setupStart > restorePlan && setupEnd > setupStart, "fixed-layout setup block is present");
  const setup = readerSource.slice(setupStart, setupEnd);
  assert.ok(!setup.includes("view.renderer.setFlow("), "flow mode must not trigger a premature render at section zero");
  const appearanceStart = readerSource.indexOf("function applyAppearance()");
  const appearanceEnd = readerSource.indexOf("function setAppearance(", appearanceStart);
  assert.ok(appearanceStart >= 0 && appearanceEnd > appearanceStart, "appearance application block is present");
  assert.ok(readerSource.slice(appearanceStart, appearanceEnd).includes("activeRenderer.setFlow(appearance.comicReadingMode)"),
    "the saved flow mode is applied after the initial location has been opened");
});


const paginatorSource = readFileSync(
  new URL("../../pages/vendor/foliate-js/paginator.js", import.meta.url),
  "utf8"
);
const readerHtmlSource = readFileSync(
  new URL("../../pages/epub-lab/index.html", import.meta.url),
  "utf8"
);
const readerTypographyCss = readFileSync(
  new URL("../../pages/assets/flutter-reader-parity.css", import.meta.url),
  "utf8"
);
const serviceWorkerSource = readFileSync(
  new URL("../../pages/service-worker.js", import.meta.url),
  "utf8"
);
const headersSource = readFileSync(
  new URL("../../pages/_headers", import.meta.url),
  "utf8"
);

test("waits for EPUB document fonts before the chapter's first visible layout", () => {
  const loadStart = paginatorSource.indexOf("async load(src, afterLoad, beforeRender)");
  const handlerStart = paginatorSource.indexOf("const onLoad = async () =>", loadStart);
  const layoutTriggerAt = paginatorSource.indexOf("doc.body.getBoundingClientRect()", handlerStart);
  const readyAt = paginatorSource.indexOf("await doc.fonts.ready", handlerStart);
  const renderAt = paginatorSource.indexOf("this.render(layout)", handlerStart);
  assert.ok(loadStart >= 0 && handlerStart > loadStart, "the EPUB section loader uses an async load event handler");
  assert.ok(layoutTriggerAt > handlerStart && readyAt > layoutTriggerAt && renderAt > readyAt, "chapter layout triggers font loading, then fonts settle before the first page is rendered");
  assert.ok(paginatorSource.includes("if (settled) return"), "a timed-out or superseded load cannot render after settlement");
});

test("preloads the bundled Reader font and avoids a visible swap", () => {
  const preloadAt = readerHtmlSource.indexOf('rel="preload" href="/assets/fonts/NotoSansTC-VF.ttf?v=20261216-font-persistent-cache-r1"');
  const typographyAt = readerHtmlSource.indexOf("flutter-reader-parity.css?v=20261216-font-persistent-cache-r1");
  assert.ok(preloadAt >= 0 && typographyAt > preloadAt, "the bundled font is preloaded before its stylesheet is applied");
  assert.ok(readerTypographyCss.includes("font-display: block;") && !readerTypographyCss.includes("font-display: swap;"), "the Reader chrome does not immediately paint a fallback face and swap later");
  assert.ok(readerHtmlSource.includes("epub-lab-comics-20261112.js?v=20261217-pdf-highlight-vertical-bounds-r1"), "the Reader entry module is cache-busted");
  assert.ok(serviceWorkerSource.includes('CACHE_VERSION = "20261217-pdf-highlight-vertical-bounds-r1"') && serviceWorkerSource.includes("/vendor/foliate-js/paginator.js?v=20261216-font-first-render-r1"), "the Service Worker refreshes the updated typography renderer");
});


test("keeps the bundled Reader font in a stable local cache across Service Worker upgrades", () => {
  assert.ok(serviceWorkerSource.includes('const FONT_CACHE = "frame-reader-fonts-v1"'), "the font cache name is stable and independent from the versioned PWA asset cache");
  assert.ok(serviceWorkerSource.includes('const CORE_FONTS = ["/assets/fonts/NotoSansTC-VF.ttf?v=20261216-font-persistent-cache-r1"]'), "the font file URL is explicitly versioned");
  const precacheStart = serviceWorkerSource.indexOf("async function precachePersistentFont(path)");
  const precacheEnd = serviceWorkerSource.indexOf("async function handlePersistentFontAsset(request)", precacheStart);
  const precache = serviceWorkerSource.slice(precacheStart, precacheEnd);
  assert.ok(precache.includes("await cache.match(request)") && precache.indexOf("await cache.match(request)") < precache.indexOf("await fetch(request)"), "service worker installation reuses the existing font instead of downloading it again");
  const handlerStart = serviceWorkerSource.indexOf("async function handlePersistentFontAsset(request)");
  const handlerEnd = serviceWorkerSource.indexOf("async function trimAssetCache", handlerStart);
  const handler = serviceWorkerSource.slice(handlerStart, handlerEnd);
  assert.ok(handler.indexOf("await cache.match(request)") < handler.indexOf("await fetch(request)"), "runtime font requests are cache-first");
  assert.ok(serviceWorkerSource.includes("url.pathname === FONT_PATH") && serviceWorkerSource.includes("CORE_FONTS.map(precachePersistentFont)"), "font requests and install-time precaching use the dedicated cache");
  assert.ok(headersSource.includes("/assets/fonts/NotoSansTC-VF.ttf") && headersSource.includes("Cache-Control: public, max-age=31536000, immutable"), "browser and Android WebView HTTP caches keep the versioned font for one year");
  assert.ok(readerHtmlSource.includes("NotoSansTC-VF.ttf?v=20261216-font-persistent-cache-r1") && readerTypographyCss.includes("NotoSansTC-VF.ttf?v=20261216-font-persistent-cache-r1"), "HTML preload and CSS font URL always point at the same immutable font version");
});
