const PDFJS_BASE = "/vendor/pdfjs/6.5.438/";

const PDF_ANNOTATION_MAX_RECTANGLES = 128;
const PDF_SEARCH_MAX_RESULTS = 3000;
const PDF_LINK_MAX_PER_PAGE = 250;
const PDF_RANGE_REQUEST_TIMEOUT_MS = 30000;
const PDF_RANGE_MAX_ATTEMPTS = 2;
const PDF_RANGE_RETRY_DELAY_MS = 350;

function isRetryablePdfRangeError(error) {
  const status = Number(error && error.status);
  return error && (
    error.name === "TimeoutError" ||
    error.name === "TypeError" ||
    error.name === "NetworkError" ||
    status === 408 || status === 429 ||
    (status >= 500 && status <= 599)
  );
}

export async function fetchPdfRangeWithRetry(readRange, begin, end, options = {}) {
  if (typeof readRange !== "function") {
    throw new TypeError("PDF Range retry requires a readRange callback.");
  }
  const timeoutMs = Math.max(100, Math.trunc(Number(options.timeoutMs) || PDF_RANGE_REQUEST_TIMEOUT_MS));
  const maxAttempts = Math.max(1, Math.min(3,
    Math.trunc(Number(options.maxAttempts) || PDF_RANGE_MAX_ATTEMPTS)));
  const retryDelayMs = Math.max(0, Math.min(5000,
    Math.trunc(Number(options.retryDelayMs) ?? PDF_RANGE_RETRY_DELAY_MS)));
  const parentSignal = options.signal || null;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (parentSignal && parentSignal.aborted) {
      const cancelled = new Error("PDF Range 請求已取消。");
      cancelled.name = "AbortError";
      throw cancelled;
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timeoutId = 0;
    let parentAbortHandler = null;
    const races = [
      Promise.resolve().then(() =>
        readRange(begin, end, { signal: controller ? controller.signal : parentSignal })
      )
    ];

    if (parentSignal) {
      races.push(new Promise((_, reject) => {
        parentAbortHandler = () => {
          try { controller && controller.abort(); } catch (_) {}
          const error = new Error("PDF Range 請求已取消。");
          error.name = "AbortError";
          reject(error);
        };
        parentSignal.addEventListener("abort", parentAbortHandler, { once: true });
        if (parentSignal.aborted) parentAbortHandler();
      }));
    }

    races.push(new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        const error = new Error("PDF Range 請求等待超過 " +
          Math.round(timeoutMs / 1000) + " 秒。");
        error.name = "TimeoutError";
        reject(error);
        try { controller && controller.abort(); } catch (_) {}
      }, timeoutMs);
    }));

    try {
      const buffer = await Promise.race(races);
      return { buffer, attempts: attempt };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (parentSignal && parentSignal.aborted) throw lastError;
      if (attempt >= maxAttempts || !isRetryablePdfRangeError(lastError)) throw lastError;
      if (typeof options.onRetry === "function") {
        try { options.onRetry({ attempt, error: lastError }); } catch (_) {}
      }
      if (retryDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (parentSignal && parentAbortHandler) {
        parentSignal.removeEventListener("abort", parentAbortHandler);
      }
      if (controller) {
        try { controller.abort(); } catch (_) {}
      }
    }
  }
  throw lastError || new Error("PDF Range 請求失敗。");
}

export function buildPdfTextItemLineIndices(items) {
  const lineIndices = [];
  let lineIndex = 0;
  for (const item of Array.isArray(items) ? items : []) {
    // PDF.js marked-content records have no string and are omitted from textDivs.
    if (!item || item.str === undefined) continue;
    lineIndices.push(lineIndex);
    if (item.hasEOL) lineIndex += 1;
  }
  return lineIndices;
}

export function trimPdfTrailingWhitespaceCandidates(candidates) {
  const items = (Array.isArray(candidates) ? candidates : [])
    .map(item => ({
      ...item,
      lineIndex: Number(item && item.lineIndex),
      startOffset: Math.max(0, Math.trunc(Number(item && item.startOffset) || 0)),
      endOffset: Math.max(0, Math.trunc(Number(item && item.endOffset) || 0)),
      value: String(item && item.value || "")
    }))
    .filter(item =>
      Number.isSafeInteger(item.lineIndex) &&
      item.lineIndex >= 0 &&
      item.endOffset > item.startOffset &&
      item.value.length === item.endOffset - item.startOffset
    );

  // OCR PDFs may append whitespace-only TextContent items at the far edge
  // of a line. They are part of text flow, but are not visible glyphs.
  const lastContentIndexByLine = new Map();
  items.forEach((item, index) => {
    if (/\S/u.test(item.value)) lastContentIndexByLine.set(item.lineIndex, index);
  });

  return items.flatMap((item, index) => {
    const lastContentIndex = lastContentIndexByLine.get(item.lineIndex);
    if (lastContentIndex === undefined || index > lastContentIndex) return [];

    let endOffset = item.endOffset;
    if (index === lastContentIndex) {
      const trailingWhitespace = item.value.match(/\s+$/u);
      if (trailingWhitespace) endOffset -= trailingWhitespace[0].length;
    }
    return endOffset > item.startOffset ? [{ ...item, endOffset }] : [];
  });
}

export function mergePdfSelectionClientRects(rectangles) {
  const items = (Array.isArray(rectangles) ? rectangles : [])
    .map((rect, index) => ({
      left: Number(rect && rect.left),
      top: Number(rect && rect.top),
      right: Number(rect && rect.right),
      bottom: Number(rect && rect.bottom),
      lineIndex: Number(rect && rect.lineIndex),
      order: index
    }))
    .filter(rect =>
      [rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite) &&
      rect.right > rect.left && rect.bottom > rect.top
    );

  // Never infer line membership from CSS rectangle heights or baselines.
  // A fragment without a trusted PDF.js line index stays separate.
  const lineGroups = new Map();
  for (const item of items) {
    const key = Number.isSafeInteger(item.lineIndex) && item.lineIndex >= 0
      ? "line:" + item.lineIndex
      : "fragment:" + item.order;
    if (!lineGroups.has(key)) lineGroups.set(key, []);
    lineGroups.get(key).push(item);
  }

  const output = [];
  for (const segmentsForLine of lineGroups.values()) {
    const segments = segmentsForLine.slice().sort((x, y) => x.left - y.left || x.top - y.top);
    const heights = segments.map(segment => segment.bottom - segment.top).sort((x, y) => x - y);
    const medianHeight = heights.length ? heights[Math.floor(heights.length / 2)] : 0;
    const gapLimit = Math.max(2, Math.min(10, medianHeight * 0.45));
    let current = null;
    for (const segment of segments) {
      if (current && segment.left <= current.right + gapLimit) {
        current.right = Math.max(current.right, segment.right);
        current.top = Math.min(current.top, segment.top);
        current.bottom = Math.max(current.bottom, segment.bottom);
      } else {
        if (current) output.push([current.left, current.top, current.right, current.bottom]);
        current = {left:segment.left,top:segment.top,right:segment.right,bottom:segment.bottom};
      }
    }
    if (current) output.push([current.left,current.top,current.right,current.bottom]);
  }
  return output;
}
export function createPdfAnnotationAnchor(pageNumber,pageView,rectangles){
  const page=Math.trunc(Number(pageNumber)||0),bounds=Array.isArray(pageView)?pageView.map(Number):[];
  const width=bounds[2]-bounds[0],height=bounds[3]-bounds[1];
  if(page<1||bounds.length<4||!bounds.every(Number.isFinite)||width<=0||height<=0)return "";
  const source=Array.isArray(rectangles)?rectangles:[];
  if(!source.length||source.length>PDF_ANNOTATION_MAX_RECTANGLES)return "";
  const normalized=source.map(rect=>{
    if(!Array.isArray(rect)||rect.length<4||!rect.slice(0,4).every(Number.isFinite))return null;
    const x1=Math.max(0,Math.min(10000,Math.round((Math.min(rect[0],rect[2])-bounds[0])/width*10000)));
    const y1=Math.max(0,Math.min(10000,Math.round((Math.min(rect[1],rect[3])-bounds[1])/height*10000)));
    const x2=Math.max(0,Math.min(10000,Math.round((Math.max(rect[0],rect[2])-bounds[0])/width*10000)));
    const y2=Math.max(0,Math.min(10000,Math.round((Math.max(rect[1],rect[3])-bounds[1])/height*10000)));
    return x2>x1&&y2>y1?[x1,y1,x2,y2]:null;
  }).filter(Boolean);
  return normalized.length?"frame-pdf:ann1:"+JSON.stringify({p:page,r:normalized}):"";
}
export function parsePdfAnnotationAnchor(value){
  const prefix="frame-pdf:ann1:",raw=String(value||"");
  if(!raw.startsWith(prefix))return null;
  try{
    const parsed=JSON.parse(raw.slice(prefix.length)),pageNumber=Math.trunc(Number(parsed&&parsed.p)||0);
    const rectangles=Array.isArray(parsed&&parsed.r)?parsed.r:[];
    if(pageNumber<1||!rectangles.length||rectangles.length>PDF_ANNOTATION_MAX_RECTANGLES)return null;
    const valid=rectangles.every(rect=>Array.isArray(rect)&&rect.length===4&&
      rect.every(value=>Number.isInteger(value)&&value>=0&&value<=10000)&&rect[2]>rect[0]&&rect[3]>rect[1]);
    return valid?{pageNumber,rectangles}:null;
  }catch(_){return null;}
}
export function findPdfAnnotationAtPoint(entries, clientX, clientY) {
  const x = Number(clientX), y = Number(clientY);
  if (!Array.isArray(entries) || !Number.isFinite(x) || !Number.isFinite(y)) return "";
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] || {};
    const rect = entry.rect || entry.bounds || entry;
    const left = Number(rect.left), top = Number(rect.top);
    const right = Number(rect.right), bottom = Number(rect.bottom);
    const id = String(entry.annotationId || entry.id || "");
    if (id && [left, top, right, bottom].every(Number.isFinite) &&
        right > left && bottom > top &&
        x >= left && x <= right && y >= top && y <= bottom) return id;
  }
  return "";
}


