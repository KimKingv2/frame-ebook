import assert from "node:assert/strict";
import fs from "node:fs";
import { buildPdfSearchMatches, normalizePdfSearchText, fetchPdfRangeWithRetry, sanitizePdfExternalLink, normalizePdfLinkAnnotation, getPdfSpreadPages, findPdfVirtualRow, getPdfVirtualRowRange, createPdfAnnotationAnchor, parsePdfAnnotationAnchor, buildPdfTextItemLineIndices, trimPdfTrailingWhitespaceCandidates, mergePdfSelectionClientRects, adjustPdfAnnotationRectangleForGlyph, mapPdfRectangleToViewport, getPdfTextLayerScaleFactor, summarizePdfTextContent, summarizePdfOperatorList, findPdfAnnotationAtPoint, buildPdfAnnotationRenderPlan } from "../../pages/assets/pdf-reader.js";

const pdfReader = fs.readFileSync("pages/assets/pdf-reader.js", "utf8");
const reader = fs.readFileSync("pages/assets/epub-lab-comics-20261112.js", "utf8");
const readerCss = fs.readFileSync("pages/assets/epub-lab.css", "utf8");
const readerHtml = fs.readFileSync("pages/epub-lab/index.html", "utf8");
const worker = fs.readFileSync("pages/service-worker.js", "utf8");
const annotationsApi = fs.readFileSync("functions/api/reading/annotations.js", "utf8");
const cloudBookSource = fs.readFileSync("pages/assets/cloud-book-source.js", "utf8");
const localOpenListSource = fs.readFileSync("pages/assets/local-openlist.js", "utf8");

function makePdfFixture() {
  const stream = "BT /F1 18 Tf 72 720 Td (FRAME Reader searchable PDF fixture) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Annots [6 0 R 7 0 R 8 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + new TextEncoder().encode(stream).length + " >>\nstream\n" + stream + "\nendstream",
    "<< /Type /Annot /Subtype /Link /Rect [72 700 280 724] /Border [0 0 0] /A << /S /URI /URI (https://example.com/frame-reader) >> >>",
    "<< /Type /Annot /Subtype /Link /Rect [72 660 280 684] /Border [0 0 0] /Dest [3 0 R /Fit] >>",
    "<< /Type /Annot /Subtype /Link /Rect [72 620 280 644] /Border [0 0 0] /A << /S /URI /URI (javascript:alert%281%29) >> >>"
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(new TextEncoder().encode(body).length);
    body += (i + 1) + " 0 obj\n" + objects[i] + "\nendobj\n";
  }
  const xrefOffset = new TextEncoder().encode(body).length;
  body += "xref\n0 " + (objects.length + 1) + "\n";
  body += "0000000000 65535 f \n";
  for (const offset of offsets.slice(1)) body += String(offset).padStart(10, "0") + " 00000 n \n";
  body += "trailer\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\n";
  body += "startxref\n" + xrefOffset + "\n%%EOF";
  return body;
}
const textSummary = summarizePdfTextContent([
  { str: "日本語", fontName: "g_d0_f1", hasEOL: true },
  { str: "□�", fontName: "g_d0_f2", hasEOL: false },
  { str: "", fontName: "g_d0_f2", hasEOL: false },
  { type: "beginMarkedContent" }
]);
assert.deepEqual(textSummary, {
  sourceItemCount: 4,
  textItemCount: 3,
  characterCount: 5,
  emptyStringCount: 1,
  replacementCharacterCount: 1,
  squareGlyphCount: 1,
  lineBreakCount: 1,
  fontRefCount: 2,
  fontRefs: ["g_d0_f1", "g_d0_f2"]
}, "PDF diagnostics summarize text and font references without copying the extracted text.");
assert.ok(!JSON.stringify(textSummary).includes("日本語") && !JSON.stringify(textSummary).includes("□"),
  "PDF text diagnostics never include actual page text.");

const imageOperatorSummary = summarizePdfOperatorList({
  fnArray: [1, 2, 3, 1],
  argsArray: [["private-image-id"], [], [], []]
}, {
  paintImageXObject: 1,
  paintJpegXObject: 2,
  showText: 3
});
assert.deepEqual(imageOperatorSummary, {
  operatorCount: 4,
  imageOperatorCount: 3,
  imageOperatorCounts: { paintImageXObject: 2, paintJpegXObject: 1 }
}, "PDF diagnostics count image painting operators without exposing their arguments or image data.");
assert.ok(!JSON.stringify(imageOperatorSummary).includes("private-image-id"),
  "PDF image diagnostics omit operator arguments and image resource identifiers.");


const cjkSearch = buildPdfSearchMatches([
  { str: "第一章 日", hasEOL: false },
  { str: "本語の検索", hasEOL: true },
  { str: "第二行", hasEOL: false }
], "日本語の検索");
assert.equal(cjkSearch.totalMatches, 1, "PDF search matches CJK phrases spanning text items");
assert.deepEqual(cjkSearch.matches[0].segments, [
  { itemIndex: 0, startOffset: 4, endOffset: 5 },
  { itemIndex: 1, startOffset: 0, endOffset: 5 }
], "PDF search maps a cross-item match back to exact TextLayer offsets");

