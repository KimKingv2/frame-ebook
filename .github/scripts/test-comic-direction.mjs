import assert from "node:assert/strict";
import test from "node:test";
import { parseComicInfoMangaDirection } from "../../pages/vendor/foliate-js/comic-book.js";

function parserWith(value, { missing = false, invalid = false } = {}) {
  return class FakeDOMParser {
    parseFromString() {
      return {
        getElementsByTagName(name) {
          if (name === "parsererror") return invalid ? [{}] : [];
          if (name !== "*" || missing) return [];
          return [{ localName: "Manga", textContent: value }];
        }
      };
    }
  };
}

test("ComicInfo YesAndRightToLeft selects right-to-left page progression", () => {
  assert.equal(parseComicInfoMangaDirection("<ComicInfo/>", parserWith("YesAndRightToLeft")), "rtl");
});

test("ComicInfo No selects left-to-right page progression", () => {
  assert.equal(parseComicInfoMangaDirection("<ComicInfo/>", parserWith("No")), "ltr");
});

test("ComicInfo Yes does not invent a reading direction", () => {
  assert.equal(parseComicInfoMangaDirection("<ComicInfo/>", parserWith("Yes")), null);
});

test("missing Manga metadata keeps the existing default direction", () => {
  assert.equal(parseComicInfoMangaDirection("<ComicInfo/>", parserWith("", { missing: true })), null);
});

test("malformed ComicInfo metadata is ignored safely", () => {
  assert.equal(parseComicInfoMangaDirection("<ComicInfo/>", parserWith("", { invalid: true })), null);
});

test("empty input and unavailable XML parser do not fail comic loading", () => {
  assert.equal(parseComicInfoMangaDirection("", parserWith("No")), null);
  assert.equal(parseComicInfoMangaDirection("<ComicInfo/>", undefined), null);
});
