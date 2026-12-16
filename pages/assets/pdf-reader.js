const PDFJS_BASE = "/vendor/pdfjs/6.5.438/";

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
  let activeTextLayer = null;
  let searchQuery = "";
  let searchResults = [];
  let searchCursor = -1;
  let searchGeneration = 0;

  const status = typeof config.onStatus === "function" ? config.onStatus : () => {};
  const pageChanged = typeof config.onPageChange === "function" ? config.onPageChange : () => {};

  // Use the exact same source abstraction as EPUB/CBZ. The PDF.js transport
  // asks for byte intervals and the source layer decides whether each read
  // uses Android native 302, Pages Range proxy, WebDAV, or local OpenList.
  class FramePdfRangeTransport extends pdfjs.PDFDataRangeTransport {
    constructor(rangeFile) {
      super(Number(rangeFile.size), null, false, String(rangeFile.name || "book.pdf"));
      this.rangeFile = rangeFile;
      this.cancelled = false;
      this.pending = new Set();
    }

    requestDataRange(begin, end) {
      if (this.cancelled || destroyed) return;
      const request = Promise.resolve()
        .then(() => this.rangeFile.slice(begin, end).arrayBuffer())
        .then(buffer => {
          if (this.cancelled || destroyed) return;
          const chunk = new Uint8Array(buffer);
          if (chunk.byteLength !== end - begin) {
            throw new Error("PDF Range 長度不符：預期 " + (end - begin) +
              " bytes，實際 " + chunk.byteLength + " bytes。");
          }
          this.onDataRange(begin, chunk);
        })
        .catch(error => {
          if (this.cancelled || destroyed) return;
          rangeFailure = error instanceof Error ? error : new Error(String(error));
          this.cancelled = true;
          status("PDF Range 讀取失敗：" + rangeFailure.message);
          if (loadingTask) {
            loadingTask.destroy().catch(() => {});
          }
        })
        .finally(() => this.pending.delete(request));
      this.pending.add(request);
    }

    abort() {
      this.cancelled = true;
    }
  }

  const rangeTransport = new FramePdfRangeTransport(file);
  loadingTask = pdfjs.getDocument({
    range: rangeTransport,
    rangeChunkSize: 256 * 1024,
    disableRange: false,
    disableStream: true,
    disableAutoFetch: true,
    useWasm: false,
    cMapUrl: PDFJS_BASE + "cmaps/",
    cMapPacked: true,
    standardFontDataUrl: PDFJS_BASE + "standard_fonts/"
  });
  let currentPage = 1;
  let zoom = 0;
  let fitMode = ["width", "page", "height"].includes(String(config.initialFit)) ? String(config.initialFit) : "width";
  let rotation = [0, 90, 180, 270].includes(Number(config.initialRotation)) ? Number(config.initialRotation) : 0;
  let resizeObserver = null;
  let lastRenderedPage = null;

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
  toolbar.append(zoomOut, zoomLabel, zoomIn, fitModeSelect, rotationButton, rotationLabel, pageJumpLabel, searchGroup);

  const pageWrap = document.createElement("div");
  pageWrap.className = "frame-pdf-page-wrap";
  pageWrap.setAttribute("aria-live", "polite");
  const pageStage = document.createElement("div");
  pageStage.className = "frame-pdf-page-stage";
  const canvas = document.createElement("canvas");
  canvas.className = "frame-pdf-canvas";
  canvas.setAttribute("aria-label", "PDF 頁面");
  const textLayerContainer = document.createElement("div");
  textLayerContainer.className = "frame-pdf-text-layer textLayer";
  textLayerContainer.setAttribute("aria-label", "可選取的 PDF 文字");
  pageStage.append(canvas, textLayerContainer);
  pageWrap.appendChild(pageStage);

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

  async function buildSearchResults(query) {
    const normalized = String(query || "").trim().slice(0, 200);
    if (!normalized) {
      searchLabel.textContent = "請先輸入搜尋文字";
      searchResults = [];
      searchCursor = -1;
      return false;
    }
    if (normalized === searchQuery) return true;
    const generation = ++searchGeneration;
    searchQuery = normalized;
    searchResults = [];
    searchCursor = -1;
    const needle = normalized.toLocaleLowerCase();
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      if (destroyed || generation !== searchGeneration) return false;
      const page = await pdf.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const text = (content.items || []).map(item => String(item.str || "")).join(" ").toLocaleLowerCase();
        let offset = 0;
        let count = 0;
        while ((offset = text.indexOf(needle, offset)) !== -1) {
          count += 1;
          offset += Math.max(1, needle.length);
        }
        if (count) searchResults.push({ pageNumber, count });
      } finally {
        page.cleanup();
      }
      if (pageNumber === 1 || pageNumber === pdf.numPages || pageNumber % 8 === 0) {
        status("全文搜尋中 · " + pageNumber + " / " + pdf.numPages + " 頁");
        await Promise.resolve();
      }
    }
    searchPrevious.disabled = searchResults.length === 0;
    searchNext.disabled = searchResults.length === 0;
    searchLabel.textContent = searchResults.length
      ? "找到 " + searchResults.reduce((sum, item) => sum + item.count, 0) +
        " 處，分布於 " + searchResults.length + " 頁"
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
    searchLabel.textContent = "第 " + result.pageNumber + " 頁 · " + result.count +
      " 處 · " + (searchCursor + 1) + " / " + searchResults.length;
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
    zoomOut.disabled = zoom !== 0 && zoom <= 0.6;
    zoomIn.disabled = zoom !== 0 && zoom >= 2.4;
  }

  function getPageRotation(page) {
    return ((Number(page.rotate) || 0) + rotation) % 360;
  }

  function getRenderScale(page) {
    const base = page.getViewport({ scale: 1, rotation: getPageRotation(page) });
    const availableWidth = Math.max(1, pageWrap.clientWidth - 32);
    const availableHeight = Math.max(1, pageWrap.clientHeight - 32);
    if (zoom !== 0) return zoom;
    const widthScale = availableWidth / base.width;
    const heightScale = availableHeight / base.height;
    const scale = fitMode === "height" ? heightScale
      : fitMode === "page" ? Math.min(widthScale, heightScale)
      : widthScale;
    return Math.min(2.5, Math.max(0.1, scale));
  }

  function notifySettingsChanged() {
    if (typeof config.onSettingsChange !== "function") return;
    config.onSettingsChange({
      pdfFit: fitMode,
      pdfRotation: String(rotation)
    });
  }

  async function renderCurrentPage() {
    if (destroyed || !pdf) return;
    if (renderTask) {
      try { renderTask.cancel(); } catch (_) {}
      renderTask = null;
    }

    const pageNumber = Math.max(1, Math.min(pdf.numPages, currentPage));
    currentPage = pageNumber;
    status("正在讀取 PDF 第 " + pageNumber + " 頁……");

    const page = await pdf.getPage(pageNumber);
    if (destroyed || !pdf || pageNumber !== currentPage) return;

    const scale = getRenderScale(page);
    const viewport = page.getViewport({ scale, rotation: getPageRotation(page) });
    const pixelRatio = Math.min(1.75, Math.max(1, Number(window.devicePixelRatio) || 1));
    const pixelWidth = Math.max(1, Math.floor(viewport.width * pixelRatio));
    const pixelHeight = Math.max(1, Math.floor(viewport.height * pixelRatio));

    // Keep one page canvas only. Avoid allocating a full-document canvas set.
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    canvas.style.width = Math.floor(viewport.width) + "px";
    canvas.style.height = Math.floor(viewport.height) + "px";
    canvas.style.maxWidth = "none";
    pageStage.style.width = Math.floor(viewport.width) + "px";
    pageStage.style.height = Math.floor(viewport.height) + "px";
    textLayerContainer.style.width = Math.floor(viewport.width) + "px";
    textLayerContainer.style.height = Math.floor(viewport.height) + "px";
    textLayerContainer.replaceChildren();
    if (activeTextLayer && typeof activeTextLayer.cancel === "function") {
      try { activeTextLayer.cancel(); } catch (_) {}
    }
    activeTextLayer = null;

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
    renderTask = activeTask;
    try {
      await activeTask.promise;
    } catch (error) {
      if (!(error && error.name === "RenderingCancelledException")) throw error;
      return;
    } finally {
      if (renderTask === activeTask) renderTask = null;
    }

    if (destroyed || pageNumber !== currentPage) return;
    try {
      const textContent = await page.getTextContent();
      if (!destroyed && pageNumber === currentPage && typeof pdfjs.TextLayer === "function") {
        const textLayer = new pdfjs.TextLayer({
          textContentSource: textContent,
          container: textLayerContainer,
          viewport
        });
        activeTextLayer = textLayer;
        await textLayer.render();
      }
    } catch (error) {
      textLayerContainer.replaceChildren();
      status("PDF 頁面已顯示，但文字選取層載入失敗：" + (error.message || String(error)));
    }
    if (destroyed || pageNumber !== currentPage) return;
    lastRenderedPage = pageNumber;
    pageLabel.textContent = "第 " + pageNumber + " / " + pdf.numPages + " 頁";
    pageInput.value = String(pageNumber);
    pageInput.max = String(pdf.numPages);
    pageTotal.textContent = "/ " + pdf.numPages;
    pageChanged({
      index: pageNumber - 1,
      pageCount: pdf.numPages,
      percent: pdf.numPages ? (pageNumber / pdf.numPages) * 100 : 0,
      label: "第 " + pageNumber + " 頁"
    });
    status("PDF 已載入 · 第 " + pageNumber + " / " + pdf.numPages + " 頁");
    page.cleanup();
  }

  async function goToPage(pageNumber) {
    if (!pdf || destroyed) return;
    const next = Math.max(1, Math.min(pdf.numPages, Math.trunc(Number(pageNumber) || 1)));
    if (next === currentPage && lastRenderedPage === currentPage) return;
    currentPage = next;
    pageWrap.scrollTop = 0;
    await renderCurrentPage();
  }

  zoomOut.addEventListener("click", () => {
    const base = zoom === 0 ? 1 : zoom;
    zoom = Math.max(0.6, Math.round((base - 0.2) * 10) / 10);
    updateZoomLabel();
    void renderCurrentPage().catch(error => status("PDF 重新排版失敗：" + error.message));
  });
  zoomIn.addEventListener("click", () => {
    const base = zoom === 0 ? 1 : zoom;
    zoom = Math.min(2.4, Math.round((base + 0.2) * 10) / 10);
    updateZoomLabel();
    void renderCurrentPage().catch(error => status("PDF 重新排版失敗：" + error.message));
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
    void renderCurrentPage().catch(error => status("PDF 重新排版失敗：" + error.message));
  });
  rotationButton.addEventListener("click", () => {
    rotation = (rotation + 90) % 360;
    updateZoomLabel();
    notifySettingsChanged();
    void renderCurrentPage().catch(error => status("PDF 旋轉失敗：" + error.message));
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
  searchNext.addEventListener("click", () => {
    void moveSearch(1).catch(error => status("PDF 搜尋跳轉失敗：" + error.message));
  });
  searchPrevious.addEventListener("click", () => {
    void moveSearch(-1).catch(error => status("PDF 搜尋跳轉失敗：" + error.message));
  });

  updateZoomLabel();
  status("正在取得 PDF 文件資訊與頁面索引……");
  try {
    pdf = await loadingTask.promise;
    if (destroyed) {
      await pdf.destroy();
      return null;
    }
    currentPage = Math.max(1, Math.min(pdf.numPages, Math.trunc(Number(config.initialPage) || 1)));
    status("PDF 文件已解析，共 " + pdf.numPages + " 頁，正在載入第一個閱讀頁面……");
    try {
      const outline = await collectOutline();
      if (typeof config.onOutline === "function") config.onOutline(outline);
    } catch (error) {
      status("PDF 已開啟，但無法讀取內嵌目錄：" + (error.message || String(error)));
      if (typeof config.onOutline === "function") config.onOutline([]);
    }
    await renderCurrentPage();

    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => {
        if (destroyed || !pdf || zoom !== 0 || !lastRenderedPage) return;
        void renderCurrentPage().catch(error => status("PDF 畫面調整失敗：" + error.message));
      });
      resizeObserver.observe(pageWrap);
    }

    return {
      get currentPage() { return currentPage; },
      get pageCount() { return pdf ? pdf.numPages : 0; },
      async previous() {
        if (currentPage > 1) await goToPage(currentPage - 1);
      },
      async next() {
        if (pdf && currentPage < pdf.numPages) await goToPage(currentPage + 1);
      },
      async goTo(pageNumber) {
        await goToPage(pageNumber);
      },
      async search(query, direction = 1) {
        searchInput.value = String(query || "");
        if (String(query || "").trim() !== searchQuery) {
          searchQuery = "";
          searchResults = [];
          searchCursor = -1;
        }
        await moveSearch(direction < 0 ? -1 : 1);
        return { query: searchQuery, results: searchResults.slice(), cursor: searchCursor };
      },
      async destroy() {
        if (destroyed) return;
        destroyed = true;
        if (resizeObserver) resizeObserver.disconnect();
        resizeObserver = null;
        searchGeneration += 1;
        if (activeTextLayer && typeof activeTextLayer.cancel === "function") {
          try { activeTextLayer.cancel(); } catch (_) {}
        }
        activeTextLayer = null;
        if (renderTask) {
          try { renderTask.cancel(); } catch (_) {}
          renderTask = null;
        }
        try { await loadingTask.destroy(); } catch (_) {}
        pdf = null;
        textLayerContainer.replaceChildren();
        container.replaceChildren();
        delete container.dataset.pdfReader;
        delete container.dataset.readerMode;
      }
    };
  } catch (error) {
    try { await loadingTask.destroy(); } catch (_) {}
    container.replaceChildren();
    delete container.dataset.pdfReader;
    delete container.dataset.readerMode;
    throw rangeFailure || error;
  }
}