function normalizePdfRenderRectangle(rect) {
  if (!rect || typeof rect !== "object") return null;
  const left = Number(rect.left), top = Number(rect.top);
  const right = Number(rect.right), bottom = Number(rect.bottom);
  if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

export function adjustPdfAnnotationRectangleForGlyph(rectangle, kind = "highlight") {
  const rect = normalizePdfRenderRectangle(rectangle);
  if (!rect || kind === "note") return rect;
  const height = rect.bottom - rect.top;
  if (kind === "underline") {
    const bottom = rect.bottom - Math.max(1, height * 0.23);
    return bottom > rect.top ? { ...rect, bottom } : rect;
  }
  // TextLayer range boxes include extra leading below the visible glyphs.
  // Keep a modest top inset, but do not over-trim the lower glyph area:
  // this visual adjustment never rewrites the saved PDF-space annotation anchor.
  const top = rect.top + height * 0.06;
  const bottom = rect.bottom - height * 0.10;
  return bottom > top ? { ...rect, top, bottom } : rect;
}

function subtractPdfRenderRectangle(rect, cover) {
  const left = Math.max(rect.left, cover.left);
  const top = Math.max(rect.top, cover.top);
  const right = Math.min(rect.right, cover.right);
  const bottom = Math.min(rect.bottom, cover.bottom);
  if (right <= left || bottom <= top) return [rect];
  return [
    { left: rect.left, top: rect.top, right: rect.right, bottom: top },
    { left: rect.left, top: bottom, right: rect.right, bottom: rect.bottom },
    { left: rect.left, top, right: left, bottom },
    { left: right, top, right: rect.right, bottom }
  ].filter(part => part.right - part.left > 0.25 && part.bottom - part.top > 0.25);
}

function mergePdfAnnotationLineSegments(segments) {
  const sorted = (Array.isArray(segments) ? segments : [])
    .filter(segment => segment && [segment.left, segment.right, segment.y].every(Number.isFinite) &&
      segment.right > segment.left)
    .map(segment => ({ left: segment.left, right: segment.right, y: segment.y }))
    .sort((a, b) => a.y - b.y || a.left - b.left);
  const merged = [];
  for (const segment of sorted) {
    let match = null;
    for (let index = merged.length - 1; index >= 0; index -= 1) {
      const candidate = merged[index];
      if (segment.y - candidate.y > 0.75) break;
      if (Math.abs(segment.y - candidate.y) <= 0.75 &&
          segment.left <= candidate.right + 0.5 && segment.right >= candidate.left - 0.5) {
        match = candidate;
        break;
      }
    }
    if (match) {
      match.left = Math.min(match.left, segment.left);
      match.right = Math.max(match.right, segment.right);
      match.y = (match.y + segment.y) / 2;
    } else {
      merged.push(segment);
    }
  }
  return merged;
}

export function buildPdfAnnotationRenderPlan(items) {
  const ordered = (Array.isArray(items) ? items : [])
    .map((annotation, index) => ({ annotation: annotation || {}, index }))
    .sort((a, b) => {
      const aTime = Number(a.annotation.createdAt) || 0;
      const bTime = Number(b.annotation.createdAt) || 0;
      return bTime - aTime || b.index - a.index;
    });
  const fills = new Map();
  const occupied = [];
  const underlineSegments = [];
  const noteSegments = [];

  for (const entry of ordered) {
    const annotation = entry.annotation;
    const color = String(annotation.color || "yellow");
    const kind = annotation.type === "note"
      ? "note"
      : (annotation.type === "highlight" && color === "underline" ? "underline" : "highlight");
    const rectangles = (Array.isArray(annotation.rectangles) ? annotation.rectangles : [])
      .map(normalizePdfRenderRectangle).filter(Boolean);

    if (kind === "underline") {
      rectangles.forEach(rect => underlineSegments.push({
        left: rect.left, right: rect.right, y: rect.bottom
      }));
      continue;
    }

    const key = kind + "|" + color;
    if (!fills.has(key)) fills.set(key, { kind, color, rectangles: [] });
    const group = fills.get(key);
    for (const rectangle of rectangles) {
      let remaining = [rectangle];
      for (const cover of occupied) {
        remaining = remaining.flatMap(part => subtractPdfRenderRectangle(part, cover));
        if (!remaining.length) break;
      }
      for (const part of remaining) {
        group.rectangles.push(part);
        occupied.push(part);
        if (kind === "note") noteSegments.push({
          left: part.left, right: part.right, y: part.bottom
        });
      }
    }
  }

  return {
    fills: Array.from(fills.values()),
    underlineSegments: mergePdfAnnotationLineSegments(underlineSegments),
    noteSegments: mergePdfAnnotationLineSegments(noteSegments)
  };
}

export function getPdfTextLayerScaleFactor(viewport) {
  const scale = Number(viewport && viewport.scale);
  const userUnitValue = Number(viewport && viewport.userUnit);
  const userUnit = Number.isFinite(userUnitValue) && userUnitValue > 0 ? userUnitValue : 1;
  const factor = scale * userUnit;
  return Number.isFinite(factor) && factor > 0 ? factor : 0;
}

export function summarizePdfTextContent(items) {
  const source = Array.isArray(items) ? items : [];
  const textItems = source.filter(item => item && typeof item.str === "string");
  const fontRefs = new Set();
  let characterCount = 0;
  let emptyStringCount = 0;
  let replacementCharacterCount = 0;
  let squareGlyphCount = 0;
  let lineBreakCount = 0;
  for (const item of textItems) {
    const value = String(item.str || "");
    characterCount += Array.from(value).length;
    if (!value) emptyStringCount += 1;
    replacementCharacterCount += (value.match(/\uFFFD/g) || []).length;
    squareGlyphCount += (value.match(/[\u25A0-\u25A1\u25AA-\u25AB\u25FB-\u25FC]/gu) || []).length;
    if (item.hasEOL) lineBreakCount += 1;
    if (typeof item.fontName === "string" && item.fontName) fontRefs.add(item.fontName);
  }
  return {
    sourceItemCount: source.length,
    textItemCount: textItems.length,
    characterCount,
    emptyStringCount,
    replacementCharacterCount,
    squareGlyphCount,
    lineBreakCount,
    fontRefCount: fontRefs.size,
    fontRefs: Array.from(fontRefs).sort().slice(0, 60)
  };
}

export function summarizePdfOperatorList(operatorList, ops = {}) {
  const fnArray = Array.isArray(operatorList && operatorList.fnArray) ? operatorList.fnArray : [];
  const namesById = new Map(
    Object.entries(ops || {})
      .filter(([, id]) => Number.isInteger(Number(id)))
      .map(([name, id]) => [Number(id), name])
  );
  const imageOperationNames = new Set([
    "paintImageXObject",
    "paintInlineImageXObject",
    "paintInlineImageXObjectGroup",
    "paintImageMaskXObject",
    "paintImageMaskXObjectGroup",
    "paintImageXObjectRepeat",
    "paintImageMaskXObjectRepeat",
    "paintJpegXObject",
    "paintSolidColorImageMask"
  ]);
  const imageOperatorCounts = {};
  for (const operator of fnArray) {
    const name = namesById.get(Number(operator));
    if (name && imageOperationNames.has(name)) {
      imageOperatorCounts[name] = (imageOperatorCounts[name] || 0) + 1;
    }
  }
  return {
    operatorCount: fnArray.length,
    imageOperatorCount: Object.values(imageOperatorCounts).reduce((sum, count) => sum + count, 0),
    imageOperatorCounts: Object.fromEntries(
      Object.entries(imageOperatorCounts).sort(([a], [b]) => a.localeCompare(b))
    )
  };
}

export function mapPdfRectangleToViewport(viewport, rectangle){
  const rect=Array.isArray(rectangle)?rectangle.slice(0,4).map(Number):[];
  if(!viewport||rect.length!==4||!rect.every(Number.isFinite))return null;

  // Newer PDF.js builds may expose the rectangle helper; older PageViewport
  // builds expose only point conversion. Both paths must keep rotation support.
  if(typeof viewport.convertToViewportRectangle==="function"){
    try{
      const mapped=Array.from(viewport.convertToViewportRectangle(rect)).slice(0,4).map(Number);
      if(mapped.length===4&&mapped.every(Number.isFinite))return mapped;
    }catch(_){}
  }

  let convertPoint=null;
  if(typeof viewport.convertToViewportPoint==="function"){
    convertPoint=(x,y)=>viewport.convertToViewportPoint(x,y);
  }else{
    const matrix=Array.isArray(viewport.transform)||ArrayBuffer.isView(viewport.transform)
      ? Array.from(viewport.transform).map(Number):[];
    if(matrix.length>=6&&matrix.slice(0,6).every(Number.isFinite)){
      convertPoint=(x,y)=>[
        matrix[0]*x+matrix[2]*y+matrix[4],
        matrix[1]*x+matrix[3]*y+matrix[5]
      ];
    }
  }
  if(!convertPoint)throw new TypeError("PDF.js viewport does not expose a supported PDF-to-viewport transform.");

  const points=[
    convertPoint(rect[0],rect[1]),convertPoint(rect[2],rect[1]),
    convertPoint(rect[0],rect[3]),convertPoint(rect[2],rect[3])
  ].map(point=>Array.from(point||[]).slice(0,2).map(Number));
  if(points.some(point=>point.length!==2||!point.every(Number.isFinite)))return null;
  const xs=points.map(point=>point[0]),ys=points.map(point=>point[1]);
  return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)];
}

export function sanitizePdfExternalLink(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.length > 4096 ||
      Array.from(raw).some(character => {
        const code = character.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
      }) || /%(?:0d|0a)/i.test(raw)) return "";
  const match = raw.match(/^([a-z][a-z0-9+.-]*):/i);
  if (!match) return "";
  const protocol = match[1].toLowerCase() + ":";
  if (!["http:", "https:", "mailto:"].includes(protocol)) return "";
  let url;
  try { url = new URL(raw); } catch (_) { return ""; }
  if (protocol === "http:" || protocol === "https:") {
    if (!url.hostname || url.username || url.password) return "";
  } else {
    const recipient = String(url.pathname || "").split("?")[0];
    if (!recipient || !recipient.includes("@")) return "";
  }
  return url.href;
}

export function normalizePdfLinkAnnotation(annotation) {
  if (!annotation || annotation.subtype !== "Link") return null;
  const source = Array.isArray(annotation.rect) ? annotation.rect.slice(0, 4).map(Number) : [];
  if (source.length !== 4 || !source.every(Number.isFinite)) return null;
  const rect = [
    Math.min(source[0], source[2]),
    Math.min(source[1], source[3]),
    Math.max(source[0], source[2]),
    Math.max(source[1], source[3])
  ];
  if (rect[2] <= rect[0] || rect[3] <= rect[1]) return null;
  const label = String(annotation.alternativeText || annotation.title || annotation.contents || "")
    .trim().slice(0, 160);
  const href = sanitizePdfExternalLink(annotation.url);
  if (href) return { kind: "external", href, rect, label };
  const destination = annotation.dest;
  if ((typeof destination === "string" && destination.trim() && destination.length <= 2048) ||
      (Array.isArray(destination) && destination.length > 0 && destination.length <= 8)) {
    return { kind: "internal", destination, rect, label };
  }
  return null;
}

export function getPdfSpreadPages(pageNumber, pageCount, columns = 1) {
  const total = Math.max(0, Math.trunc(Number(pageCount) || 0));
  if (!total) return [];
  const width = Number(columns) === 2 ? 2 : 1;
  const page = Math.max(1, Math.min(total, Math.trunc(Number(pageNumber) || 1)));
  const first = Math.floor((page - 1) / width) * width + 1;
  return Array.from({ length: Math.min(width, total - first + 1) }, (_, index) => first + index);
}

export function findPdfVirtualRow(rowOffsets, offset) {
  const offsets = Array.isArray(rowOffsets) ? rowOffsets : [];
  const rowCount = Math.max(0, offsets.length - 1);
  if (!rowCount) return 0;
  const target = Math.max(0, Number(offset) || 0);
  let low = 0;
  let high = rowCount;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle + 1] <= target) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, Math.min(rowCount - 1, low));
}

export function getPdfVirtualRowRange(rowOffsets, scrollTop, viewportHeight, overscan = 1) {
  const offsets = Array.isArray(rowOffsets) ? rowOffsets : [];
  const rowCount = Math.max(0, offsets.length - 1);
  if (!rowCount) return { start: 0, end: -1 };
  const top = Math.max(0, Number(scrollTop) || 0);
  const height = Math.max(1, Number(viewportHeight) || 1);
  const buffer = Math.max(0, Math.min(4, Math.trunc(Number(overscan) || 0)));
  const first = findPdfVirtualRow(offsets, top);
  const last = findPdfVirtualRow(offsets, top + height);
  return {
    start: Math.max(0, first - buffer),
    end: Math.min(rowCount - 1, last + buffer)
  };
}


export function normalizePdfSearchText(value) {
  const source = String(value == null ? "" : value);
  let text = "";
  const offsets = [];
  for (let cursor = 0; cursor < source.length;) {
    const codePoint = source.codePointAt(cursor);
    const character = String.fromCodePoint(codePoint);
    const end = cursor + character.length;
    // Ignore whitespace so phrases can span PDF.js text-item and line breaks.
    if (!/\s/u.test(character)) {
      const folded = character.normalize("NFKC").toLocaleLowerCase();
      text += folded;
      for (let index = 0; index < folded.length; index += 1) offsets.push({ start: cursor, end });
    }
    cursor = end;
  }
  return { text, offsets };
}

export function buildPdfSearchMatches(items, query, maxResults = PDF_SEARCH_MAX_RESULTS) {
  const needle = normalizePdfSearchText(String(query == null ? "" : query).trim());
  if (!needle.text) return { matches: [], totalMatches: 0, truncated: false };
  const textItems = (Array.isArray(items) ? items : [])
    .filter(item => item && typeof item.str === "string")
    .map(item => ({ str: String(item.str), hasEOL: !!item.hasEOL }));
  let sourceText = "";
  const itemRanges = [];
  for (let index = 0; index < textItems.length; index += 1) {
    const start = sourceText.length;
    sourceText += textItems[index].str;
    if (sourceText.length > start) itemRanges.push({ itemIndex: index, start, end: sourceText.length });
    if (textItems[index].hasEOL) sourceText += "\n";
  }
  const normalized = normalizePdfSearchText(sourceText);
  if (!normalized.text || normalized.offsets.length !== normalized.text.length) {
    return { matches: [], totalMatches: 0, truncated: false };
  }
  const limit = Math.max(0, Math.trunc(Number(maxResults) || 0));
  const matches = [];
  let totalMatches = 0;
  let cursor = 0;
  while (cursor <= normalized.text.length - needle.text.length) {
    const found = normalized.text.indexOf(needle.text, cursor);
    if (found < 0) break;
    const first = normalized.offsets[found];
    const last = normalized.offsets[found + needle.text.length - 1];
    if (first && last && last.end > first.start) {
      const segments = [];
      for (const item of itemRanges) {
        const start = Math.max(first.start, item.start);
        const end = Math.min(last.end, item.end);
        if (end > start) segments.push({
          itemIndex: item.itemIndex,
          startOffset: start - item.start,
          endOffset: end - item.start
        });
      }
      if (segments.length) {
        totalMatches += 1;
        if (matches.length < limit) matches.push({ segments });
      }
    }
    cursor = found + Math.max(1, needle.text.length);
  }
  return { matches, totalMatches, truncated: totalMatches > matches.length };
}