const foldedSearch = buildPdfSearchMatches([
  { str: "ＦＲＡＭＥ", hasEOL: false },
  { str: " Reader searchable PDF", hasEOL: false },
  { str: "fixture", hasEOL: false }
], "frame reader");
assert.equal(foldedSearch.totalMatches, 1, "PDF search normalizes case, whitespace and full-width forms");
assert.deepEqual(foldedSearch.matches[0].segments, [
  { itemIndex: 0, startOffset: 0, endOffset: 5 },
  { itemIndex: 1, startOffset: 0, endOffset: 7 }
], "PDF search preserves source offsets after NFKC normalization");

const lineBreakSearch = buildPdfSearchMatches([
  { str: "hello", hasEOL: true },
  { str: "world hello", hasEOL: false }
], "hello world");
assert.equal(lineBreakSearch.totalMatches, 1, "PDF search phrases can span a PDF.js line break");

const repeatedSearch = buildPdfSearchMatches([{ str: "cat cat cat", hasEOL: false }], "cat", 2);
assert.equal(repeatedSearch.totalMatches, 3, "PDF search counts occurrences rather than matching pages");
assert.equal(repeatedSearch.matches.length, 2, "PDF search caps stored result details");
assert.equal(repeatedSearch.truncated, true, "PDF search identifies truncated result lists");
assert.equal(normalizePdfSearchText(" ＦＲＡＭＥ　Reader ").text, "framereader",
  "PDF search folds compatibility text and ignores whitespace");
assert.equal(buildPdfSearchMatches([{ str: "日本語", hasEOL: false }], "不存在").totalMatches, 0,
  "PDF search handles queries with no match");

assert.equal(sanitizePdfExternalLink("https://example.com/path?q=reader"), "https://example.com/path?q=reader",
  "PDF external links allow HTTPS URLs");
assert.equal(sanitizePdfExternalLink("http://example.com/reader"), "http://example.com/reader",
  "PDF external links allow HTTP URLs");
assert.equal(sanitizePdfExternalLink("mailto:reader@example.com?subject=FRAME"), "mailto:reader@example.com?subject=FRAME",
  "PDF external links allow mailto URLs");
for (const blocked of ["javascript:alert(1)", "data:text/html,hello", "file:///etc/passwd",
  "//example.com/path", "https://user:password@example.com/", "https://example.com/%0d%0aInjected:yes"]) {
  assert.equal(sanitizePdfExternalLink(blocked), "", "unsafe or unsupported PDF URI is rejected: " + blocked);
}
assert.equal(normalizePdfLinkAnnotation({ subtype:"Link", rect:[10,20,30,40],
  url:"https://example.com", title:"Reader documentation" }).kind, "external",
  "PDF Link annotation normalizes a safe external URI and viewport rectangle");
assert.deepEqual(normalizePdfLinkAnnotation({ subtype:"Link", rect:[30,40,10,20], dest:"chapter-2" }),
  { kind:"internal", destination:"chapter-2", rect:[10,20,30,40], label:"" },
  "PDF Link annotation normalizes named internal destinations and reversed rectangle bounds");
assert.equal(normalizePdfLinkAnnotation({ subtype:"Link", rect:[0,0,0,20], url:"https://example.com" }), null,
  "PDF Link annotation rejects zero-area rectangles");
assert.equal(normalizePdfLinkAnnotation({ subtype:"Widget", rect:[0,0,10,10], url:"https://example.com" }), null,
  "PDF link layer ignores form widgets and non-Link annotation types");

const fixture = makePdfFixture();
const fixtureBytes = new TextEncoder().encode(fixture);
const xrefOffset = Number(fixture.split("startxref\n")[1].split("\n")[0]);
assert.ok(fixture.startsWith("%PDF-1.4"), "fixture contains a valid PDF header");
assert.equal(new TextDecoder().decode(fixtureBytes.slice(xrefOffset, xrefOffset + 4)), "xref", "fixture xref offset resolves to the cross-reference table");
assert.ok(fixture.includes("/Count 1"), "fixture declares one page");
assert.ok(fixture.includes("FRAME Reader searchable PDF fixture"), "fixture includes extractable text");
assert.ok(fixture.includes("/Root 1 0 R"), "fixture trailer points to its catalog");

