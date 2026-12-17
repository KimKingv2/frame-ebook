import assert from "node:assert/strict";
import fs from "node:fs";

const read = path => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("../../pages/index.html");
const css = read("../../pages/assets/site.css");
const worker = read("../../pages/service-worker.js");

assert.match(html, /<dialog id="book-dialog" class="book-dialog book-details-dialog">/);
assert.match(html, /<form id="detail-form" class="book-details-form" method="dialog">/);
for (const id of [
  "detail-heading", "detail-title", "detail-author", "detail-shelf", "detail-shelf-note",
  "detail-format", "detail-pages", "detail-size", "detail-added", "detail-progress",
  "detail-extra-metadata", "detail-reset-opf", "detail-bangumi-section", "detail-bangumi-query",
  "detail-bangumi-search", "detail-bangumi-status", "detail-bangumi-current", "detail-bangumi-results",
  "detail-file", "detail-volumes-section", "detail-volumes-heading", "detail-volume-list",
  "detail-link-open", "detail-link-target-wrap", "detail-link-target", "detail-link-status",
  "detail-link-candidates", "detail-open", "detail-cancel"
]) assert.ok(html.includes('id="' + id + '"'), "retains dialog control #" + id);

assert.ok(html.includes('class="dialog-edit-section"') &&
  html.includes('class="dialog-overview-section"') &&
  html.includes("dialog-identity-section"), "details are separated into clear content sections");
assert.match(
  html,
  /<header class="dialog-heading">[\s\S]*?<\/header>\s*<div class="book-details-body">[\s\S]*?<\/div>\s*<footer class="dialog-actions">/,
  "dialog actions are outside the scrollable body and remain at the card bottom"
);
assert.ok(css.includes(".book-details-dialog:not([open]) { display:none; }") && css.includes(".book-details-dialog[open] { display:flex; }"), "closed dialog remains hidden until opened");
const bodyRules = css.match(/\.book-details-body\s*\{([^}]*)\}/);
const actionRules = css.match(/\.book-details-dialog \.dialog-actions\s*\{([^}]*)\}/);
assert.ok(
  bodyRules && /overflow-y:\s*auto/.test(bodyRules[1]) &&
  actionRules && /position:\s*relative/.test(actionRules[1]) &&
  /flex:\s*0 0 auto/.test(actionRules[1]) &&
  !/position:\s*sticky/.test(actionRules[1]),
  "only the middle detail content scrolls; the action footer stays anchored in normal flow"
);
assert.ok(css.includes(".book-details-dialog {") &&
  css.includes(".dialog-eyebrow {") &&
  css.includes(".dialog-fields-grid {") &&
  css.includes(".book-details-dialog .dialog-metadata div") &&
  css.includes(".book-details-dialog .dialog-actions {") &&
  css.includes("@media(max-width:600px)"), "dialog has a responsive violet information design");
assert.ok(html.includes("site.css?v=20261216-book-details-footer-r1") &&
  worker.includes('CACHE_VERSION = "20261217-pdf-highlight-vertical-bounds-r1"') &&
  worker.includes("/assets/site.css?v=20261216-book-details-footer-r1"), "homepage and Service Worker cache versions match");

console.log("FRAME Reader book-details dialog tests passed.");
