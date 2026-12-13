import assert from "node:assert/strict";
import test from "node:test";
import { createReaderRestorePlan } from "../../pages/assets/reader-progress.js";

test("uses saved section index for fixed-layout comic EPUBs", () => {
  const plan = createReaderRestorePlan(
    { cfi: "epubcfi(/6/2)", index: 17 },
    { isFixedLayout: true, sectionCount: 80, resolveNavigation: () => ({ index: 1 }) }
  );
  assert.deepEqual(plan, { cfi: null, index: 17, mode: "index" });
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