// Exercise the actual pinned PDF.js parser against the generated fixture. This
// parser smoke test complements the static integration checks; browser canvas
// and selectable TextLayer interaction still require device/browser E2E.
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
const loadingTask = pdfjs.getDocument({
  data: fixtureBytes,
  useSystemFonts: true,
  isEvalSupported: false
});
const parsedDocument = await loadingTask.promise;
try {
  assert.equal(parsedDocument.numPages, 1, "PDF.js parses the fixture page count");
  const parsedPage = await parsedDocument.getPage(1);
  const rotatedViewport = parsedPage.getViewport({ scale: 1, rotation: 90 });
  const mappedPdfRect = mapPdfRectangleToViewport(rotatedViewport, [72, 700, 280, 724]);
  assert.ok(Array.isArray(mappedPdfRect) && mappedPdfRect.length === 4 &&
    mappedPdfRect.every(Number.isFinite) && mappedPdfRect[2] > mappedPdfRect[0] &&
    mappedPdfRect[3] > mappedPdfRect[1],
    "PDF annotations map rectangles through a real rotated PDF.js PageViewport");
  const pointOnlyViewport = { convertToViewportPoint: (x, y) => [y, -x] };
  assert.deepEqual(mapPdfRectangleToViewport(pointOnlyViewport, [1, 2, 3, 4]), [2, -3, 4, -1],
    "PDF annotation rendering supports PageViewport implementations with point conversion only");
  const parsedAnnotations = await parsedPage.getAnnotations({ intent: "display" });
  const parsedExternal = parsedAnnotations.find(item => item.subtype === "Link" && item.url);
  assert.ok(parsedExternal, "PDF.js extracts the external Link annotation from the PDF fixture");
  assert.equal(normalizePdfLinkAnnotation(parsedExternal)?.href, "https://example.com/frame-reader",
    "the real PDF.js external annotation is normalized through the strict URI allowlist");
  const parsedInternal = parsedAnnotations.find(item => item.subtype === "Link" && item.dest);
  assert.ok(parsedInternal, "PDF.js extracts the explicit internal destination from the PDF fixture");
  const normalizedInternal = normalizePdfLinkAnnotation(parsedInternal);
  assert.equal(normalizedInternal?.kind, "internal", "the real PDF.js internal Link annotation is accepted");
  assert.equal(await parsedDocument.getPageIndex(normalizedInternal.destination[0]), 0,
    "the internal PDF destination resolves to the correct zero-based page index");
  const parsedUnsafe = parsedAnnotations.find(item => item.subtype === "Link" &&
    /^javascript:/i.test(String(item.unsafeUrl || item.url || "")));
  assert.ok(!parsedUnsafe || !sanitizePdfExternalLink(parsedUnsafe.unsafeUrl || parsedUnsafe.url),
    "PDF.js unsafe JavaScript URI annotations are never accepted as external links");
  const parsedText = await parsedPage.getTextContent();
  assert.match(parsedText.items.map(item => item.str || "").join(" "), /FRAME Reader searchable PDF fixture/,
    "PDF.js extracts searchable text from the fixture");
  parsedPage.cleanup();
} finally {
  await loadingTask.destroy();
}


const pdfAnchor=createPdfAnnotationAnchor(3,[0,0,612,792],[[72,700,280,724],[72,670,210,694]]);
assert.ok(pdfAnchor.startsWith("frame-pdf:ann1:"),"PDF annotations use a versioned page-coordinate anchor");
assert.deepEqual(parsePdfAnnotationAnchor(pdfAnchor),{pageNumber:3,rectangles:[[1176,8838,4575,9141],[1176,8460,3431,8763]]},
  "PDF annotation rectangles normalize to PDF page coordinate space");
assert.equal(parsePdfAnnotationAnchor("frame-pdf:ann1:{broken"),null,"malformed anchors are rejected");
assert.equal(parsePdfAnnotationAnchor("frame-pdf:ann1:"+JSON.stringify({p:0,r:[[0,0,1,1]]})),null,
  "anchors reject invalid page numbers");

const lineMap=buildPdfTextItemLineIndices([
  {str:"日本語",hasEOL:false},
  {str:"と中文",hasEOL:true},
  {type:"beginMarkedContent",id:"mc-1"},
  {str:"",hasEOL:true},
  {str:"次の行",hasEOL:false},
  {str:"の続き",hasEOL:true},
  {str:"三行目",hasEOL:false}
]);
assert.deepEqual(lineMap,[0,0,1,2,2,3],
  "PDF.js hasEOL maps ordinary and empty text items to TextLayer line indices while ignoring marked-content records");

const whitespaceCandidates=trimPdfTrailingWhitespaceCandidates([
  {lineIndex:0,startOffset:0,endOffset:3,value:"日本語"},
  {lineIndex:0,startOffset:0,endOffset:1,value:" "},
  {lineIndex:1,startOffset:0,endOffset:4,value:"句読点 "},
  {lineIndex:1,startOffset:0,endOffset:1,value:"　"},
  {lineIndex:2,startOffset:0,endOffset:3,value:"one"},
  {lineIndex:2,startOffset:0,endOffset:1,value:" "},
  {lineIndex:2,startOffset:0,endOffset:3,value:"two"}
]);
assert.deepEqual(whitespaceCandidates.map(item=>[item.lineIndex,item.value,item.endOffset]),[
  [0,"日本語",3],
  [1,"句読点 ",3],
  [2,"one",3],
  [2," ",1],
  [2,"two",3]
],"PDF annotations remove trailing whitespace-only TextLayer items and trim a final text span without removing spaces between selected words");
assert.ok(!pdfReader.includes('path.setAttribute("stroke-linecap","round")') &&
  pdfReader.includes('appendStrokePath(plan.underlineSegments,pdfAnnotationColors.underline,2,"frame-pdf-annotation-stroke is-underline","butt")'),
  "PDF underline SVG paths use butt caps so the painted right endpoint does not extend beyond the saved geometry");

