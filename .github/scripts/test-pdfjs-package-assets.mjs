import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { onRequestGet } from "../../functions/vendor/pdfjs/[[path]].js";

const packageRoot = path.resolve("node_modules/pdfjs-dist");
const packageJsonPath = path.join(packageRoot, "package.json");
assert.ok(fs.existsSync(packageJsonPath),
  "Install the pinned pdfjs-dist package before running the PDF.js asset inventory test.");

const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
const proxySource = fs.readFileSync("functions/vendor/pdfjs/[[path]].js", "utf8");
const pdfReaderSource = fs.readFileSync("pages/assets/pdf-reader.js", "utf8");
const workflowSource = fs.readFileSync(".github/workflows/pwa-ci.yml", "utf8");

const proxyVersion = proxySource.match(/const PDFJS_VERSION = "([^"]+)"/)?.[1];
const readerVersion = pdfReaderSource.match(/const PDFJS_BASE = "\/vendor\/pdfjs\/([^/]+)\//)?.[1];
const workflowVersions = [...workflowSource.matchAll(/npm install --no-save --package-lock=false --ignore-scripts pdfjs-dist@([0-9.]+)/g)]
  .map(match => match[1]);

assert.equal(packageJson.version, "6.5.438", "The installed PDF.js package version is pinned.");
assert.equal(proxyVersion, packageJson.version, "The asset proxy and installed PDF.js package use the same version.");
assert.equal(readerVersion, packageJson.version, "The Reader import URL and installed PDF.js package use the same version.");
assert.ok(workflowVersions.length > 0, "PWA CI installs the PDF.js package before its parser and asset tests.");
assert.ok(workflowVersions.every(version => version === packageJson.version),
  "Every PDF.js installation in PWA CI uses the same pinned version.");

function readAllowlist(name) {
  const match = proxySource.match(new RegExp(
    "const " + name + " = new Set\\(\\[([\\s\\S]*?)\\]\\);"
  ));
  assert.ok(match, "The proxy exports a readable " + name + " allowlist declaration.");
  return [...match[1].matchAll(/"([^"]+)"/g)].map(entry => entry[1]);
}

const exactFiles = readAllowlist("EXACT_FILES");
const decoderFiles = readAllowlist("IMAGE_DECODER_FILES");
const iccFiles = readAllowlist("ICC_FILES");
assert.deepEqual(exactFiles.slice().sort(), [
  "legacy/build/pdf.mjs",
  "legacy/build/pdf.worker.mjs"
], "The proxy exposes only the PDF.js main module and worker as exact build files.");

function packageFile(relativePath) {
  const resolved = path.resolve(packageRoot, relativePath);
  assert.ok(resolved.startsWith(packageRoot + path.sep), "Asset paths stay inside pdfjs-dist.");
  assert.ok(fs.existsSync(resolved), "Pinned PDF.js package includes " + relativePath);
  const stat = fs.statSync(resolved);
  assert.ok(stat.isFile() && stat.size > 0, "Pinned PDF.js asset is a non-empty file: " + relativePath);
  return fs.readFileSync(resolved);
}

const decoderBytes = new Map();
for (const relativePath of [...exactFiles, ...decoderFiles, ...iccFiles]) {
  decoderBytes.set(relativePath, packageFile(relativePath));
}

for (const relativePath of decoderFiles.filter(file => file.endsWith(".wasm"))) {
  assert.deepEqual(
    decoderBytes.get(relativePath).subarray(0, 4),
    Buffer.from([0x00, 0x61, 0x73, 0x6d]),
    relativePath + " has the WebAssembly binary signature."
  );
}
for (const relativePath of iccFiles) {
  assert.equal(
    decoderBytes.get(relativePath).subarray(36, 40).toString("ascii"),
    "acsp",
    relativePath + " has a valid ICC profile signature."
  );
}

const cmapDirectory = path.join(packageRoot, "cmaps");
const cmapFiles = fs.readdirSync(cmapDirectory, { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(".bcmap"))
  .map(entry => "cmaps/" + entry.name)
  .sort();
assert.ok(cmapFiles.length > 0, "The pinned package contains packed CMaps.");
for (const relativePath of cmapFiles) {
  assert.match(relativePath, /^cmaps\/[A-Za-z0-9._-]+\.bcmap$/,
    "Every bundled CMap matches the same-origin proxy allowlist.");
  decoderBytes.set(relativePath, packageFile(relativePath));
}

const standardFontDirectory = path.join(packageRoot, "standard_fonts");
const standardFontExtensions = /\.(?:pfb|ttf|otf|cff)$/;
const standardFontFiles = fs.readdirSync(standardFontDirectory, { withFileTypes: true })
  .filter(entry => entry.isFile() && standardFontExtensions.test(entry.name))
  .map(entry => "standard_fonts/" + entry.name)
  .sort();
assert.ok(standardFontFiles.length > 0, "The pinned package contains standard font resources.");
for (const relativePath of standardFontFiles) {
  assert.match(relativePath, /^standard_fonts\/[A-Za-z0-9._-]+\.(?:pfb|ttf|otf|cff)$/,
    "Every standard font matches the same-origin proxy allowlist.");
  decoderBytes.set(relativePath, packageFile(relativePath));
}

function expectedContentType(relativePath) {
  if (relativePath.endsWith(".mjs") || relativePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (relativePath.endsWith(".wasm")) return "application/wasm";
  if (/\.(?:bcmap|pfb|cff|icc)$/.test(relativePath)) return "application/octet-stream";
  if (relativePath.endsWith(".ttf")) return "font/ttf";
  if (relativePath.endsWith(".otf")) return "font/otf";
  return "application/octet-stream";
}

// Exercise the real same-origin Pages proxy against the actual bytes installed
// from the pinned npm package. Only the upstream network call is substituted;
// path validation, MIME mapping, response headers and body streaming run as-is.
const originalFetch = globalThis.fetch;
const requestedUpstreamPaths = [];
globalThis.fetch = async (url, options = {}) => {
  const upstreamUrl = new URL(String(url));
  const prefix = "/npm/pdfjs-dist@" + packageJson.version + "/";
  assert.equal(upstreamUrl.origin, "https://cdn.jsdelivr.net",
    "The proxy resolves assets only from its pinned CDN origin.");
  assert.ok(upstreamUrl.pathname.startsWith(prefix),
    "The proxy requests the pinned PDF.js package path.");
  const relativePath = upstreamUrl.pathname.slice(prefix.length);
  requestedUpstreamPaths.push(relativePath);
  const bytes = decoderBytes.get(relativePath) || packageFile(relativePath);
  assert.equal(options.method || "GET", "GET");
  return new Response(bytes, { status: 200 });
};

try {
  const origin = "https://frame-ebook.pages.dev";
  for (const [relativePath, expectedBytes] of decoderBytes) {
    const response = await onRequestGet({
      request: new Request(origin + "/vendor/pdfjs/" + packageJson.version + "/" + relativePath)
    });
    assert.equal(response.status, 200, relativePath + " is served by the actual Pages proxy.");
    assert.equal(response.headers.get("Content-Type"), expectedContentType(relativePath),
      relativePath + " receives the MIME type required by its format.");
    assert.equal(response.headers.get("Cache-Control"), "public, max-age=31536000, immutable",
      relativePath + " receives the pinned immutable cache policy.");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff",
      relativePath + " retains the no-sniff response policy.");
    const servedBytes = new Uint8Array(await response.arrayBuffer());
    assert.deepEqual(servedBytes, new Uint8Array(expectedBytes),
      relativePath + " is returned byte-for-byte by the same-origin proxy.");
  }
} finally {
  globalThis.fetch = originalFetch;
}

assert.equal(requestedUpstreamPaths.length, decoderBytes.size,
  "Every exact build, decoder, ICC, CMap and standard-font resource passed through the proxy.");
process.stdout.write(
  "PDF.js package asset integrity checks passed: " +
  exactFiles.length + " build files, " +
  decoderFiles.length + " decoder assets, " +
  iccFiles.length + " ICC profiles, " +
  cmapFiles.length + " CMaps, " +
  standardFontFiles.length + " standard fonts.\n"
);
