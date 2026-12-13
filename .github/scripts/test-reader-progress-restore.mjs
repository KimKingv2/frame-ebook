import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createReaderRestorePlan } from "../../pages/assets/reader-progress.js";

const fixedLayoutSource = readFileSync(
  new URL("../../pages/vendor/foliate-js/fixed-layout.js", import.meta.url),
  "utf8"
);
const viewSource = readFileSync(
  new URL("../../pages/vendor/foliate-js/view.js", import.meta.url),
  "utf8"
);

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