const fragmentedFiveLines=[];
for(let row=0;row<5;row++){
  for(let fragment=0;fragment<18;fragment++){
    const left=20+fragment*9;
    fragmentedFiveLines.push({
      left,top:30+row*24,right:left+8,bottom:48+row*24,lineIndex:row
    });
  }
}
const mergedFiveLines=mergePdfSelectionClientRects(fragmentedFiveLines);
assert.equal(mergedFiveLines.length,5,"five selected PDF lines made from many text fragments merge into five complete line rectangles");
assert.deepEqual(mergedFiveLines.map(rect=>[rect[0],rect[1],rect[2],rect[3]]),[
  [20,30,181,48],[20,54,181,72],[20,78,181,96],[20,102,181,120],[20,126,181,144]
],"merged multiline selection preserves the first and last fragments of all five lines");
const twoColumnRects=mergePdfSelectionClientRects([
  {left:10,top:10,right:55,bottom:28,lineIndex:0},{left:55.5,top:10,right:95,bottom:28,lineIndex:0},
  {left:220,top:10,right:260,bottom:28,lineIndex:0},{left:260.5,top:10,right:300,bottom:28,lineIndex:0}
]);
assert.equal(twoColumnRects.length,2,"selection merging does not bridge distant text columns on the same baseline");

const variableFontBaseline=mergePdfSelectionClientRects([
  {left:10,top:4,right:60,bottom:40,lineIndex:0},
  {left:62,top:15,right:80,bottom:40,lineIndex:0}
]);
assert.equal(variableFontBaseline.length,1,
  "different text sizes on the same baseline still merge into one visual line");
assert.deepEqual(variableFontBaseline[0],[10,4,80,40],
  "same-baseline fragments preserve their actual outer edges");

const overlappingAdjacentLines=mergePdfSelectionClientRects([
  {left:10,top:0,right:100,bottom:48,lineIndex:0},
  {left:10,top:24,right:60,bottom:72,lineIndex:1},
  {left:110,top:24,right:130,bottom:48,lineIndex:0},
  {left:65,top:48,right:150,bottom:72,lineIndex:1}
]);
assert.equal(overlappingAdjacentLines.length,2,
  "adjacent PDF lines with overlapping boxes but different baselines remain separate");
assert.deepEqual(overlappingAdjacentLines,[
  [10,0,130,48],[10,24,150,72]
],"one line's right edge cannot stretch the neighboring line");

assert.deepEqual(adjustPdfAnnotationRectangleForGlyph(
  {left:10,top:20,right:30,bottom:60},"highlight"),
  {left:10,top:22.4,right:30,bottom:56},
  "PDF highlight geometry is shifted slightly down and restores lower glyph coverage");
assert.deepEqual(adjustPdfAnnotationRectangleForGlyph(
  {left:0,top:0,right:100,bottom:20},"highlight"),
  {left:0,top:1.2,right:100,bottom:18},
  "PDF highlight uses proportional top and bottom insets on shorter text boxes");
assert.deepEqual(adjustPdfAnnotationRectangleForGlyph(
  {left:10,top:20,right:30,bottom:60},"underline"),
  {left:10,top:20,right:30,bottom:50.8},
  "PDF underline geometry moves above the text-layer box bottom");
assert.deepEqual(adjustPdfAnnotationRectangleForGlyph(
  {left:10,top:20,right:30,bottom:60},"note"),
  {left:10,top:20,right:30,bottom:60},
  "PDF note anchors retain their original position");
assert.ok(pdfReader.includes("buildPdfTextItemLineIndices(textContent.items)") &&
  pdfReader.includes("textLayer.textDivs") &&
  pdfReader.includes("textLayer.textContentItemsStr") &&
  pdfReader.includes("range.intersectsNode(textNode)") &&
  pdfReader.includes("adjustPdfAnnotationRectangleForGlyph(mappedRectangle,renderKind)") &&
  !pdfReader.includes("baselineTolerance"),
  "PDF selection fragments are captured per TextLayer span and grouped by PDF.js hasEOL line identity instead of heuristic baselines");

const manyRectangles=Array.from({length:60},(_,i)=>[10,10+i*10,80,18+i*10]);
const manyRectAnchor=createPdfAnnotationAnchor(2,[0,0,100,700],manyRectangles);
assert.equal(parsePdfAnnotationAnchor(manyRectAnchor)?.rectangles.length,60,
  "PDF annotation anchors preserve more than 48 valid line rectangles instead of silently truncating");
assert.equal(createPdfAnnotationAnchor(2,[0,0,100,1400],Array.from({length:129},(_,i)=>[10,10+i*10,80,18+i*10])),"",
  "PDF annotation anchor rejects an unsafe rectangle count instead of saving a partial annotation");


