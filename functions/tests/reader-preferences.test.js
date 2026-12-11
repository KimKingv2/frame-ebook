import assert from "node:assert/strict";
import test from "node:test";

import { validatePreference } from "../api/reading/preferences.js";

test("accepts browser-direct Local OpenList as an active Reader source", () => {
  assert.equal(validatePreference("activeProvider", "local"), "local");
});

test("continues to accept the three server-side Reader providers", () => {
  for (const provider of ["vps", "worker", "mobile"]) {
    assert.equal(validatePreference("activeProvider", provider), provider);
  }
});

test("rejects unknown Reader providers", () => {
  assert.throws(
    () => validatePreference("activeProvider", "unknown"),
    /書庫來源無效/
  );
});

test("preserves shared and provider-specific bookshelf roots", () => {
  const value = validatePreference("roots", {
    shared: {
      books: "/Books/",
      comics: "/Comics"
    },
    local: {
      books: "/Local Books"
    },
    vps: {
      comics: "/VPS Comics"
    },
    ignored: {
      books: "/Ignore Me"
    }
  });

  assert.deepEqual(value, {
    shared: {
      books: "/Books",
      comics: "/Comics"
    },
    local: {
      books: "/Local Books"
    },
    vps: {
      comics: "/VPS Comics"
    }
  });
});

test("rejects unsafe shared bookshelf root paths", () => {
  assert.throws(
    () => validatePreference("roots", { shared: { books: "/Books/../Private" } }),
    /書庫根目錄路徑無效/
  );
});