export async function openPdfReader(options) {
  const config = options && typeof options === "object" ? options : {};
  const container = config.container;
  if (!container) throw new Error("PDF 閱讀區域尚未建立。");

  const pdfjs = await import(PDFJS_BASE + "legacy/build/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_BASE + "legacy/build/pdf.worker.mjs";

  const file = config.file;
  if (!file || !Number.isSafeInteger(Number(file.size)) || Number(file.size) <= 0 ||
      typeof file.slice !== "function") {
    throw new Error("PDF 原始檔沒有提供有效的 Range 讀取介面。");
  }

  let loadingTask = null;
  let rangeFailure = null;
  let destroyed = false;
  let pdf = null;
  let renderTask = null;
  let searchQuery = "";
  let searchResults = [];
  let searchCursor = -1;
  let searchGeneration = 0;
  let searchResultTotal = 0;
  let searchTruncated = false;
  let annotations = [];
  const pageDiagnostics = new Map();
  const recentDiagnosticErrors = [];

  function rememberDiagnosticError(pageNumber, stage, error) {
    const message = String(error && error.message ? error.message : error || "Unknown error")
      .replace(/https?:\/\/[^\s"'<>]+/g, value => {
        try {
          const url = new URL(value);
          return url.origin + url.pathname;
        } catch (_) {
          return "[URL]";
        }
      })
      .slice(0, 500);
    const item = {
      pageNumber: Number(pageNumber) > 0 ? Number(pageNumber) : null,
      stage: String(stage || "unknown"),
      name: String(error && error.name || "Error").slice(0, 80),
      message,
      at: new Date().toISOString()
    };
    recentDiagnosticErrors.unshift(item);
    if (recentDiagnosticErrors.length > 20) recentDiagnosticErrors.length = 20;
    const pageRecord = Number(pageNumber) > 0 ? pageDiagnostics.get(Number(pageNumber)) : null;
    if (pageRecord) {
      if (!Array.isArray(pageRecord.errors)) pageRecord.errors = [];
      pageRecord.errors.push(item);
    }
  }

  const status = typeof config.onStatus === "function" ? config.onStatus : () => {};
  const pageChanged = typeof config.onPageChange === "function" ? config.onPageChange : () => {};
  const textSelectionChanged = typeof config.onTextSelection === "function" ? config.onTextSelection : () => {};

  // Use the exact same source abstraction as EPUB/CBZ. The PDF.js transport
  // asks for byte intervals and the source layer decides whether each read
  // uses Android native 302, Pages Range proxy, WebDAV, or local OpenList.
  class FramePdfRangeTransport extends pdfjs.PDFDataRangeTransport {
    constructor(rangeFile) {
      super(Number(rangeFile.size), null, false, String(rangeFile.name || "book.pdf"));
      this.rangeFile = rangeFile;
      this.cancelled = false;
      this.pending = new Set();
      this.abortController = typeof AbortController === "function" ? new AbortController() : null;
      this.requestCount = 0;
      this.receivedBytes = 0;
      this.failureCount = 0;
      this.retryCount = 0;
    }

    requestDataRange(begin, end) {
      if (this.cancelled || destroyed) return;
      this.requestCount += 1;
      let requestRetryCount = 0;
      const request = fetchPdfRangeWithRetry(
        (from, to, options = {}) =>
          this.rangeFile.slice(from, to).arrayBuffer({ signal: options.signal }),
        begin,
        end,
        {
          signal: this.abortController ? this.abortController.signal : null,
          timeoutMs: PDF_RANGE_REQUEST_TIMEOUT_MS,
          maxAttempts: PDF_RANGE_MAX_ATTEMPTS,
          retryDelayMs: PDF_RANGE_RETRY_DELAY_MS,
          onRetry: ({ attempt, error }) => {
            this.retryCount += 1;
            requestRetryCount = attempt;
            status("PDF Range 暫時讀取失敗，正在重試（" + attempt + "/" +
              (PDF_RANGE_MAX_ATTEMPTS - 1) + "）：" + (error.message || String(error)));
          }
        }
      ).then(({ buffer, attempts }) => {
        if (this.cancelled || destroyed) return;
        const chunk = new Uint8Array(buffer);
        if (chunk.byteLength !== end - begin) {
          throw new Error("PDF Range 長度不符：預期 " + (end - begin) +
            " bytes，實際 " + chunk.byteLength + " bytes。");
        }
        this.receivedBytes += chunk.byteLength;
        this.onDataRange(begin, chunk);
      }).catch(error => {
        if (this.cancelled || destroyed) return;
        this.failureCount += 1;
        rangeFailure = error instanceof Error ? error : new Error(String(error));
        rememberDiagnosticError(0, "range", rangeFailure);
        this.cancelled = true;
        try { this.abortController && this.abortController.abort(); } catch (_) {}
        status("PDF Range 讀取失敗（本次已重試 " +
          requestRetryCount + " 次）：" + rangeFailure.message);
        if (loadingTask) {
          loadingTask.destroy().catch(() => {});
        }
      }).finally(() => this.pending.delete(request));
      this.pending.add(request);
    }

    abort() {
      this.cancelled = true;
      try { this.abortController && this.abortController.abort(); } catch (_) {}
    }
  }

  const rangeTransport = new FramePdfRangeTransport(file);
  loadingTask = pdfjs.getDocument({
    range: rangeTransport,
    rangeChunkSize: 256 * 1024,
    disableRange: false,
    disableStream: true,
    disableAutoFetch: true,
    useWasm: true,
    useWorkerFetch: true,
    useSystemFonts: true,
    cMapUrl: PDFJS_BASE + "cmaps/",
    cMapPacked: true,
    standardFontDataUrl: PDFJS_BASE + "standard_fonts/",
    wasmUrl: PDFJS_BASE + "wasm/",
    iccUrl: PDFJS_BASE + "iccs/"
  });
  let currentPage = 1;
  let zoom = 0;
  let fitMode = ["width", "page", "height"].includes(String(config.initialFit)) ? String(config.initialFit) : "width";
  let rotation = [0, 90, 180, 270].includes(Number(config.initialRotation)) ? Number(config.initialRotation) : 0;
  let flowMode = config.initialFlow === "scrolled" ? "scrolled" : "paginated";
  let pageLayout = config.initialLayout === "double" ? "double" : "single";
  let columns = pageLayout === "double" ? 2 : 1;
  let resizeObserver = null;
  let rowCount = 0;
  let rowGap = 22;
  let estimatedRowHeight = 760;
  let rowHeights = [];
  let rowOffsets = [0];
  let rowElements = new Map();
  let renderTasks = new Map();
  let layoutGeneration = 0;
  let lastReportedPage = null;
  let updateScheduled = false;
  let updateRunning = false;
  let updatePending = false;
  let scheduledFrame = 0;

  container.replaceChildren();
  container.dataset.pdfReader = "true";
  container.dataset.readerMode = "pdf";
  const shell = document.createElement("div");
  shell.className = "frame-pdf-reader";

  const toolbar = document.createElement("div");
  toolbar.className = "frame-pdf-toolbar";
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", "PDF 顯示控制");

  const zoomOut = document.createElement("button");
  zoomOut.type = "button";
  zoomOut.textContent = "−";
  zoomOut.setAttribute("aria-label", "縮小 PDF");

  const zoomLabel = document.createElement("span");
  zoomLabel.className = "frame-pdf-zoom-label";
  zoomLabel.textContent = "適合寬度";

  const zoomIn = document.createElement("button");
  zoomIn.type = "button";
  zoomIn.textContent = "+";
  zoomIn.setAttribute("aria-label", "放大 PDF");

  const diagnosticsButton = document.createElement("button");
  diagnosticsButton.type = "button";
  diagnosticsButton.className = "frame-pdf-diagnostics-button";
  diagnosticsButton.textContent = "診斷本頁";
  diagnosticsButton.title = "複製目前 PDF 頁面的渲染診斷資訊，不包含正文或原始檔";
  diagnosticsButton.setAttribute("aria-label", "複製目前 PDF 頁面的診斷資訊");

  const fitModeSelect = document.createElement("select");
  fitModeSelect.className = "frame-pdf-fit-select";
  fitModeSelect.setAttribute("aria-label", "PDF 頁面適合方式");
  [
    ["width", "適合寬度"],
    ["page", "整頁顯示"],
    ["height", "適合高度"],
    ["manual", "手動縮放"]
  ].forEach(([value, label]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    fitModeSelect.appendChild(option);
  });
  fitModeSelect.value = fitMode;

  const rotationButton = document.createElement("button");
  rotationButton.type = "button";
  rotationButton.textContent = "旋轉 90°";
  rotationButton.setAttribute("aria-label", "將 PDF 順時針旋轉 90 度");
  const rotationLabel = document.createElement("span");
  rotationLabel.className = "frame-pdf-rotation-label";
  rotationLabel.setAttribute("aria-live", "polite");

  const flowModeSelect = document.createElement("select");
  flowModeSelect.className = "frame-pdf-layout-select";
  flowModeSelect.setAttribute("aria-label", "PDF 閱讀方式");
  [
    ["paginated", "翻頁模式"],
    ["scrolled", "連續捲動"]
  ].forEach(([value, label]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    flowModeSelect.appendChild(option);
  });
  flowModeSelect.value = flowMode;

  const pageLayoutSelect = document.createElement("select");
  pageLayoutSelect.className = "frame-pdf-layout-select";
  pageLayoutSelect.setAttribute("aria-label", "PDF 單頁或雙頁顯示");
  [
    ["single", "單頁"],
    ["double", "雙頁"]
  ].forEach(([value, label]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    pageLayoutSelect.appendChild(option);
  });
  pageLayoutSelect.value = pageLayout;

  const pageJumpLabel = document.createElement("label");
  pageJumpLabel.className = "frame-pdf-page-jump";
  pageJumpLabel.textContent = "頁碼";
  const pageInput = document.createElement("input");
  pageInput.type = "number";
  pageInput.min = "1";
  pageInput.step = "1";
  pageInput.value = "1";
  pageInput.setAttribute("aria-label", "跳轉至 PDF 頁碼");
  const pageTotal = document.createElement("span");
  pageTotal.className = "frame-pdf-page-total";
  pageTotal.textContent = "/ —";
  const pageGo = document.createElement("button");
  pageGo.type = "button";
  pageGo.textContent = "跳轉";
  pageJumpLabel.append(pageInput, pageTotal, pageGo);

  const searchGroup = document.createElement("div");
  searchGroup.className = "frame-pdf-search";
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.maxLength = 200;
  searchInput.placeholder = "搜尋 PDF 文字";
  searchInput.setAttribute("aria-label", "搜尋整份 PDF");
  const searchPrevious = document.createElement("button");
  searchPrevious.type = "button";
  searchPrevious.textContent = "上一筆";
  searchPrevious.disabled = true;
  const searchNext = document.createElement("button");
  searchNext.type = "button";
  searchNext.textContent = "下一筆";
  searchNext.disabled = true;
  const searchLabel = document.createElement("span");
  searchLabel.className = "frame-pdf-search-label";
  searchLabel.setAttribute("role", "status");
  searchLabel.textContent = "輸入文字後按 Enter 搜尋";
  searchGroup.append(searchInput, searchPrevious, searchNext, searchLabel);
  toolbar.append(zoomOut, zoomLabel, zoomIn, fitModeSelect, rotationButton, rotationLabel, flowModeSelect, pageLayoutSelect, pageJumpLabel, searchGroup, diagnosticsButton);

  const pageWrap = document.createElement("div");
  pageWrap.className = "frame-pdf-page-wrap";
  pageWrap.setAttribute("aria-live", "polite");
  const pageStack = document.createElement("div");
  pageStack.className = "frame-pdf-page-stack";
  const topSpacer = document.createElement("div");
  topSpacer.className = "frame-pdf-virtual-spacer";
  topSpacer.setAttribute("aria-hidden", "true");
  const pageWindow = document.createElement("div");
  pageWindow.className = "frame-pdf-page-window";
  const bottomSpacer = document.createElement("div");
  bottomSpacer.className = "frame-pdf-virtual-spacer";
  bottomSpacer.setAttribute("aria-hidden", "true");
  pageStack.append(topSpacer, pageWindow, bottomSpacer);
  pageWrap.appendChild(pageStack);

  const footer = document.createElement("div");
  footer.className = "frame-pdf-footer";
  const pageLabel = document.createElement("span");
  pageLabel.className = "frame-pdf-page-label";
  footer.appendChild(pageLabel);

  shell.append(toolbar, pageWrap, footer);
  container.replaceChildren(shell);

  async function collectOutline() {
    if (!pdf || typeof pdf.getOutline !== "function") return [];
    const source = await pdf.getOutline();
    const output = [];
    async function visit(items, level) {
      for (const item of Array.isArray(items) ? items : []) {
        let pageNumber = null;
        try {
          let destination = item.dest;
          if (typeof destination === "string") destination = await pdf.getDestination(destination);
          if (Array.isArray(destination) && destination[0]) {
            pageNumber = (await pdf.getPageIndex(destination[0])) + 1;
          }
        } catch (_) {}
        if (pageNumber) output.push({
          title: String(item.title || "未命名章節"),
          pageNumber,
          level: Math.max(0, Math.min(12, level))
        });
        if (item.items && item.items.length) await visit(item.items, level + 1);
      }
    }
    await visit(source || [], 0);
    return output;
  }

  function findRenderedPageSlot(pageNumber) {
    for (const row of rowElements.values()) {
      for (const slot of row.querySelectorAll(".frame-pdf-page-slot")) {
        if (Number(slot.dataset.pageNumber) === Number(pageNumber)) return slot;
      }
    }
    return null;
  }

  async function collectPdfDiagnostics() {
    if (!pdf || destroyed) throw new Error("PDF 尚未載入完成。");
    const pageNumber = currentPage;
    const page = await pdf.getPage(pageNumber);
    const slot = findRenderedPageSlot(pageNumber);
    const record = pageDiagnostics.get(pageNumber) || {
      pageNumber,
      renderStatus: slot && slot.dataset.rendered === "true" ? "rendered" : "not-rendered",
      textLayerStatus: "unknown",
      errors: []
    };
    let textSummary = null;
    let textContentError = "";
    let operatorSummary = null;
    let operatorListError = "";
    let documentInfo = {};
    let metadataError = "";

    try {
      try {
        const textContent = await page.getTextContent();
        textSummary = summarizePdfTextContent(textContent.items);
      } catch (error) {
        textContentError = String(error && error.message || error).slice(0, 300);
      }

      try {
        const operatorList = await page.getOperatorList();
        operatorSummary = summarizePdfOperatorList(operatorList, pdfjs.OPS);
      } catch (error) {
        operatorListError = String(error && error.message || error).slice(0, 300);
      }

      try {
        const metadata = await pdf.getMetadata();
        const info = metadata && metadata.info || {};
        documentInfo = {
          pdfFormatVersion: String(info.PDFFormatVersion || ""),
          producer: String(info.Producer || "").slice(0, 160),
          creator: String(info.Creator || "").slice(0, 160),
          isAcroFormPresent: typeof info.IsAcroFormPresent === "boolean" ? info.IsAcroFormPresent : null,
          isXFAPresent: typeof info.IsXFAPresent === "boolean" ? info.IsXFAPresent : null
        };
      } catch (error) {
        metadataError = String(error && error.message || error).slice(0, 300);
      }

      const rowColumns = pageLayout === "double"
        ? Math.max(1, getPdfSpreadPages(pageNumber, pdf.numPages, 2).length)
        : 1;
      const viewport = slot && slot._framePdfViewport
        ? slot._framePdfViewport
        : page.getViewport({
          scale: getRenderScale(page, rowColumns),
          rotation: getPageRotation(page)
        });
      const canvas = slot && slot.querySelector("canvas");
      const textLayerInstance = slot && slot._framePdfTextLayer;
      const textDivs = textLayerInstance && Array.isArray(textLayerInstance.textDivs)
        ? textLayerInstance.textDivs
        : [];
      const lineIds = slot && Array.isArray(slot._framePdfTextDivLineIds)
        ? slot._framePdfTextDivLineIds
        : [];
      const pageAnnotations = annotations.filter(annotation => {
        const anchor = parsePdfAnnotationAnchor(annotation && annotation.cfi);
        return anchor && anchor.pageNumber === pageNumber;
      }).length;

      return {
        schemaVersion: 1,
        capturedAt: new Date().toISOString(),
        reader: {
          engine: "PDF.js Canvas + TextLayer",
          pdfjsVersion: String(pdfjs.version || "unknown"),
          rangeChunkSize: 256 * 1024,
          rangeMode: "on-demand"
        },
        source: {
          fileName: String(file.name || "book.pdf").split(/[\\/]/).pop().slice(0, 180),
          sizeBytes: Number(file.size) || 0
        },
        document: {
          pageCount: Number(pdf.numPages) || 0,
          info: documentInfo,
          metadataError
        },
        transport: {
          rangeRequestCount: rangeTransport.requestCount,
          rangeBytesReceived: rangeTransport.receivedBytes,
          rangeRetryCount: rangeTransport.retryCount,
          rangeFailureCount: rangeTransport.failureCount,
          rangeFailureMessage: rangeFailure ? String(rangeFailure.message || rangeFailure).slice(0, 300) : ""
        },
        page: {
          pageNumber,
          pdfPageRotation: Number(page.rotate) || 0,
          userUnit: Number(page.userUnit) || 1,
          pageView: Array.isArray(page.view) ? page.view.slice(0, 4).map(Number) : null,
          viewport: {
            width: Number(viewport.width) || 0,
            height: Number(viewport.height) || 0,
            scale: Number(viewport.scale) || 0,
            rotation: Number(viewport.rotation) || 0
          },
          renderStatus: String(record.renderStatus || "unknown"),
          renderError: String(record.renderError || ""),
          canvas: canvas ? {
            pixelWidth: Number(canvas.width) || 0,
            pixelHeight: Number(canvas.height) || 0,
            cssWidth: canvas.style.width || "",
            cssHeight: canvas.style.height || ""
          } : null,
          textLayer: {
            status: String(record.textLayerStatus || "unknown"),
            divCount: textDivs.length,
            lineCount: new Set(lineIds).size,
            content: textSummary,
            contentError: textContentError
          },
          imageOperators: operatorSummary,
          imageOperatorError: operatorListError,
          savedAnnotationCount: pageAnnotations
        },
        recentErrors: recentDiagnosticErrors.slice(0, 20)
      };
    } finally {
      page.cleanup();
    }
  }

  async function copyPdfDiagnostics() {
    const report = await collectPdfDiagnostics();
    const value = JSON.stringify(report, null, 2);
    const clipboard = window.navigator && window.navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === "function") {
      try {
        await clipboard.writeText(value);
        return report;
      } catch (_) {}
    }
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.left = "-10000px";
    textarea.style.top = "0";
    shell.appendChild(textarea);
    textarea.select();
    const copied = typeof document.execCommand === "function" && document.execCommand("copy");
    textarea.remove();
    if (!copied) throw new Error("瀏覽器未允許複製診斷資訊。");
    return report;
  }

  async function buildSearchResults(query) {
    const normalized = String(query || "").trim().slice(0, 200);
    if (!normalized) {
      searchLabel.textContent = "請先輸入搜尋文字";
      searchResults = [];
      searchCursor = -1;
      searchResultTotal = 0;
      searchTruncated = false;
      searchPrevious.disabled = true;
      searchNext.disabled = true;
      renderVisiblePdfSearchHighlights();
      return false;
    }
    if (normalized === searchQuery) return true;
    const generation = ++searchGeneration;
    searchQuery = normalized;
    searchResults = [];
    searchCursor = -1;
    searchResultTotal = 0;
    searchTruncated = false;
    searchPrevious.disabled = true;
    searchNext.disabled = true;
    renderVisiblePdfSearchHighlights();

    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      if (destroyed || generation !== searchGeneration) return false;
      const page = await pdf.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        if (destroyed || generation !== searchGeneration) return false;
        const indexed = buildPdfSearchMatches(
          content.items, normalized, Math.max(0, PDF_SEARCH_MAX_RESULTS - searchResults.length)
        );
        searchResultTotal += indexed.totalMatches;
        for (const match of indexed.matches) searchResults.push({ pageNumber, segments: match.segments });
      } finally {
        page.cleanup();
      }
      if (pageNumber === 1 || pageNumber === pdf.numPages || pageNumber % 8 === 0) {
        searchLabel.textContent = "全文搜尋中 · " + pageNumber + " / " + pdf.numPages + " 頁";
        status("全文搜尋中 · " + pageNumber + " / " + pdf.numPages + " 頁");
        await new Promise(resolve => window.setTimeout(resolve, 0));
      }
    }
    if (destroyed || generation !== searchGeneration) return false;
    searchTruncated = searchResultTotal > searchResults.length;
    searchPrevious.disabled = searchResults.length === 0;
    searchNext.disabled = searchResults.length === 0;
    const matchedPages = new Set(searchResults.map(item => item.pageNumber)).size;
    searchLabel.textContent = searchResultTotal
      ? "找到 " + searchResultTotal + " 處，分布於 " + matchedPages + " 頁" +
        (searchTruncated ? " · 僅可逐筆瀏覽前 " + searchResults.length + " 筆" : "")
      : "沒有找到「" + normalized + "」";
    return true;
  }

  async function moveSearch(direction) {
    if (!pdf || destroyed) return;
    const ready = await buildSearchResults(searchInput.value);
    if (!ready || !searchResults.length) return;
    if (searchCursor < 0) searchCursor = direction < 0 ? searchResults.length - 1 : 0;
    else searchCursor = (searchCursor + direction + searchResults.length) % searchResults.length;
    const result = searchResults[searchCursor];
    await goToPage(result.pageNumber);
    renderVisiblePdfSearchHighlights();
    searchLabel.textContent = "命中 " + (searchCursor + 1) + " / " + searchResults.length +
      (searchTruncated ? "（共 " + searchResultTotal + " 筆）" : "") +
      " · 第 " + result.pageNumber + " 頁";
  }



  const fitModeLabels = {
    width: "適合寬度",
    page: "整頁顯示",
    height: "適合高度"
  };

  function updateZoomLabel() {
    zoomLabel.textContent = zoom === 0
      ? fitModeLabels[fitMode]
      : "手動 " + Math.round(zoom * 100) + "%";
    fitModeSelect.value = zoom === 0 ? fitMode : "manual";
    rotationLabel.textContent = rotation + "°";
    flowModeSelect.value = flowMode;
    pageLayoutSelect.value = pageLayout;
    zoomOut.disabled = zoom !== 0 && zoom <= 0.6;
    zoomIn.disabled = zoom !== 0 && zoom >= 2.4;
  }

  function getPageRotation(page) {
    return ((Number(page.rotate) || 0) + rotation) % 360;
  }

  function getRenderScale(page, rowColumns = columns) {
    const base = page.getViewport({ scale: 1, rotation: getPageRotation(page) });
    const gapWidth = rowGap * Math.max(0, rowColumns - 1);
    const availableWidth = Math.max(1, pageWrap.clientWidth - 36 - gapWidth);
    const availableHeight = Math.max(1, pageWrap.clientHeight - 36);
    if (zoom !== 0) return zoom;
    const widthScale = availableWidth / (base.width * rowColumns);
    const heightScale = availableHeight / base.height;
    const scale = fitMode === "height"
      ? (rowColumns === 2 ? Math.min(heightScale, widthScale) : heightScale)
      : fitMode === "page" ? Math.min(widthScale, heightScale)
      : widthScale;
    return Math.min(2.5, Math.max(0.1, scale));
  }

  function notifySettingsChanged() {
    if (typeof config.onSettingsChange !== "function") return;
    config.onSettingsChange({
      pdfFit: fitMode,
      pdfRotation: String(rotation),
      pdfFlow: flowMode,
      pdfPageLayout: pageLayout
    });
  }

  function rebuildRowOffsets() {
    rowOffsets = new Array(rowCount + 1);
    rowOffsets[0] = 0;
    for (let index = 0; index < rowCount; index += 1) {
      rowOffsets[index + 1] = rowOffsets[index] + Math.max(1, Number(rowHeights[index]) || estimatedRowHeight);
    }
  }

  function updateSpacers(start, end) {
    if (flowMode !== "scrolled" || end < start) {
      topSpacer.style.height = "0px";
      bottomSpacer.style.height = "0px";
      return;
    }
    topSpacer.style.height = Math.max(0, rowOffsets[start] || 0) + "px";
    bottomSpacer.style.height = Math.max(0, (rowOffsets[rowCount] || 0) - (rowOffsets[end + 1] || 0)) + "px";
  }

  function releasePageSlot(slot) {
    if (!slot) return;
    const pageNumber = Number(slot.dataset.pageNumber);
    const task = slot._framePdfRenderTask || renderTasks.get(pageNumber);
    if (task) {
      try { task.cancel(); } catch (_) {}
    }
    renderTasks.delete(pageNumber);
    if (slot._framePdfTextLayer && typeof slot._framePdfTextLayer.cancel === "function") {
      try { slot._framePdfTextLayer.cancel(); } catch (_) {}
    }
    slot._framePdfTextLayer = null;
    slot._framePdfTextDivLineIds = null;
    if (slot._framePdfPage && typeof slot._framePdfPage.cleanup === "function") {
      try { slot._framePdfPage.cleanup(); } catch (_) {}
    }
    slot._framePdfPage = null;
    slot._framePdfLinkPromise = null;
    slot._framePdfViewport = null;
    slot._framePdfPageView = null;
    const canvas = slot.querySelector("canvas");
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    const textLayer = slot.querySelector(".frame-pdf-text-layer");
    if (textLayer) textLayer.replaceChildren();
    const annotationLayer = slot.querySelector(".frame-pdf-annotation-layer");
    if (annotationLayer) annotationLayer.replaceChildren();
    const searchLayer = slot.querySelector(".frame-pdf-search-highlight-layer");
    if (searchLayer) searchLayer.replaceChildren();
    const linkLayer = slot.querySelector(".frame-pdf-link-layer");
    if (linkLayer) linkLayer.replaceChildren();
    delete slot.dataset.rendered;
    slot._framePdfPromise = null;
  }

  function releaseRow(row) {
    if (!row) return;
    Array.from(row.querySelectorAll(".frame-pdf-page-slot")).forEach(releasePageSlot);
    row.remove();
  }

  function clearWindowRows() {
    for (const row of rowElements.values()) releaseRow(row);
    rowElements.clear();
    pageWindow.replaceChildren();
    topSpacer.style.height = "0px";
    bottomSpacer.style.height = "0px";
  }

  function createPageRow(rowIndex) {
    const row = document.createElement("div");
    row.className = "frame-pdf-row";
    row.dataset.rowIndex = String(rowIndex);
    row.style.gridTemplateColumns = "repeat(" + columns + ", minmax(0, 1fr))";
    const firstPage = rowIndex * columns + 1;
    const lastPage = Math.min(pdf.numPages, firstPage + columns - 1);
    for (let pageNumber = firstPage; pageNumber <= lastPage; pageNumber += 1) {
      const slot = document.createElement("div");
      slot.className = "frame-pdf-page-slot";
      slot.id = "frame-pdf-page-" + pageNumber;
      slot.dataset.pageNumber = String(pageNumber);
      slot.style.minHeight = Math.max(120, estimatedRowHeight - rowGap) + "px";
      const stage = document.createElement("div");
      stage.className = "frame-pdf-page-stage";
      const canvas = document.createElement("canvas");
      canvas.className = "frame-pdf-canvas";
      canvas.setAttribute("aria-label", "PDF 第 " + pageNumber + " 頁");
      const annotationLayer = document.createElement("div");
      annotationLayer.className = "frame-pdf-annotation-layer";
      annotationLayer.setAttribute("aria-hidden", "true");
      const searchLayer = document.createElement("div");
      searchLayer.className = "frame-pdf-search-highlight-layer";
      searchLayer.setAttribute("aria-hidden", "true");
      const textLayer = document.createElement("div");
      textLayer.className = "frame-pdf-text-layer textLayer";
      textLayer.setAttribute("aria-label", "第 " + pageNumber + " 頁可選取文字");
      const linkLayer = document.createElement("div");
      linkLayer.className = "frame-pdf-link-layer";
      linkLayer.setAttribute("aria-label", "第 " + pageNumber + " 頁的 PDF 連結");
      stage.addEventListener("click", event => {
        const selection = window.getSelection && window.getSelection();
        if (selection && !selection.isCollapsed) return;
        const hit = findPdfAnnotationAtPoint(
          Array.from(annotationLayer.querySelectorAll(".frame-pdf-annotation-rect[data-annotation-id]"))
            .map(box => ({ annotationId: box.dataset.annotationId, rect: box.getBoundingClientRect() })),
          event.clientX, event.clientY
        );
        if (!hit || typeof config.onAnnotationActivate !== "function") return;
        config.onAnnotationActivate({
          annotationId: hit,
          pageNumber,
          clientX: event.clientX,
          clientY: event.clientY
        });
      });
      stage.append(canvas, annotationLayer, searchLayer, textLayer, linkLayer);
      slot.appendChild(stage);
      row.appendChild(slot);
    }
    return row;
  }

  function insertWindowRows(start, end) {
    for (const [rowIndex, row] of rowElements.entries()) {
      if (rowIndex < start || rowIndex > end) {
        releaseRow(row);
        rowElements.delete(rowIndex);
      }
    }
    for (let rowIndex = start; rowIndex <= end; rowIndex += 1) {
      if (rowElements.has(rowIndex)) continue;
      const row = createPageRow(rowIndex);
      let before = null;
      for (let next = rowIndex + 1; next <= end; next += 1) {
        if (rowElements.has(next)) {
          before = rowElements.get(next);
          break;
        }
      }
      pageWindow.insertBefore(row, before);
      rowElements.set(rowIndex, row);
    }
  }



  const pdfAnnotationColors={yellow:"rgba(242,201,76,.42)",violet:"rgba(167,139,250,.40)",
    mint:"rgba(101,201,165,.38)",rose:"rgba(232,142,175,.38)",sky:"rgba(111,185,232,.38)",
    underline:"rgba(167,139,250,.92)"};
  const pdfAnnotationSvgNamespace="http://www.w3.org/2000/svg";
  function renderPdfAnnotations(slot){
    const layer=slot&&slot.querySelector(".frame-pdf-annotation-layer");
    const viewport=slot&&slot._framePdfViewport,bounds=slot&&slot._framePdfPageView;
    if(!layer||!viewport||!bounds)return;
    layer.replaceChildren();
    const pageWidth=bounds[2]-bounds[0],pageHeight=bounds[3]-bounds[1];
    if(!(pageWidth>0&&pageHeight>0))return;

    const mappedAnnotations=[];
    const planInputs=[];
    for(const annotation of annotations){
      const anchor=parsePdfAnnotationAnchor(annotation&&annotation.cfi);
      if(!anchor||anchor.pageNumber!==Number(slot.dataset.pageNumber))continue;
      const rectangles=[];
      for(const rect of anchor.rectangles){
        const pdfRect=[bounds[0]+rect[0]/10000*pageWidth,bounds[1]+rect[1]/10000*pageHeight,
          bounds[0]+rect[2]/10000*pageWidth,bounds[1]+rect[3]/10000*pageHeight];
        const mapped=mapPdfRectangleToViewport(viewport,pdfRect);
        if(!Array.isArray(mapped)||mapped.length<4||!mapped.every(Number.isFinite))continue;
        const mappedRectangle={
          left:Math.min(mapped[0],mapped[2]),top:Math.min(mapped[1],mapped[3]),
          right:Math.max(mapped[0],mapped[2]),bottom:Math.max(mapped[1],mapped[3])
        };
        const renderKind=annotation.type==="note"?"note":
          (annotation.type==="highlight"&&annotation.color==="underline"?"underline":"highlight");
        const rectangle=adjustPdfAnnotationRectangleForGlyph(mappedRectangle,renderKind);
        if(!rectangle||rectangle.right-rectangle.left<=0||rectangle.bottom-rectangle.top<=0)continue;
        rectangles.push(rectangle);
      }
      if(!rectangles.length)continue;
      mappedAnnotations.push({annotation,rectangles});
      planInputs.push({
        id:String(annotation.id||""),type:annotation.type,color:annotation.color,
        createdAt:annotation.createdAt,rectangles
      });
    }

    const plan=buildPdfAnnotationRenderPlan(planInputs);
    const svg=document.createElementNS(pdfAnnotationSvgNamespace,"svg");
    const svgWidth=Math.max(1,Number(viewport.width)||1),svgHeight=Math.max(1,Number(viewport.height)||1);
    svg.setAttribute("class","frame-pdf-annotation-svg");
    svg.setAttribute("viewBox","0 0 "+svgWidth+" "+svgHeight);
    svg.setAttribute("width",String(svgWidth));
    svg.setAttribute("height",String(svgHeight));
    svg.setAttribute("preserveAspectRatio","none");
    svg.setAttribute("aria-hidden","true");

    function rectanglePath(rectangle){
      const width=rectangle.right-rectangle.left,height=rectangle.bottom-rectangle.top;
      return "M"+rectangle.left+" "+rectangle.top+"h"+width+"v"+height+"h-"+width+"z";
    }
    function appendStrokePath(segments,color,width,className,lineCap="round"){
      if(!segments.length)return;
      const path=document.createElementNS(pdfAnnotationSvgNamespace,"path");
      path.setAttribute("class",className);
      path.setAttribute("d",segments.map(segment=>"M"+segment.left+" "+segment.y+"L"+segment.right+" "+segment.y).join(""));
      path.setAttribute("fill","none");
      path.setAttribute("stroke",color);
      path.setAttribute("stroke-width",String(width));
      path.setAttribute("stroke-linecap",lineCap);
      path.setAttribute("stroke-linejoin","round");
      svg.appendChild(path);
    }

    for(const group of plan.fills){
      if(!group.rectangles.length)continue;
      const path=document.createElementNS(pdfAnnotationSvgNamespace,"path");
      path.setAttribute("class","frame-pdf-annotation-fill "+(group.kind==="note"?"is-note":"is-highlight"));
      path.setAttribute("d",group.rectangles.map(rectanglePath).join(""));
      path.setAttribute("fill",group.kind==="note"?"rgba(152,115,214,.16)":(pdfAnnotationColors[group.color]||pdfAnnotationColors.yellow));
      path.setAttribute("fill-rule","nonzero");
      svg.appendChild(path);
    }
    appendStrokePath(plan.noteSegments,"rgba(152,115,214,.9)",1.5,"frame-pdf-annotation-stroke is-note");
    appendStrokePath(plan.underlineSegments,pdfAnnotationColors.underline,2,"frame-pdf-annotation-stroke is-underline","butt");
    layer.appendChild(svg);

    // Transparent hit targets preserve per-annotation click/delete behavior. The
    // visible SVG paths are painted once per disjoint region, so alpha never stacks.
    mappedAnnotations.slice().sort((a,b)=>
      (Number(a.annotation.createdAt)||0)-(Number(b.annotation.createdAt)||0)
    ).forEach(entry=>{
      const annotation=entry.annotation;
      let firstBox=null;
      for(const rect of entry.rectangles){
        const box=document.createElement("span");
        box.className="frame-pdf-annotation-rect"+(annotation.type==="note"?" is-note":"")+
          (annotation.color==="underline"?" is-underline":"");
        box.dataset.annotationId=String(annotation.id||"");
        box.style.left=rect.left+"px";box.style.top=rect.top+"px";
        box.style.width=Math.max(1,rect.right-rect.left)+"px";
        box.style.height=Math.max(1,rect.bottom-rect.top)+"px";
        if(annotation.type==="note")box.title=String(annotation.text||annotation.quote||"PDF 筆記");
        layer.appendChild(box);
        if(!firstBox)firstBox=box;
      }
      if(annotation.type==="note"&&firstBox){
        const marker=document.createElement("span");
        marker.className="frame-pdf-note-marker";marker.textContent="✎";
        marker.title=String(annotation.text||annotation.quote||"PDF 筆記");
        marker.style.left=firstBox.style.left;marker.style.top=firstBox.style.top;
        layer.appendChild(marker);
      }
    });
  }

  function renderVisiblePdfAnnotations(){
    for(const row of rowElements.values())for(const slot of row.querySelectorAll(".frame-pdf-page-slot"))renderPdfAnnotations(slot);
  }


  function getPdfTextSegmentClientRects(textDiv, startOffset, endOffset) {
    if (!textDiv || !textDiv.ownerDocument) return [];
    const doc = textDiv.ownerDocument;
    const walker = doc.createTreeWalker(textDiv, 4);
    const rectangles = [];
    let cursor = 0;
    let node;
    while ((node = walker.nextNode())) {
      const length = String(node.nodeValue || "").length;
      const nodeStart = cursor;
      const nodeEnd = cursor + length;
      cursor = nodeEnd;
      const start = Math.max(startOffset, nodeStart);
      const end = Math.min(endOffset, nodeEnd);
      if (end <= start) continue;
      const range = doc.createRange();
      range.setStart(node, start - nodeStart);
      range.setEnd(node, end - nodeStart);
      for (const rectangle of range.getClientRects()) {
        if (rectangle && rectangle.width > 0 && rectangle.height > 0) rectangles.push(rectangle);
      }
    }
    return rectangles;
  }

  function renderPdfSearchHighlights(slot) {
    const layer = slot && slot.querySelector(".frame-pdf-search-highlight-layer");
    if (!layer) return;
    layer.replaceChildren();
    const pageNumber = Number(slot.dataset.pageNumber);
    const instance = slot._framePdfTextLayer;
    const textDivs = instance && instance.textDivs;
    if (!Array.isArray(textDivs)) return;
    const pageMatches = [];
    searchResults.forEach((match, index) => {
      if (Number(match.pageNumber) === pageNumber) pageMatches.push({ match, index });
    });
    pageMatches.sort((a, b) =>
      (a.index === searchCursor ? 1 : 0) - (b.index === searchCursor ? 1 : 0) || a.index - b.index
    );
    const layerRect = layer.getBoundingClientRect();
    for (const entry of pageMatches.slice(0, 400)) {
      for (const segment of entry.match.segments || []) {
        const textDiv = textDivs[Number(segment.itemIndex)];
        if (!textDiv) continue;
        const rectangles = getPdfTextSegmentClientRects(textDiv,
          Number(segment.startOffset) || 0, Number(segment.endOffset) || 0);
        for (const rectangle of rectangles) {
          const left = Math.max(0, rectangle.left - layerRect.left);
          const top = Math.max(0, rectangle.top - layerRect.top);
          const right = Math.min(layerRect.width, rectangle.right - layerRect.left);
          const bottom = Math.min(layerRect.height, rectangle.bottom - layerRect.top);
          if (right <= left || bottom <= top) continue;
          const marker = document.createElement("span");
          marker.className = "frame-pdf-search-hit" + (entry.index === searchCursor ? " is-current" : "");
          marker.style.left = left + "px";
          marker.style.top = top + "px";
          marker.style.width = (right - left) + "px";
          marker.style.height = (bottom - top) + "px";
          marker.dataset.resultIndex = String(entry.index);
          layer.appendChild(marker);
        }
      }
    }
  }

  async function resolvePdfDestinationPageNumber(destination) {
    if (!pdf || !destination) return 0;
    let resolved = destination;
    if (typeof resolved === "string") resolved = await pdf.getDestination(resolved);
    if (!Array.isArray(resolved) || !resolved.length) return 0;
    const pageReference = resolved[0];
    let pageIndex = Number.isInteger(pageReference) ? pageReference : -1;
    if (pageIndex < 0 && pageReference && typeof pdf.getPageIndex === "function") {
      pageIndex = await pdf.getPageIndex(pageReference);
    }
    return Number.isInteger(pageIndex) && pageIndex >= 0 && pageIndex < pdf.numPages
      ? pageIndex + 1 : 0;
  }

  async function renderPdfLinks(slot, page, viewport, generation) {
    const layer = slot && slot.querySelector(".frame-pdf-link-layer");
    if (!layer || !page || typeof page.getAnnotations !== "function") return;
    layer.replaceChildren();
    try {
      const source = await page.getAnnotations({ intent: "display" });
      if (destroyed || generation !== layoutGeneration || !slot.isConnected) return;
      let rendered = 0;
      for (const raw of Array.isArray(source) ? source : []) {
        const link = normalizePdfLinkAnnotation(raw);
        if (!link) continue;
        let targetPageNumber = 0;
        if (link.kind === "internal") {
          try {
            targetPageNumber = await resolvePdfDestinationPageNumber(link.destination);
          } catch (_) {
            continue;
          }
          if (!targetPageNumber) continue;
        }
        const mapped = mapPdfRectangleToViewport(viewport, link.rect);
        if (!mapped || mapped.length !== 4 || !mapped.every(Number.isFinite)) continue;
        const left = Math.max(0, Math.min(Number(viewport.width) || 0, Math.min(mapped[0], mapped[2])));
        const top = Math.max(0, Math.min(Number(viewport.height) || 0, Math.min(mapped[1], mapped[3])));
        const right = Math.max(0, Math.min(Number(viewport.width) || 0, Math.max(mapped[0], mapped[2])));
        const bottom = Math.max(0, Math.min(Number(viewport.height) || 0, Math.max(mapped[1], mapped[3])));
        if (right - left < 1 || bottom - top < 1) continue;
        const anchor = document.createElement("a");
        anchor.className = "frame-pdf-link";
        anchor.style.left = left + "px";
        anchor.style.top = top + "px";
        anchor.style.width = (right - left) + "px";
        anchor.style.height = (bottom - top) + "px";
        anchor.dataset.linkKind = link.kind;
        if (link.kind === "external") {
          anchor.href = link.href;
          anchor.target = "_blank";
          anchor.rel = "noopener noreferrer";
          anchor.referrerPolicy = "no-referrer";
          let hostLabel = "";
          try { hostLabel = new URL(link.href).hostname; } catch (_) {}
          const label = link.label || (hostLabel ? "開啟外部連結 " + hostLabel : "開啟外部連結");
          anchor.setAttribute("aria-label", label);
          anchor.title = label;
          anchor.addEventListener("click", event => event.stopPropagation());
        } else {
          anchor.href = "#frame-pdf-page-" + targetPageNumber;
          const label = link.label || "跳轉至第 " + targetPageNumber + " 頁";
          anchor.setAttribute("aria-label", label);
          anchor.title = label;
          anchor.addEventListener("click", event => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            event.stopPropagation();
            void goToPage(targetPageNumber).catch(error =>
              status("PDF 內部連結跳轉失敗：" + (error.message || String(error)))
            );
          });
        }
        layer.appendChild(anchor);
        rendered += 1;
        if (rendered >= PDF_LINK_MAX_PER_PAGE) break;
      }
    } catch (error) {
      rememberDiagnosticError(Number(slot.dataset.pageNumber), "link-layer", error);
    }
  }

  function renderVisiblePdfSearchHighlights() {
    for (const row of rowElements.values()) {
      for (const slot of row.querySelectorAll(".frame-pdf-page-slot")) renderPdfSearchHighlights(slot);
    }
  }

  async function renderPageSlot(pageNumber, slot, generation) {
    if (destroyed || !pdf || generation !== layoutGeneration || !slot.isConnected) return;
    if (slot.dataset.rendered === "true" && slot.dataset.renderVersion === String(generation)) return;
    if (slot._framePdfPromise) return slot._framePdfPromise;

    pageDiagnostics.set(pageNumber, {
      pageNumber,
      renderStatus: "rendering",
      textLayerStatus: "pending",
      errors: []
    });
    const task = (async () => {
      const page = await pdf.getPage(pageNumber);
      if (destroyed || !pdf || generation !== layoutGeneration || !slot.isConnected) {
        page.cleanup();
        return;
      }
      slot._framePdfPage = page;
      const rowColumns = Math.max(1, slot.parentElement.querySelectorAll(".frame-pdf-page-slot").length);
      const scale = getRenderScale(page, rowColumns);
      const viewport = page.getViewport({ scale, rotation: getPageRotation(page) });
      slot._framePdfViewport = viewport;
      slot._framePdfPageView = Array.isArray(page.view) ? page.view.slice(0,4).map(Number) : null;
      const pageDiagnostic = pageDiagnostics.get(pageNumber);
      Object.assign(pageDiagnostic, {
        pdfPageRotation: Number(page.rotate) || 0,
        userUnit: Number(page.userUnit) || 1,
        pageView: slot._framePdfPageView,
        viewport: {
          width: Number(viewport.width) || 0,
          height: Number(viewport.height) || 0,
          scale: Number(viewport.scale) || 0,
          rotation: Number(viewport.rotation) || 0
        }
      });
      const pixelRatio = Math.min(1.75, Math.max(1, Number(window.devicePixelRatio) || 1));
      const pixelWidth = Math.max(1, Math.floor(viewport.width * pixelRatio));
      const pixelHeight = Math.max(1, Math.floor(viewport.height * pixelRatio));
      const stage = slot.querySelector(".frame-pdf-page-stage");
      const canvas = slot.querySelector("canvas");
      const textLayerContainer = slot.querySelector(".frame-pdf-text-layer");
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      pageDiagnostic.canvas = {
        pixelWidth,
        pixelHeight,
        cssWidth: Math.floor(viewport.width) + "px",
        cssHeight: Math.floor(viewport.height) + "px"
      };
      canvas.style.width = Math.floor(viewport.width) + "px";
      canvas.style.height = Math.floor(viewport.height) + "px";
      canvas.style.maxWidth = "none";
      stage.style.width = Math.floor(viewport.width) + "px";
      stage.style.height = Math.floor(viewport.height) + "px";
      textLayerContainer.style.width = Math.floor(viewport.width) + "px";
      textLayerContainer.style.height = Math.floor(viewport.height) + "px";
      const annotationLayer = slot.querySelector(".frame-pdf-annotation-layer");
      if (annotationLayer) {
        annotationLayer.style.width = Math.floor(viewport.width) + "px";
        annotationLayer.style.height = Math.floor(viewport.height) + "px";
      }
      const linkLayer = slot.querySelector(".frame-pdf-link-layer");
      if (linkLayer) {
        linkLayer.style.width = Math.floor(viewport.width) + "px";
        linkLayer.style.height = Math.floor(viewport.height) + "px";
      }
      textLayerContainer.replaceChildren();

      const context = canvas.getContext("2d", { alpha: false });
      if (!context) throw new Error("目前裝置無法建立 PDF 畫布。");
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, viewport.width, viewport.height);

      const activeTask = page.render({
        canvasContext: context,
        viewport,
        background: "#ffffff"
      });
      slot._framePdfRenderTask = activeTask;
      renderTasks.set(pageNumber, activeTask);
      try {
        await activeTask.promise;
        pageDiagnostic.renderStatus = "success";
      } catch (error) {
        if (error && error.name === "RenderingCancelledException") {
          pageDiagnostic.renderStatus = "cancelled";
          return;
        }
        pageDiagnostic.renderStatus = "failed";
        pageDiagnostic.renderError = String(error && error.message || error).slice(0, 300);
        rememberDiagnosticError(pageNumber, "canvas-render", error);
        throw error;
      } finally {
        if (renderTasks.get(pageNumber) === activeTask) renderTasks.delete(pageNumber);
        if (slot._framePdfRenderTask === activeTask) slot._framePdfRenderTask = null;
      }
      if (destroyed || generation !== layoutGeneration || !slot.isConnected) return;

      try {
        const textContent = await page.getTextContent();
        pageDiagnostic.textContent = summarizePdfTextContent(textContent.items);
        if (!destroyed && generation === layoutGeneration && slot.isConnected &&
            typeof pdfjs.TextLayer === "function") {
          pageDiagnostic.textLayerStatus = "rendering";
          const textLayerScaleFactor = getPdfTextLayerScaleFactor(viewport);
          if (!textLayerScaleFactor) {
            throw new Error("PDF.js 文字層比例無效，無法建立可選取文字。");
          }
          // PDF.js TextLayer relies on its viewer CSS variables for the same
          // scale used by PageViewport. This Reader owns the page layout, so
          // provide those values explicitly rather than inheriting viewer CSS.
          textLayerContainer.style.setProperty("--total-scale-factor", String(textLayerScaleFactor));
          textLayerContainer.style.setProperty("--scale-round-x", "1px");
          textLayerContainer.style.setProperty("--scale-round-y", "1px");
          const textLayer = new pdfjs.TextLayer({
            textContentSource: textContent,
            container: textLayerContainer,
            viewport
          });
          // Keep the selectable layer exactly aligned with the stage dimensions.
          // TextLayer's default setLayerDimensions uses viewer-level CSS vars.
          textLayerContainer.style.width = Math.floor(viewport.width) + "px";
          textLayerContainer.style.height = Math.floor(viewport.height) + "px";
          slot._framePdfTextLayer = textLayer;
          await textLayer.render();
          const lineIndices = buildPdfTextItemLineIndices(textContent.items);
          pageDiagnostic.textLayerStatus = "success";
          pageDiagnostic.textDivCount = Array.isArray(textLayer.textDivs) ? textLayer.textDivs.length : 0;
          pageDiagnostic.lineCount = new Set(lineIndices).size;
          const textDivs = textLayer.textDivs;
          const textStrings = textLayer.textContentItemsStr;
          slot._framePdfTextDivLineIds =
            Array.isArray(textDivs) &&
            Array.isArray(textStrings) &&
            textDivs.length === lineIndices.length &&
            textStrings.length === lineIndices.length
              ? lineIndices
              : null;
        }
      } catch (error) {
        pageDiagnostic.textLayerStatus = "failed";
        pageDiagnostic.textLayerError = String(error && error.message || error).slice(0, 300);
        rememberDiagnosticError(pageNumber, "text-layer", error);
        textLayerContainer.replaceChildren();
        slot._framePdfTextDivLineIds = null;
        status("PDF 第 " + pageNumber + " 頁已顯示，但文字選取層載入失敗：" +
          (error.message || String(error)));
      }
      if (destroyed || generation !== layoutGeneration || !slot.isConnected) return;
      const linkPromise = renderPdfLinks(slot, page, viewport, generation);
      slot._framePdfLinkPromise = linkPromise;
      void linkPromise.then(() => {
        if (slot._framePdfLinkPromise === linkPromise) slot._framePdfLinkPromise = null;
        if (slot._framePdfPage === page) {
          try { page.cleanup(); } catch (_) {}
          slot._framePdfPage = null;
        }
      }, () => {
        if (slot._framePdfLinkPromise === linkPromise) slot._framePdfLinkPromise = null;
        if (slot._framePdfPage === page) {
          try { page.cleanup(); } catch (_) {}
          slot._framePdfPage = null;
        }
      });
      renderPdfAnnotations(slot);
      renderPdfSearchHighlights(slot);
      slot.style.minHeight = "0";
      slot.dataset.renderVersion = String(generation);
      slot.dataset.rendered = "true";
    })();
    slot._framePdfPromise = task;
    try {
      await task;
    } catch (error) {
      const diagnostic = pageDiagnostics.get(pageNumber) || { pageNumber, errors: [] };
      if (diagnostic.renderStatus !== "cancelled") {
        diagnostic.renderStatus = "failed";
        diagnostic.renderError = String(error && error.message || error).slice(0, 300);
        pageDiagnostics.set(pageNumber, diagnostic);
        rememberDiagnosticError(pageNumber, "page-render", error);
        status("PDF 第 " + pageNumber + " 頁渲染失敗：" + (error.message || String(error)));
      }
      throw error;
    } finally {
      if (slot._framePdfPromise === task) slot._framePdfPromise = null;
    }
  }


  function closestPdfPageSlot(node){
    const element=node&&node.nodeType===1?node:node&&node.parentElement;
    return element&&typeof element.closest==="function"?element.closest(".frame-pdf-page-slot"):null;
  }
  function capturePdfTextSelection(){
    if(destroyed||!pdf)return;
    const selection=window.getSelection&&window.getSelection();
    if(!selection||selection.isCollapsed||!selection.rangeCount){textSelectionChanged(null);return;}
    const range=selection.getRangeAt(0).cloneRange(),slot=closestPdfPageSlot(range.startContainer);
    if(!slot||slot!==closestPdfPageSlot(range.endContainer)){textSelectionChanged(null);return;}
    const textLayer=slot.querySelector(".frame-pdf-text-layer"),viewport=slot._framePdfViewport,pageView=slot._framePdfPageView;
    if(!textLayer||!viewport||!pageView||!textLayer.contains(range.startContainer)||!textLayer.contains(range.endContainer)){
      textSelectionChanged(null);return;
    }
    const quote=String(selection.toString()||"").replace(/\s+/g," ").trim();
    if(!quote||quote.length>12000){textSelectionChanged(null);return;}
    const layerRect=textLayer.getBoundingClientRect(),pageNumber=Number(slot.dataset.pageNumber),rectangles=[];
    const textLayerInstance=slot._framePdfTextLayer;
    const textDivs=textLayerInstance&&textLayerInstance.textDivs;
    const textStrings=textLayerInstance&&textLayerInstance.textContentItemsStr;
    const lineIndices=slot._framePdfTextDivLineIds;
    if(!Array.isArray(textDivs)||!Array.isArray(textStrings)||!Array.isArray(lineIndices)||
      textDivs.length!==textStrings.length||textDivs.length!==lineIndices.length){
      status("PDF 文字層與原始文字行索引未能一一對應，為避免右側邊界錯位，本次未建立標註；請重新載入此頁後再試。");
      textSelectionChanged(null);return;
    }
    const doc=textLayer.ownerDocument||document;
    const showText=doc.defaultView&&doc.defaultView.NodeFilter
      ?doc.defaultView.NodeFilter.SHOW_TEXT:4;
    const selectedTextCandidates=[];
    for(let itemIndex=0;itemIndex<textDivs.length;itemIndex++){
      const textDiv=textDivs[itemIndex];
      if(!textDiv||!textDiv.isConnected||!range.intersectsNode(textDiv))continue;
      const walker=doc.createTreeWalker(textDiv,showText);
      let textNode;
      while((textNode=walker.nextNode())){
        const textValue=String(textNode.nodeValue||"");
        const textLength=textValue.length;
        if(!textLength||!range.intersectsNode(textNode))continue;
        const startOffset=range.startContainer===textNode?Math.max(0,Math.min(textLength,range.startOffset)):0;
        const endOffset=range.endContainer===textNode?Math.max(0,Math.min(textLength,range.endOffset)):textLength;
        if(endOffset<=startOffset)continue;
        selectedTextCandidates.push({
          textNode,
          lineIndex:lineIndices[itemIndex],
          startOffset,
          endOffset,
          value:textValue.slice(startOffset,endOffset)
        });
      }
    }
    const selectedFragments=[];
    const drawableTextCandidates=trimPdfTrailingWhitespaceCandidates(selectedTextCandidates);
    for(const candidate of drawableTextCandidates){
      const localRange=doc.createRange();
      localRange.setStart(candidate.textNode,candidate.startOffset);
      localRange.setEnd(candidate.textNode,candidate.endOffset);
      for(const clientRect of localRange.getClientRects()){
        const left=Math.max(0,Math.min(layerRect.width,clientRect.left-layerRect.left));
        const right=Math.max(0,Math.min(layerRect.width,clientRect.right-layerRect.left));
        const top=Math.max(0,Math.min(layerRect.height,clientRect.top-layerRect.top));
        const bottom=Math.max(0,Math.min(layerRect.height,clientRect.bottom-layerRect.top));
        if(right>left&&bottom>top)selectedFragments.push({left,top,right,bottom,lineIndex:candidate.lineIndex});
      }
    }
    if(!selectedFragments.length){
      status("未能從 PDF 文字層取得這段選取的有效文字範圍，請重新選取後再試。");
      textSelectionChanged(null);return;
    }
    const selectionRects=mergePdfSelectionClientRects(selectedFragments);
    for(const clientRect of selectionRects){
      const [left,top,right,bottom]=clientRect;
      const points=[viewport.convertToPdfPoint(left,top),viewport.convertToPdfPoint(right,top),
        viewport.convertToPdfPoint(left,bottom),viewport.convertToPdfPoint(right,bottom)];
      if(!points.every(point=>Array.isArray(point)&&point.length>=2&&point.every(Number.isFinite)))continue;
      const xs=points.map(point=>point[0]),ys=points.map(point=>point[1]);
      rectangles.push([Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)]);
    }
    const cfi=createPdfAnnotationAnchor(pageNumber,pageView,rectangles);
    if(!cfi||cfi.length>4000){status("這段選取範圍的版面過於複雜，無法完整保存所有行的標註範圍；請縮小選取範圍後再試。");textSelectionChanged(null);return;}
    let rect=range.getBoundingClientRect();
    if((!rect||(!rect.width&&!rect.height))&&range.getClientRects().length)rect=range.getClientRects()[0];
    textSelectionChanged({cfi,quote,pageNumber,pageIndex:pageNumber-1,rect,range});
  }

  async function renderRow(rowIndex, generation) {
    const row = rowElements.get(rowIndex);
    if (!row) return;
    const slots = Array.from(row.querySelectorAll(".frame-pdf-page-slot"));
    for (const slot of slots) {
      if (destroyed || generation !== layoutGeneration || !row.isConnected) return;
      await renderPageSlot(Number(slot.dataset.pageNumber), slot, generation);
    }
  }

  function reportCurrentPage(pageNumber, force = false) {
    if (!pdf || destroyed) return;
    const next = Math.max(1, Math.min(pdf.numPages, Math.trunc(Number(pageNumber) || 1)));
    if (!force && lastReportedPage === next) return;
    currentPage = next;
    lastReportedPage = next;
    const spread = getPdfSpreadPages(next, pdf.numPages, columns);
    const label = columns === 2 && spread.length === 2
      ? "第 " + spread[0] + "–" + spread[1] + " 頁"
      : "第 " + next + " 頁";
    pageLabel.textContent = label + " / " + pdf.numPages;
    pageInput.value = String(next);
    pageInput.max = String(pdf.numPages);
    pageTotal.textContent = "/ " + pdf.numPages;
    const spreadFirst = spread[0] || next;
    const spreadLast = spread[spread.length - 1] || next;
    pageChanged({
      index: next - 1,
      pageCount: pdf.numPages,
      percent: pdf.numPages ? (next / pdf.numPages) * 100 : 0,
      label,
      canPrevious: spreadFirst > 1,
      canNext: spreadLast < pdf.numPages
    });
    status("PDF 已載入 · " + label + " / " + pdf.numPages);
  }

  async function renderPaginatedRow(rowIndex, generation = layoutGeneration) {
    pageWrap.scrollTop = 0;
    clearWindowRows();
    topSpacer.style.height = "0px";
    bottomSpacer.style.height = "0px";
    const row = createPageRow(rowIndex);
    pageWindow.appendChild(row);
    rowElements.set(rowIndex, row);
    await renderRow(rowIndex, generation);
    if (destroyed || generation !== layoutGeneration) return;
    reportCurrentPage(currentPage, true);
  }

  function getCurrentAnchor() {
    const row = findPdfVirtualRow(rowOffsets, pageWrap.scrollTop);
    return {
      row,
      within: pageWrap.scrollTop - (rowOffsets[row] || 0)
    };
  }

  async function updateContinuousWindow() {
    if (!pdf || destroyed || flowMode !== "scrolled") return;
    const visible = getPdfVirtualRowRange(
      rowOffsets, pageWrap.scrollTop, pageWrap.clientHeight, 1
    );
    const start = visible.start;
    const end = visible.end;
    const generation = layoutGeneration;
    insertWindowRows(start, end);
    updateSpacers(start, end);

    for (let rowIndex = start; rowIndex <= end; rowIndex += 1) {
      if (destroyed || generation !== layoutGeneration) return;
      await renderRow(rowIndex, generation);
    }
    if (destroyed || generation !== layoutGeneration) return;

    const currentAnchor = getCurrentAnchor();
    let changed = false;
    for (let rowIndex = start; rowIndex <= end; rowIndex += 1) {
      const row = rowElements.get(rowIndex);
      if (!row) continue;
      const measured = Math.max(120, row.getBoundingClientRect().height);
      if (Math.abs((rowHeights[rowIndex] || 0) - measured) > 1) {
        rowHeights[rowIndex] = measured;
        changed = true;
      }
    }
    if (changed) {
      rebuildRowOffsets();
      pageWrap.scrollTop = Math.max(0, (rowOffsets[currentAnchor.row] || 0) + currentAnchor.within);
      updatePending = true;
    }
    updateSpacers(start, end);
    const activeRow = findPdfVirtualRow(
      rowOffsets,
      pageWrap.scrollTop + Math.min(pageWrap.clientHeight * 0.35, 280)
    );
    reportCurrentPage(activeRow * columns + 1);
  }

  function requestContinuousWindowUpdate() {
    if (!pdf || destroyed || flowMode !== "scrolled") return;
    updatePending = true;
    if (updateRunning || updateScheduled) return;
    updateScheduled = true;
    scheduledFrame = window.requestAnimationFrame(async () => {
      updateScheduled = false;
      updateRunning = true;
      try {
        while (updatePending && !destroyed) {
          updatePending = false;
          await updateContinuousWindow();
        }
      } catch (error) {
        status("PDF 連續捲動載入失敗：" + (error.message || String(error)));
      } finally {
        updateRunning = false;
        scheduledFrame = 0;
        if (updatePending && !destroyed) requestContinuousWindowUpdate();
      }
    });
  }

  async function waitForContinuousUpdate() {
    requestContinuousWindowUpdate();
    while (!destroyed && (updateRunning || updateScheduled || updatePending)) {
      await new Promise(resolve => window.requestAnimationFrame(resolve));
    }
  }

  async function rebuildLayout() {
    if (!pdf || destroyed) return;
    const generation = ++layoutGeneration;
    columns = pageLayout === "double" ? 2 : 1;
    shell.dataset.flow = flowMode;
    shell.dataset.layout = pageLayout;
    updateZoomLabel();
    updatePending = false;
    if (scheduledFrame && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(scheduledFrame);
    }
    scheduledFrame = 0;
    updateScheduled = false;
    clearWindowRows();
    while (updateRunning && !destroyed) {
      await new Promise(resolve => window.requestAnimationFrame(resolve));
    }
    if (destroyed || generation !== layoutGeneration) return;

    const estimatePage = await pdf.getPage(currentPage);
    if (destroyed || generation !== layoutGeneration) {
      estimatePage.cleanup();
      return;
    }
    const estimateViewport = estimatePage.getViewport({
      scale: getRenderScale(estimatePage, getPdfSpreadPages(currentPage, pdf.numPages, columns).length),
      rotation: getPageRotation(estimatePage)
    });
    estimatedRowHeight = Math.max(180, estimateViewport.height + rowGap);
    estimatePage.cleanup();

    rowCount = Math.ceil(pdf.numPages / columns);
    rowHeights = new Array(rowCount).fill(estimatedRowHeight);
    rebuildRowOffsets();
    if (flowMode === "scrolled") {
      const targetRow = Math.floor((currentPage - 1) / columns);
      pageWrap.scrollTop = rowOffsets[targetRow] || 0;
      await waitForContinuousUpdate();
    } else {
      pageWrap.scrollTop = 0;
      await renderPaginatedRow(Math.floor((currentPage - 1) / columns), generation);
    }
  }

  async function goToPage(pageNumber) {
    if (!pdf || destroyed) return;
    const next = Math.max(1, Math.min(pdf.numPages, Math.trunc(Number(pageNumber) || 1)));
    currentPage = next;
    if (flowMode === "scrolled") {
      const rowIndex = Math.floor((next - 1) / columns);
      pageWrap.scrollTop = rowOffsets[rowIndex] || 0;
      await waitForContinuousUpdate();
      return;
    }
    await renderPaginatedRow(Math.floor((next - 1) / columns));
  }

  function renderAfterControlChange(message) {
    void rebuildLayout().catch(error => status(message + (error.message || String(error))));
  }

  zoomOut.addEventListener("click", () => {
    const base = zoom === 0 ? 1 : zoom;
    zoom = Math.max(0.6, Math.round((base - 0.2) * 10) / 10);
    updateZoomLabel();
    renderAfterControlChange("PDF 重新排版失敗：");
  });
  zoomIn.addEventListener("click", () => {
    const base = zoom === 0 ? 1 : zoom;
    zoom = Math.min(2.4, Math.round((base + 0.2) * 10) / 10);
    updateZoomLabel();
    renderAfterControlChange("PDF 重新排版失敗：");
  });
  fitModeSelect.addEventListener("change", () => {
    const next = String(fitModeSelect.value || "");
    if (!["width", "page", "height"].includes(next)) {
      updateZoomLabel();
      return;
    }
    fitMode = next;
    zoom = 0;
    updateZoomLabel();
    notifySettingsChanged();
    renderAfterControlChange("PDF 重新排版失敗：");
  });
  rotationButton.addEventListener("click", () => {
    rotation = (rotation + 90) % 360;
    updateZoomLabel();
    notifySettingsChanged();
    renderAfterControlChange("PDF 旋轉失敗：");
  });
  flowModeSelect.addEventListener("change", () => {
    flowMode = flowModeSelect.value === "scrolled" ? "scrolled" : "paginated";
    updateZoomLabel();
    notifySettingsChanged();
    renderAfterControlChange("PDF 閱讀模式切換失敗：");
  });
  pageLayoutSelect.addEventListener("change", () => {
    pageLayout = pageLayoutSelect.value === "double" ? "double" : "single";
    updateZoomLabel();
    notifySettingsChanged();
    renderAfterControlChange("PDF 單／雙頁切換失敗：");
  });

  const submitPageJump = () => {
    const target = Number(pageInput.value);
    if (!Number.isInteger(target) || target < 1 || (pdf && target > pdf.numPages)) {
      status("請輸入 1 至 " + (pdf ? pdf.numPages : "文件頁數") + " 之間的頁碼。");
      return;
    }
    void goToPage(target).catch(error => status("PDF 頁碼跳轉失敗：" + error.message));
  };
  pageGo.addEventListener("click", submitPageJump);
  pageInput.addEventListener("keydown", event => {
    if (event.key === "Enter") submitPageJump();
  });
  const submitSearch = () => {
    searchQuery = "";
    searchResults = [];
    searchCursor = -1;
    void moveSearch(1).catch(error => {
      searchLabel.textContent = "搜尋失敗";
      status("PDF 全文搜尋失敗：" + (error.message || String(error)));
    });
  };
  searchInput.addEventListener("keydown", event => {
    if (event.key === "Enter") submitSearch();
  });
  searchInput.addEventListener("input", () => {
    searchGeneration += 1;
    searchQuery = "";
    searchResults = [];
    searchCursor = -1;
    searchResultTotal = 0;
    searchTruncated = false;
    searchPrevious.disabled = true;
    searchNext.disabled = true;
    searchLabel.textContent = "輸入文字後按 Enter 搜尋";
    renderVisiblePdfSearchHighlights();
  });
  searchNext.addEventListener("click", () => {
    void moveSearch(1).catch(error => status("PDF 搜尋跳轉失敗：" + error.message));
  });
  searchPrevious.addEventListener("click", () => {
    void moveSearch(-1).catch(error => status("PDF 搜尋跳轉失敗：" + error.message));
  });

  diagnosticsButton.addEventListener("click", async () => {
    const previousLabel = diagnosticsButton.textContent;
    diagnosticsButton.disabled = true;
    diagnosticsButton.textContent = "整理中…";
    try {
      const report = await copyPdfDiagnostics();
      diagnosticsButton.textContent = "已複製";
      status("已複製 PDF 第 " + report.page.pageNumber + " 頁診斷資訊；報告不包含正文或原始 PDF。");
    } catch (error) {
      status("PDF 診斷資訊產生／複製失敗：" + (error.message || String(error)));
    } finally {
      diagnosticsButton.disabled = false;
      diagnosticsButton.textContent = previousLabel || "診斷本頁";
    }
  });

  const scheduleTextSelection=delay=>window.setTimeout(capturePdfTextSelection,delay);
  pageWrap.addEventListener("mouseup",()=>scheduleTextSelection(20));
  pageWrap.addEventListener("keyup",()=>scheduleTextSelection(20));
  pageWrap.addEventListener("touchend",()=>scheduleTextSelection(100),{passive:true});
  pageWrap.addEventListener("scroll",requestContinuousWindowUpdate,{passive:true});
  updateZoomLabel();
  shell.dataset.flow = flowMode;
  shell.dataset.layout = pageLayout;
  status("正在取得 PDF 文件資訊與頁面索引……");
  try {
    pdf = await loadingTask.promise;
    if (destroyed) {
      await pdf.destroy();
      return null;
    }
    currentPage = Math.max(1, Math.min(pdf.numPages, Math.trunc(Number(config.initialPage) || 1)));
    status("PDF 文件已解析，共 " + pdf.numPages + " 頁，正在建立可視頁面……");
    try {
      const outline = await collectOutline();
      if (typeof config.onOutline === "function") config.onOutline(outline);
    } catch (error) {
      status("PDF 已開啟，但無法讀取內嵌目錄：" + (error.message || String(error)));
      if (typeof config.onOutline === "function") config.onOutline([]);
    }

    await rebuildLayout();

    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => {
        if (destroyed || !pdf || zoom !== 0) return;
        renderAfterControlChange("PDF 畫面調整失敗：");
      });
      resizeObserver.observe(pageWrap);
    }

    return {
      get currentPage() { return currentPage; },
      get pageCount() { return pdf ? pdf.numPages : 0; },
      get renderedPageCount() {
        let count = 0;
        for (const row of rowElements.values()) {
          count += row.querySelectorAll('.frame-pdf-page-slot[data-rendered="true"]').length;
        }
        return count;
      },
      async previous() {
        if (columns === 2) {
          const spread = getPdfSpreadPages(currentPage, pdf ? pdf.numPages : 0, columns);
          const target = (spread[0] || currentPage) - columns;
          if (target >= 1) await goToPage(target);
        } else if (currentPage > 1) {
          await goToPage(currentPage - 1);
        }
      },
      async next() {
        if (!pdf) return;
        if (columns === 2) {
          const spread = getPdfSpreadPages(currentPage, pdf.numPages, columns);
          const target = (spread[0] || currentPage) + columns;
          if (target <= pdf.numPages) await goToPage(target);
        } else if (currentPage < pdf.numPages) {
          await goToPage(currentPage + 1);
        }
      },
      async goTo(pageNumber) {
        await goToPage(pageNumber);
      },
      setAnnotations(items) {
        annotations=(Array.isArray(items)?items:[]).filter(item=>item&&typeof item.id==="string"&&parsePdfAnnotationAnchor(item.cfi));
        renderVisiblePdfAnnotations();
      },
      addAnnotation(annotation) {
        if(!annotation||!parsePdfAnnotationAnchor(annotation.cfi))return;
        const index=annotations.findIndex(item=>item.id===annotation.id);
        if(index>=0)annotations[index]=annotation;else annotations.push(annotation);
        renderVisiblePdfAnnotations();
      },
      deleteAnnotation(id) {
        annotations=annotations.filter(item=>item.id!==String(id||""));
        renderVisiblePdfAnnotations();
      },
      async diagnostics() {
        return collectPdfDiagnostics();
      },
      async search(query, direction = 1) {
        searchInput.value = String(query || "");
        if (String(query || "").trim() !== searchQuery) {
          searchQuery = "";
          searchResults = [];
          searchCursor = -1;
        }
        await moveSearch(direction < 0 ? -1 : 1);
        return { query: searchQuery, results: searchResults.slice(), cursor: searchCursor,
          totalMatches: searchResultTotal, truncated: searchTruncated };
      },
      async destroy() {
        if (destroyed) return;
        destroyed = true;
        if (resizeObserver) resizeObserver.disconnect();
        resizeObserver = null;
        if (scheduledFrame && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(scheduledFrame);
        }
        scheduledFrame = 0;
        updatePending = false;
        searchGeneration += 1;
        layoutGeneration += 1;
        clearWindowRows();
        for (const task of renderTasks.values()) {
          try { task.cancel(); } catch (_) {}
        }
        renderTasks.clear();
        try { await loadingTask.destroy(); } catch (_) {}
        pdf = null;
        container.replaceChildren();
        delete container.dataset.pdfReader;
        delete container.dataset.readerMode;
      }
    };
  } catch (error) {
    try { await loadingTask.destroy(); } catch (_) {}
    clearWindowRows();
    container.replaceChildren();
    delete container.dataset.pdfReader;
    delete container.dataset.readerMode;
    throw rangeFailure || error;
  }
}