const sameColorOverlapPlan = buildPdfAnnotationRenderPlan([
  { type:"highlight", color:"yellow", createdAt:1, rectangles:[
    {left:0,top:0,right:40,bottom:20}, {left:20,top:0,right:60,bottom:20}
  ] }
]);
const sameColorRects = sameColorOverlapPlan.fills.flatMap(group => group.rectangles);
const sameColorArea = sameColorRects.reduce((sum,rect)=>sum+(rect.right-rect.left)*(rect.bottom-rect.top),0);
assert.equal(sameColorArea,1200,"overlapping rectangles from one PDF selection are painted as a geometric union");
for(let i=0;i<sameColorRects.length;i++)for(let j=i+1;j<sameColorRects.length;j++){
  const a=sameColorRects[i],b=sameColorRects[j];
  assert.ok(Math.min(a.right,b.right)<=Math.max(a.left,b.left) ||
    Math.min(a.bottom,b.bottom)<=Math.max(a.top,b.top),
    "PDF fill regions from one visual layer do not overlap");
}
const priorityPlan = buildPdfAnnotationRenderPlan([
  { type:"highlight", color:"yellow", createdAt:1, rectangles:[{left:0,top:0,right:40,bottom:20}] },
  { type:"highlight", color:"violet", createdAt:2, rectangles:[{left:20,top:0,right:60,bottom:20}] }
]);
const priorityAreas = Object.fromEntries(priorityPlan.fills.map(group => [
  group.color,group.rectangles.reduce((sum,rect)=>sum+(rect.right-rect.left)*(rect.bottom-rect.top),0)
]));
assert.equal(priorityAreas.violet,800,"newer overlapping PDF highlight keeps its own color");
assert.equal(priorityAreas.yellow,400,"older PDF highlight is clipped to the uncovered area");
const underlinePlan = buildPdfAnnotationRenderPlan([
  { type:"highlight", color:"underline", createdAt:1, rectangles:[
    {left:0,top:0,right:20,bottom:10},{left:10,top:0,right:30,bottom:10}
  ] }
]);
assert.deepEqual(underlinePlan.underlineSegments,[{left:0,right:30,y:10}],
  "overlapping PDF underline segments are merged into one stroke");

assert.equal(getPdfTextLayerScaleFactor({scale:1.25,userUnit:2}),2.5,
  "PDF.js TextLayer uses viewport scale multiplied by PDF userUnit");
assert.equal(getPdfTextLayerScaleFactor({scale:1.25}),1.25,
  "PDF.js TextLayer defaults userUnit to one when absent");
assert.equal(getPdfTextLayerScaleFactor({scale:0,userUnit:2}),0,
  "PDF.js TextLayer rejects invalid viewport scales");
assert.ok(readerCss.includes("--text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));") &&
  readerCss.includes("font-size: calc(var(--text-scale-factor) * var(--font-height));") &&
  readerCss.includes("transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));") &&
  readerCss.includes(".frame-pdf-text-layer .markedContent") &&
  readerCss.includes("display: contents;"),
  "Reader includes the PDF.js 6.x TextLayer font sizing, horizontal scaling, rotation and marked-content layout rules");
assert.ok(pdfReader.includes('textLayerContainer.style.setProperty("--total-scale-factor", String(textLayerScaleFactor))') &&
  pdfReader.includes('textLayerContainer.style.setProperty("--scale-round-x", "1px")') &&
  pdfReader.includes('textLayerContainer.style.setProperty("--scale-round-y", "1px")'),
  "PDF.js TextLayer receives the page-specific scale and CSS rounding variables without depending on the standalone PDF viewer");
assert.ok(reader.includes(`pdf-reader.js?v=20261218-pdf-range-recovery-r1`) &&
  worker.includes(`CACHE_VERSION = "20261218-pdf-range-recovery-r1"`),
  "PDF TextLayer geometry changes invalidate both the module URL and PWA asset cache");

const renderStart = pdfReader.indexOf("async function renderPageSlot(");
const renderEnd = pdfReader.indexOf("function closestPdfPageSlot", renderStart);
const renderSource = pdfReader.slice(renderStart, renderEnd);
assert.ok(renderSource.includes("const linkPromise = renderPdfLinks(slot, page, viewport, generation)") &&
  !renderSource.includes("await renderPdfLinks(") &&
  renderSource.indexOf('slot.dataset.rendered = "true"') < renderSource.indexOf("const linkPromise = renderPdfLinks("),
  "optional PDF link annotations cannot block the page's rendered state or page-turn completion");
assert.ok(pdfReader.includes("PDF_RANGE_REQUEST_TIMEOUT_MS = 30000") &&
  pdfReader.includes("PDF_RANGE_MAX_ATTEMPTS = 2") &&
  pdfReader.includes("fetchPdfRangeWithRetry") &&
  pdfReader.includes("rangeRetryCount"),
  "PDF Range reads have a bounded timeout, one automatic retry and diagnostic retry count");
assert.ok(cloudBookSource.includes("signal: options.signal") &&
  localOpenListSource.includes("signal: options.signal || undefined"),
  "PDF Range cancellation is forwarded into server and Local OpenList fetches");

