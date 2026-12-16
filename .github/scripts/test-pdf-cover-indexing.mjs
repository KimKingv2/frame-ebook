import assert from "node:assert/strict";
import fs from "node:fs";

const cloudLibrary = fs.readFileSync("pages/assets/cloud-library.js", "utf8");
const cloudHtml = fs.readFileSync("pages/cloud/index.html", "utf8");
const serviceWorker = fs.readFileSync("pages/service-worker.js", "utf8");
const workflow = fs.readFileSync(".github/workflows/pwa-ci.yml", "utf8");

function makePdfFixture() {
  const stream = "BT /F1 18 Tf 72 720 Td (FRAME PDF cover thumbnail fixture) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + new TextEncoder().encode(stream).length + " >>\\nstream\\n" + stream + "\\nendstream"
  ];
  let body = "%PDF-1.4\\n";
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(new TextEncoder().encode(body).length);
    body += (i + 1) + " 0 obj\\n" + objects[i] + "\\nendobj\\n";
  }
  const xrefOffset = new TextEncoder().encode(body).length;
  body += "xref\\n0 " + (objects.length + 1) + "\\n";
  body += "0000000000 65535 f \\n";
  for (const offset of offsets.slice(1)) body += String(offset).padStart(10, "0") + " 00000 n \\n";
  body += "trailer\\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\\n";
  body += "startxref\\n" + xrefOffset + "\\n%%EOF";
  return body;
}

const fixture = makePdfFixture();
const fixtureBytes = new TextEncoder().encode(fixture);
const xrefOffset = Number(fixture.split("startxref\\n")[1].split("\\n")[0]);
assert.equal(new TextDecoder().decode(fixtureBytes.slice(xrefOffset, xrefOffset + 4)), "xref",
  "generated fixture xref points to the cross-reference table");

const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
const loadingTask = pdfjs.getDocument({
  data: fixtureBytes,
  useSystemFonts: true,
  isEvalSupported: false
});
const pdf = await loadingTask.promise;
try {
  assert.equal(pdf.numPages, 1, "PDF.js parses the PDF cover fixture");
  const page = await pdf.getPage(1);
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(1, 512 / Math.max(baseViewport.width, baseViewport.height));
  const viewport = page.getViewport({ scale });
  assert.ok(viewport.width <= 512.01 && viewport.height <= 512.01,
    "cover rendering scales the first page to a bounded thumbnail canvas");
  const text = await page.getTextContent();
  assert.match(text.items.map(item => item.str || "").join(" "), /FRAME PDF cover thumbnail fixture/,
    "PDF.js extracts content from the first page");
  page.cleanup();
} finally {
  await loadingTask.destroy();
}

assert.ok(cloudLibrary.includes("async function extractPdfCover("),
  "Cloud Manager has a dedicated PDF first-page cover extractor");
assert.ok(cloudLibrary.includes('String(item.format||"").toUpperCase()==="PDF"'),
  "cover dispatch selects the PDF path by indexed format");
const coverFunctionStart = cloudLibrary.indexOf("async function extractCloudCover(");
const pdfDispatch = cloudLibrary.indexOf("return extractPdfCover(item,onEvent);", coverFunctionStart);
const zipFallback = cloudLibrary.indexOf("const zip=new ZipReader(rangeReader", coverFunctionStart);
assert.ok(pdfDispatch >= 0 && zipFallback > pdfDispatch,
  "PDF files branch to PDF.js before the ZIP reader is constructed");
assert.ok(cloudLibrary.includes("PDFDataRangeTransport") &&
  cloudLibrary.includes("rangeChunkSize:256*1024") &&
  cloudLibrary.includes("disableStream:true") &&
  cloudLibrary.includes("disableAutoFetch:true"),
  "PDF cover extraction uses bounded on-demand HTTP Range reads");
assert.ok(cloudLibrary.includes('page.render({canvasContext:context,viewport,background:"#ffffff"})') &&
  cloudLibrary.includes('canvas.toBlob(resolve,"image/webp",0.84)'),
  "PDF cover is rendered from the first page into a thumbnail image");
assert.ok(cloudLibrary.includes("findEpubCover") && cloudLibrary.includes("findCbzCover"),
  "EPUB and CBZ keep their existing ZIP-based cover extraction paths");
assert.ok(cloudLibrary.includes('targetLibrary==="books"?"EPUB／PDF":"EPUB／CBZ"'),
  "scan log declares PDF as a supported electronic-book format");
assert.ok(cloudHtml.includes("cloud-library.js?v=20261216-pdf-cover-r1") &&
  serviceWorker.includes("/assets/cloud-library.js?v=20261216-pdf-cover-r1"),
  "Cloud Manager and Service Worker load the same updated cover extractor");
assert.ok(workflow.includes(".github/scripts/test-pdf-cover-indexing.mjs"),
  "PWA CI includes the PDF cover fixture test");
process.stdout.write("PDF cover indexing tests passed, including the pinned PDF.js fixture parser.\\n");