assert.ok(pdfReader.includes("new pdfjs.TextLayer("), "PDF pages render a selectable text layer");
assert.ok(pdfReader.includes("useWasm: true") && pdfReader.includes("useWorkerFetch: true") &&
  pdfReader.includes('wasmUrl: PDFJS_BASE + "wasm/"') &&
  pdfReader.includes('iccUrl: PDFJS_BASE + "iccs/"'),
  "PDF.js can load OpenJPEG/JBIG2/ICC decoder resources from the same-origin pinned asset proxy");
assert.ok(pdfReader.includes("useSystemFonts: true") &&
  pdfReader.includes('cMapUrl: PDFJS_BASE + "cmaps/"') &&
  pdfReader.includes('standardFontDataUrl: PDFJS_BASE + "standard_fonts/"'),
  "PDF text rendering has explicit system-font fallback, CMaps and standard font resources");

assert.ok(pdfReader.includes("replace(/\\s+/g"), "PDF selected-text quotes normalize whitespace");
assert.ok(pdfReader.includes("mergePdfSelectionClientRects") && !pdfReader.includes("range.getClientRects()).slice(0,48)"), "PDF multiline selection merges text fragments before coordinate persistence without first-48 truncation");
assert.ok(pdfReader.includes("textContentSource: textContent"), "TextLayer uses the PDF.js 6.x textContentSource API");
assert.ok(pdfReader.includes("async function buildSearchResults("), "PDF full-text search scans text page by page");
assert.ok(pdfReader.includes("pageNumber <= pdf.numPages"), "full-text search traverses the document");
assert.ok(pdfReader.includes("page.cleanup()"), "search releases extracted page resources");
assert.ok(pdfReader.includes("async function collectOutline(") && pdfReader.includes("pdf.getOutline()"), "PDF outline reads the embedded navigation tree");
assert.ok(pdfReader.includes('pageInput.type = "number"'), "PDF supports direct page-number entry");
assert.ok(pdfReader.includes('searchInput.type = "search"'), "PDF exposes full-document search");
assert.ok(pdfReader.includes("disableAutoFetch: true"), "PDF loading remains range-driven and on-demand");
assert.ok(pdfReader.includes('fitMode = ["width", "page", "height"]') &&
  pdfReader.includes("getPageRotation(page)") &&
  pdfReader.includes("pageWrap.clientHeight"),
  "PDF supports width, page and height fit modes using rotated viewport dimensions");
assert.ok(pdfReader.includes("rotationButton.addEventListener") &&
  pdfReader.includes("rotation = (rotation + 90) % 360") &&
  pdfReader.includes("onSettingsChange"),
  "PDF rotation advances in 90-degree steps and exposes per-book setting updates");
assert.ok(reader.includes("initialFit: appearance.pdfFit") &&
  reader.includes("initialRotation: appearance.pdfRotation") &&
  reader.includes("appearance.pdfFit = String(settings.pdfFit)") &&
  reader.includes("appearance.pdfRotation = String(settings.pdfRotation)"),
  "PDF fit and rotation restore from and persist to per-book Reader appearance");
const stateApi = fs.readFileSync("functions/api/reading/state.js", "utf8");
assert.ok(stateApi.includes('"pdfFit"') && stateApi.includes('"pdfRotation"') &&
  stateApi.includes('["width", "page", "height"]') &&
  stateApi.includes('["0", "90", "180", "270"]'),
  "D1 Reader state accepts only supported PDF fit and rotation values");

assert.ok(pdfReader.includes('flowMode = config.initialFlow === "scrolled"') &&
  pdfReader.includes('pageLayout = config.initialLayout === "double"') &&
  pdfReader.includes("getPdfVirtualRowRange(") &&
  pdfReader.includes("insertWindowRows(start, end)") &&
  pdfReader.includes("releasePageSlot") &&
  pdfReader.includes("canvas.width = 0"),
  "PDF continuous mode virtualizes a bounded window and releases off-screen Canvas/TextLayer resources");
assert.ok(pdfReader.includes("pageWrap.scrollTop = 0") && pdfReader.includes("getPdfSpreadPages(next, pdf.numPages, columns)") &&
  pdfReader.includes("reportCurrentPage(activeRow * columns + 1)") &&
  pdfReader.includes("canPrevious: spreadFirst > 1") &&
  pdfReader.includes("canNext: spreadLast < pdf.numPages"),
  "PDF single/double layouts and continuous scrolling report spread-aware reading position");
assert.ok(reader.includes("initialFlow: appearance.pdfFlow") &&
  reader.includes("initialLayout: appearance.pdfPageLayout") &&
  reader.includes('appearance.pdfFlow = String(settings.pdfFlow)') &&
  reader.includes('appearance.pdfPageLayout = String(settings.pdfPageLayout)'),
  "PDF flow and page layout preferences restore and persist per book");
assert.ok(reader.includes("typeof detail.canPrevious === 'boolean'"),
  "Reader controls honor double-page spread navigation boundaries");
assert.ok(stateApi.includes('"pdfFlow"') && stateApi.includes('"pdfPageLayout"') &&
  stateApi.includes('["paginated", "scrolled"]') &&
  stateApi.includes('["single", "double"]'),
  "D1 Reader state validates PDF flow and page layout values");

assert.deepEqual(getPdfSpreadPages(1, 5, 2), [1, 2], "double-page mode begins with pages 1 and 2");
assert.deepEqual(getPdfSpreadPages(2, 5, 2), [1, 2], "either page resolves to its containing spread");
assert.deepEqual(getPdfSpreadPages(5, 5, 2), [5], "an odd final page remains a single-page spread");
assert.deepEqual(getPdfSpreadPages(3, 5, 1), [3], "single-page mode keeps pages independent");
const rowOffsets = [0, 400, 820, 1240, 1660, 2080];
assert.equal(findPdfVirtualRow(rowOffsets, 0), 0, "virtual scrolling starts at the first row");
assert.equal(findPdfVirtualRow(rowOffsets, 419), 1, "virtual scrolling finds the row after the first boundary");
assert.equal(findPdfVirtualRow(rowOffsets, 9999), 4, "virtual scrolling clamps to the last row");
assert.deepEqual(getPdfVirtualRowRange(rowOffsets, 420, 400, 1), { start: 0, end: 3 },
  "virtual window includes visible rows plus one row of overscan");

assert.equal(findPdfAnnotationAtPoint([
  { id: "older", rect: { left: 10, top: 10, right: 60, bottom: 28 } },
  { id: "newer", rect: { left: 35, top: 10, right: 85, bottom: 28 } }
], 45, 18), "newer", "click hit-testing selects the topmost overlapping PDF annotation");
assert.equal(findPdfAnnotationAtPoint([
  { id: "ann-1", rect: { left: 10, top: 10, right: 60, bottom: 28 } }
], 100, 100), "", "click hit-testing ignores points outside PDF annotation rectangles");
assert.equal(findPdfAnnotationAtPoint([], 20, 20), "", "click hit-testing safely handles pages without annotations");
assert.ok(reader.includes("frame-pdf:")&&reader.includes("libraryStore.listAnnotations(pdfAnnotationBookId)"),"PDF annotations use the existing D1 store");
assert.ok(pdfReader.includes("convertToPdfPoint")&&pdfReader.includes("mapPdfRectangleToViewport(viewport,pdfRect)")&&pdfReader.includes("convertToViewportPoint")&&pdfReader.includes("setAnnotations(items)")&&pdfReader.includes("deleteAnnotation(id)"),
  "PDF annotations transform coordinates with PageViewport-compatible helpers and redraw through virtualized pages");
assert.ok(reader.includes("onTextSelection: capturePdfTextSelection")&&reader.includes("await pdfReader.addAnnotation(saved)")&&reader.includes("pdfReader.setAnnotations(activeAnnotations)"),
  "PDF selection, D1 persistence, restore and rendering are integrated");
assert.ok(reader.includes("sidebar.classList.toggle('mobile-pane-toc', pane === 'toc')") &&
  reader.includes("sidebar.classList.toggle('mobile-pane-notes', pane === 'notes')") &&
  reader.includes("sidebar.classList.toggle('mobile-pane-bookmarks', pane === 'bookmarks')"),
  "responsive Reader sidebar tabs switch the matching contents, notes and bookmarks panes");
assert.ok(reader.includes("function revealAnnotationManager()") &&
  reader.includes("sidebar.classList.add('mobile-pane-notes')") &&
  reader.includes("panel.hidden = false") &&
  reader.includes("workspace.classList.remove('reader-sidebar-collapsed')"),
  "annotation manager directly reveals the desktop/mobile sidebar notes pane without synthetic clicks");
assert.ok(reader.includes("if (annotations.length) revealAnnotationManager();") &&
  reader.includes("revealAnnotationManager();"),
  "new and restored annotations reveal the populated management list");
assert.ok(reader.includes("activeAnnotations.some(function (annotation) { return annotation.type !== 'bookmark'; })"),
  "restored saved annotations reveal the management pane when a book is reopened");
assert.ok(reader.includes("await store.deleteAnnotation(annotation.id, currentBookId)") &&
  reader.includes("await pdfReader.deleteAnnotation(annotation.id)"),
  "deleting an annotation removes the D1 record and its PDF overlay");
assert.ok(pdfReader.includes("findPdfAnnotationAtPoint") &&
  pdfReader.includes('stage.addEventListener("click"') &&
  pdfReader.includes("config.onAnnotationActivate") &&
  pdfReader.includes("box.dataset.annotationId=String(annotation.id||"),
  "clicking or tapping an existing PDF mark resolves its annotation identity from the visible rectangle");
assert.ok(reader.includes("onAnnotationActivate: function (detail)") &&
  reader.includes("showPdfAnnotationAction(detail)") &&
  reader.includes("deleteAnnotationRecord(annotation)"),
  "PDF body interaction opens a delete action and routes it through the existing D1 deletion path");
assert.ok(readerHtml.includes('id="pdf-annotation-action-delete"') &&
  readerHtml.includes('id="pdf-annotation-action-close"') &&
  readerCss.includes(".pdf-annotation-action[hidden] { display:none; }"),
  "the inline PDF annotation action is accessible and has an explicit cancel control");
assert.ok(reader.includes("toolbar.addEventListener('pointerup'")&&reader.includes("event.detail !== 0")&&reader.includes("activateSelectionButton(button)"),
  "annotation toolbar supports pointer activation and keyboard click activation");
assert.ok(reader.includes("pointerHandled")&&reader.includes("正在新增高亮並保存至雲端 D1"),
  "pointer-generated clicks are deduplicated and highlight actions show immediate save feedback");
assert.ok(readerCss.includes("z-index:10050 !important")&&readerCss.includes("pointer-events:auto !important"),
  "annotation toolbar remains above PDF layers and receives pointer input");

assert.ok(reader.includes("onOutline: function (entries)") && reader.includes("pdfReader.goTo(bookmarkTarget(bookmark))"), "PDF outline and bookmarks navigate within the Reader");
assert.ok(annotationsApi.includes('"bookmark"'), "PDF bookmarks reuse the existing cloud annotation endpoint");
assert.ok(readerCss.includes("frame-pdf-text-layer")&&readerCss.includes("frame-pdf-annotation-layer")&&readerCss.includes(".frame-pdf-annotation-rect.is-underline"),"PDF text and annotation layers have separate styles");
assert.ok(readerCss.includes(".frame-pdf-link-layer") && readerCss.includes("pointer-events:none;") &&
  readerCss.includes(".frame-pdf-link {") && readerCss.includes("pointer-events:auto;") &&
  readerCss.includes(".frame-pdf-link:focus-visible"),
  "PDF links use an accessible transparent overlay that does not block text selection outside link rectangles");
assert.ok(pdfReader.includes('page.getAnnotations({ intent: "display" })') &&
  pdfReader.includes("normalizePdfLinkAnnotation(raw)") &&
  pdfReader.includes("sanitizePdfExternalLink") &&
  pdfReader.includes("goToPage(targetPageNumber)") &&
  pdfReader.includes('anchor.rel = "noopener noreferrer"') &&
  pdfReader.includes('anchor.referrerPolicy = "no-referrer"'),
  "PDF native Link annotations render safe external anchors and navigate internal destinations without executing PDF actions");
assert.ok(pdfReader.includes("buildPdfAnnotationRenderPlan") && pdfReader.includes("frame-pdf-annotation-svg") && readerCss.includes(".frame-pdf-annotation-svg") && !readerCss.includes("mix-blend-mode:multiply"), "PDF marks render as non-overlapping SVG geometry without multiply stacking");
assert.ok(readerCss.includes('html[data-reader-format="pdf"] .reader-sidebar {'), "PDF outline and bookmarks retain the Reader sidebar");
assert.ok(!readerCss.includes('html[data-reader-format="pdf"] .reader-sidebar-annotations'), "PDF annotation list remains visible in the Reading Guide");
assert.ok(pdfReader.includes("buildPdfSearchMatches(") && pdfReader.includes("content.items, normalized,") && pdfReader.includes("renderPdfSearchHighlights(slot)") &&
  pdfReader.includes("getPdfTextSegmentClientRects") && pdfReader.includes("PDF_SEARCH_MAX_RESULTS"),
  "PDF search stores every hit, maps it to TextLayer offsets and highlights visible matches");
assert.ok(pdfReader.includes("summarizePdfTextContent") && pdfReader.includes("summarizePdfOperatorList") &&
  pdfReader.includes("getOperatorList()") && pdfReader.includes("getMetadata()") &&
  pdfReader.includes("rangeBytesReceived") && pdfReader.includes("diagnosticsButton") &&
  pdfReader.includes("pageDiagnostics"), "PDF Reader can copy a current-page diagnostic report with font, image, render, and Range summaries");
assert.ok(pdfReader.includes("不包含正文或原始 PDF") && pdfReader.includes("replacementCharacterCount") &&
  pdfReader.includes("imageOperatorCounts"), "PDF diagnostic export summarizes rendering signals without exporting book contents");
assert.ok(readerHtml.includes("epub-lab.css?v=20261218-pdf-link-annotations-r1"),"Reader HTML loads the annotation stylesheet");
assert.ok(readerHtml.includes("epub-lab-comics-20261112.js?v=20261218-pdf-range-recovery-r1") &&
  reader.includes("pdf-reader.js?v=20261218-pdf-range-recovery-r1") &&
  cloudBookSource.includes("local-openlist.js?v=20261218-pdf-range-recovery-r1") &&
  localOpenListSource.includes("local-openlist-range.js?v=20261218-pdf-range-recovery-r1") &&
  worker.includes("cloud-book-source.js?v=20261218-pdf-range-recovery-r1") &&
  worker.includes("local-openlist.js?v=20261218-pdf-range-recovery-r1") &&
  worker.includes("local-openlist-range.js?v=20261218-pdf-range-recovery-r1"),
  "the Reader entry, PDF engine and source Range chain load the same recovery build");
assert.ok(worker.includes('CACHE_VERSION = "20261218-pdf-range-recovery-r1"'), "Service Worker cache namespace is renewed");
assert.ok(worker.includes("pdf-reader.js?v=20261218-pdf-range-recovery-r1"),"Service Worker precaches the PDF fidelity module");
process.stdout.write("PDF reader enhancement regression checks passed.\n");
