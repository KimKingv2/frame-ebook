/* FRAME Reader Reading Room — Foliate.js adapter.
 * Source archives are fetched from the configured Alist/OpenList server proxy.
 * Reading state and appearance are persisted in user-scoped Cloudflare D1.
 */
(function () {
  'use strict';
  var view = null;
  var pdfReader = null;
  var restoreCfi = null;
  var restorePageIndex = null;
  var restoring = false;
  var currentBookId = null;
  var progressSaveTimer = null;
  var progressFlushPromise = null;
  var pendingProgress = null;
  var pendingProgressBookId = null;
  var activeAnnotations = [];
  var currentLocation = null;
  var selectedTextState = null;
  var editingAnnotation = null;
  var Overlayer = null;
  var annotationBusy = false;
  var readerProgressHelpers = null;
  var libraryStorePromise = import('/assets/library-store.js?v=20261216-cloud-source-files-preserve-r1');
  var readerProgressPromise = import('/assets/reader-progress.js?v=20261215-toc-warm-paper-r1');
  var readingTrackerPromise = import('/assets/reading-tracker.js?v=20261213-pdf-range-r2');
  var cloudBookSourcePromise = import('/assets/cloud-book-source.js?v=20261215-range-recovery-r1');
  var overlayerModulePromise = import('/vendor/foliate-js/overlayer.js');
  var THEMES = {
    paper: { background: '#fffefa', foreground: '#29262d', colorScheme: 'light' },
    sepia: { background: '#f1e7d5', foreground: '#40362b', colorScheme: 'light' },
    night: { background: '#191821', foreground: '#e5dfed', colorScheme: 'dark' }
  };
  var appearance = {
    fontScale: '1',
    lineHeight: '1.65',
    verticalMargin: '16',
    horizontalMargin: '7',
    fontFamily: 'original',
    fontWeight: 'original',
    paragraphSpacing: 'original',
    textAlign: 'original',
    readingMode: 'paginated',
    pageLayout: '2',
    comicReadingMode: 'paginated',
    comicPageLayout: '2',
    comicReadingDirection: 'auto',
    comicImageFit: 'fit-page',
    pdfFit: 'width',
    pdfRotation: '0',
    pdfFlow: 'paginated',
    pdfPageLayout: 'single',
    backdrop: 'slate',
    theme: 'sepia'
  };
  var el = function (id) { return document.getElementById(id); };
  var activeDeliveryLabel = '';
  var engineStatusMessage = '';
  var setText = function (id, value) {
    var node = el(id);
    if (!node) return;
    if (id === 'engine-status') engineStatusMessage = String(value);
    var text = id === 'engine-status' && activeDeliveryLabel
      ? activeDeliveryLabel + ' · ' + value : value;
    node.textContent = text;
  };
  function deliveryLabelForSource(source) {
    var mode = String(source && source.frameDeliveryMode || '');
    if (mode === 'native-302') return '302 網盤直連';
    if (mode === 'native-302-range') return '302 網盤 Range 直連';
    if (mode === 'cloudflare-range') return 'Cloudflare Range 代理';
    if (mode === 'mixed-range') return '302／Cloudflare 混合 Range';
    if (mode === 'delivery-checking') return '正在確認傳輸方式';
    if (mode === 'local-openlist-range') return '本地 OpenList Range';
    if (mode.indexOf('webdav-native-range-') === 0) return 'Mac 原生 WebDAV Range';
    if (mode === 'redirect') return '302 瀏覽器直連';
    if (mode === 'cloudflare-proxy' || mode === 'stream' || mode === 'stream-fallback') return 'Cloudflare 代理載入';
    if (mode === 'local-direct') return '本地 OpenList 直連';
    if (mode.indexOf('webdav-native-') === 0) return 'Mac 原生 WebDAV';
    return '連線方式待識別';
  }
  function updateDeliveryLabel(source) {
    activeDeliveryLabel = deliveryLabelForSource(source);
    if (engineStatusMessage) setText('engine-status', engineStatusMessage);
  }
  var pageTapBoundDocuments = new WeakSet();

  function isReaderDrawerLayout() {
    if (!window.matchMedia) return false;
    return window.matchMedia('(max-width: 820px) and ((any-pointer: fine) or ((any-pointer: coarse) and (max-device-width: 820px)))').matches;
  }

  function isReaderFullscreen() {
    var workspace = el('reading-workspace');
    if (!workspace) return false;
    if (document.fullscreenElement === workspace ||
        document.webkitFullscreenElement === workspace) return true;

    // In Flutter Web the host may fullscreen the iframe itself so the browser
    // chrome disappears. Treat that as the reader's fullscreen state too.
    if (flutterReaderEmbed && window.parent !== window) {
      try {
        var frame = window.frameElement;
        var parentDocument = window.parent.document;
        return !!frame && (
          parentDocument.fullscreenElement === frame ||
          parentDocument.webkitFullscreenElement === frame
        );
      } catch (error) {}
    }
    return false;
  }

  function isControlOrLinkTarget(target) {
    return !!(target && typeof target.closest === 'function' &&
      target.closest('button,a,area[href],input,select,textarea,video,audio,[contenteditable]:not([contenteditable="false"]),[role="button"],[data-no-page-turn]'));
  }

  function getReaderWindowPoint(event, sourceDoc) {
    var viewport = el('reader-viewport');
    if (!viewport || !event) return null;
    var rect = viewport.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    var x = event.clientX;
    var y = event.clientY;
    if (sourceDoc && sourceDoc.defaultView && sourceDoc.defaultView.frameElement) {
      var frameRect = sourceDoc.defaultView.frameElement.getBoundingClientRect();
      var sourceWidth = sourceDoc.documentElement && sourceDoc.documentElement.clientWidth ||
        sourceDoc.defaultView.innerWidth || 0;
      var sourceHeight = sourceDoc.documentElement && sourceDoc.documentElement.clientHeight ||
        sourceDoc.defaultView.innerHeight || 0;
      if (sourceWidth && sourceHeight && frameRect.width && frameRect.height) {
        x = frameRect.left + (event.clientX / sourceWidth) * frameRect.width;
        y = frameRect.top + (event.clientY / sourceHeight) * frameRect.height;
      }
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) ||
        x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return null;
    return { x:x, y:y, rect:rect, relativeY:y - rect.top };
  }

  function handleReaderWindowTap(event, sourceDoc) {
    if ((!view && !pdfReader) || !event || event.defaultPrevented ||
        event.button !== 0 || event.detail === 0 ||
        event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
        isControlOrLinkTarget(event.target)) return false;

    try {
      var selection = sourceDoc && sourceDoc.getSelection
        ? sourceDoc.getSelection()
        : (document.getSelection ? document.getSelection() : null);
      if (selection && !selection.isCollapsed && String(selection).trim()) return false;
    } catch (error) {}

    var point = getReaderWindowPoint(event, sourceDoc);
    if (!point) return false;

    // One tap at the top edge enters immersive browser fullscreen;
    // the same gesture exits back to the normal reader.
    if (point.relativeY < point.rect.height * 0.2) {
      toggleReaderFullscreen();
    } else {
      turnReaderPage(point.x < point.rect.left + point.rect.width / 2 ? -1 : 1);
    }

    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    return true;
  }

  // Foliate ignores navigation requests while its paginator is locked.
  // Queue UI-originated turns and await each transition so rapid taps are not lost.
  var readerPageTurnQueue = Promise.resolve();

  function turnReaderPage(direction) {
    if (pdfReader) {
      const step = direction < 0 ? -1 : 1;
      const task = step < 0 ? pdfReader.previous() : pdfReader.next();
      return Promise.resolve(task).catch(function (error) {
        console.error('FRAME Reader PDF page turn failed:', error);
        setText('reader-status', 'PDF 翻頁未能完成，請再試一次。');
      });
    }
    if (!view) return Promise.resolve();
    var activeView = view;
    var step = direction < 0 ? -1 : 1;
    var task = readerPageTurnQueue.catch(function () {}).then(async function () {
      if (!activeView || view !== activeView) return;
      // Foliate's paginator coalesces viewport changes through ResizeObserver.
      // Do not wait on the removed manual layout-refresh promise here.
      if (!activeView || view !== activeView) return;
      if (step < 0) await activeView.prev();
      else await activeView.next();
    });
    readerPageTurnQueue = task.catch(function (error) {
      console.error('FRAME Reader page turn failed:', error);
      setText('reader-status', '本次翻頁未能完成，已保留目前閱讀畫面；請再試一次。');
    });
    return readerPageTurnQueue;
  }

  function epubTypeTokens(node) {
    if (!node || !node.getAttribute) return [];
    var value = '';
    try { value = node.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || ''; } catch (error) {}
    value = value || node.getAttribute('epub:type') || '';
    return String(value).toLowerCase().split(/\s+/).filter(Boolean);
  }

  function isFootnoteReference(anchor) {
    if (!anchor || !anchor.getAttribute) return false;
    var tokens = epubTypeTokens(anchor);
    var role = String(anchor.getAttribute('role') || '').toLowerCase();
    var rel = String(anchor.getAttribute('rel') || '').toLowerCase();
    var classes = String(anchor.className && anchor.className.baseVal !== undefined
      ? anchor.className.baseVal : anchor.className || '').toLowerCase();
    if (tokens.some(function (token) { return token === 'noteref' || token === 'footnote-ref' || token === 'endnote-ref'; })) return true;
    if (role.indexOf('doc-noteref') >= 0 || rel.indexOf('footnote') >= 0 || rel.indexOf('endnote') >= 0) return true;
    if (/noteref|footnote[-_ ]?ref|endnote[-_ ]?ref/.test(classes)) return true;
    return !!(anchor.closest && (anchor.closest('sup') || anchor.querySelector('sup')) &&
      String(anchor.getAttribute('href') || '').indexOf('#') >= 0);
  }

  function isFootnoteTarget(node) {
    if (!node || node.nodeType !== 1) return false;
    var candidates = [node, node.parentElement];
    for (var i = 0; i < candidates.length; i++) {
      var item = candidates[i];
      if (!item || !item.getAttribute) continue;
      var types = epubTypeTokens(item);
      var role = String(item.getAttribute('role') || '').toLowerCase();
      var classes = String(item.className && item.className.baseVal !== undefined
        ? item.className.baseVal : item.className || '').toLowerCase();
      var id = String(item.id || item.getAttribute('name') || '').toLowerCase();
      if (types.some(function (token) { return token === 'footnote' || token === 'endnote' || token === 'rearnote'; })) return true;
      if (/doc-(footnote|endnote)/.test(role) || /footnote|endnote/.test(classes) ||
          /^(?:_?ftn|_?fn|footnote|endnote)[-_]?\\w*/.test(id)) return true;
    }
    return false;
  }

  function cloneFootnoteContent(source) {
    function clone(node) {
      if (!node) return null;
      if (node.nodeType === 3) return document.createTextNode(node.nodeValue || '');
      if (node.nodeType !== 1) return null;
      var types = epubTypeTokens(node);
      var role = String(node.getAttribute('role') || '').toLowerCase();
      var rel = String(node.getAttribute('rel') || '').toLowerCase();
      if (types.indexOf('backlink') >= 0 || role.indexOf('doc-backlink') >= 0 || rel.indexOf('back') >= 0) return null;
      var tag = String(node.localName || node.tagName || 'span').toLowerCase();
      var allowed = ['p','div','span','em','strong','b','i','u','sup','sub','br','ul','ol','li','blockquote','code'];
      var output = document.createElement(allowed.indexOf(tag) >= 0 ? tag : 'span');
      Array.prototype.forEach.call(node.childNodes || [], function (child) {
        var copied = clone(child);
        if (copied) output.appendChild(copied);
      });
      return output;
    }
    var wrapper = document.createElement('div');
    if (source && source.nodeType === 1) {
      Array.prototype.forEach.call(source.childNodes || [], function (child) {
        var copied = clone(child);
        if (copied) wrapper.appendChild(copied);
      });
    }
    return wrapper;
  }

  function closeFootnotePopover() {
    var popover = el('reader-footnote-popover');
    if (popover) popover.hidden = true;
  }

  async function showFootnotePopover(anchor, sourceDoc, sourceIndex, href, explicitReference) {
    if (!view || !view.book || !view.book.sections) return;
    var sourceSection = view.book.sections[sourceIndex];
    var resolvedHref = sourceSection && sourceSection.resolveHref
      ? sourceSection.resolveHref(href) : href;
    var resolved = view.resolveNavigation(resolvedHref);
    if (!resolved || !Number.isInteger(Number(resolved.index))) {
      await view.goTo(resolvedHref);
      return;
    }
    var targetSection = view.book.sections[Number(resolved.index)];
    if (!targetSection || typeof targetSection.createDocument !== 'function') {
      await view.goTo(resolvedHref);
      return;
    }
    var targetDoc = await targetSection.createDocument();
    var targetNode = resolved.anchor ? resolved.anchor(targetDoc) : null;
    if (targetNode && targetNode.startContainer) {
      targetNode = targetNode.startContainer.nodeType === 1
        ? targetNode.startContainer : targetNode.startContainer.parentElement;
    }
    if (!targetNode || targetNode.nodeType !== 1) {
      await view.goTo(resolvedHref);
      return;
    }
    if (!explicitReference && !isFootnoteTarget(targetNode)) {
      await view.goTo(resolvedHref);
      return;
    }
    var targetText = String(targetNode.textContent || '').trim();
    var targetTag = String(targetNode.localName || targetNode.tagName || '').toLowerCase();
    var parentText = String(targetNode.parentElement && targetNode.parentElement.textContent || '').trim();
    if ((!targetText || ((targetTag === 'a' || targetTag === 'span' || targetTag === 'sup') &&
        parentText.length > targetText.length + 8)) && targetNode.parentElement) {
      targetNode = targetNode.parentElement;
    }
    if (!targetNode.textContent || !targetNode.textContent.trim()) {
      var nextNote = targetNode.nextElementSibling;
      if (nextNote && nextNote.textContent && nextNote.textContent.trim()) targetNode = nextNote;
    }
    var content = cloneFootnoteContent(targetNode);
    if (!content.textContent || !content.textContent.trim()) {
      await view.goTo(resolvedHref);
      return;
    }
    var popover = el('reader-footnote-popover');
    var body = el('reader-footnote-content');
    var host = el('reader-frame');
    if (!popover || !body || !host) return;
    body.textContent = '';
    body.appendChild(content);
    popover.hidden = false;

    var anchorRect = anchor.getBoundingClientRect();
    var frameElement = sourceDoc && sourceDoc.defaultView && sourceDoc.defaultView.frameElement;
    var frameRect = frameElement ? frameElement.getBoundingClientRect() : { left:0, top:0 };
    var hostRect = host.getBoundingClientRect();
    var anchorX = frameRect.left + anchorRect.left + anchorRect.width / 2 - hostRect.left;
    var anchorY = frameRect.top + anchorRect.top - hostRect.top;
    var popoverWidth = Math.min(480, Math.max(240, hostRect.width - 28));
    var left = Math.max(popoverWidth / 2 + 12, Math.min(hostRect.width - popoverWidth / 2 - 12, anchorX));
    popover.style.left = left + 'px';
    popover.style.top = '12px';
    var popoverHeight = popover.offsetHeight || 180;
    var top = anchorY + 18;
    if (top + popoverHeight > hostRect.height - 12) top = anchorY - popoverHeight - 12;
    top = Math.max(10, Math.min(hostRect.height - popoverHeight - 10, top));
    popover.style.top = top + 'px';
  }

  function handleFootnoteReference(event, sourceDoc, sourceIndex) {
    if (!event || event.defaultPrevented || !event.target || !event.target.closest) return false;
    var anchor = event.target.closest('a[href]');
    if (!anchor) return false;
    var href = String(anchor.getAttribute('href') || '').trim();
    var explicitReference = isFootnoteReference(anchor);
    if (!href || (!explicitReference && href.indexOf('#') < 0) ||
        /^(https?:|mailto:|tel:|javascript:)/i.test(href)) return false;
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    closeFootnotePopover();
    showFootnotePopover(anchor, sourceDoc, sourceIndex, href, explicitReference).catch(function (error) {
      console.warn('FRAME Reader could not display footnote:', error);
      if (view) view.goTo(href).catch(function () {});
    });
    return true;
  }

  function bindPageTapNavigation(doc, index) {
    if (!doc || !doc.addEventListener || pageTapBoundDocuments.has(doc)) return;
    pageTapBoundDocuments.add(doc);
    doc.addEventListener('click', function (event) {
      if (handleFootnoteReference(event, doc, index)) return;
      closeFootnotePopover();
      handleReaderWindowTap(event, doc);
    }, true);
  }

  function bindReaderRoomControls() {
    var workspace = el('reading-workspace');
    var sidebar = el('reader-sidebar');
    var sidebarToggle = el('reader-sidebar-toggle');
    var sidebarClose = el('reader-sidebar-close');
    var sidebarBackdrop = el('reader-sidebar-backdrop');
    var appearancePanel = el('reader-appearance-panel');
    var appearanceToggle = el('reader-appearance-toggle');
    var settingsBackdrop = el('reader-settings-backdrop');
    var tocSelect = el('toc-select');
    var paneButtons = Array.prototype.slice.call(document.querySelectorAll('[data-reader-pane]'));

    // Move both layers to the end of the workspace so they paint above the
    // reading surface in native fullscreen as well as in the regular page.
    if (workspace) {
      if (settingsBackdrop) workspace.appendChild(settingsBackdrop);
      if (appearancePanel) workspace.appendChild(appearancePanel);
    }

    function isMobile() {
      if (!window.matchMedia) return false;
      return isReaderDrawerLayout();
    }
    function setSidebar(open) {
      if (!sidebar || !sidebarToggle || !workspace) return;
      if (isMobile()) {
        // A short landscape tablet uses the drawer overlay too. Clear any
        // desktop collapsed-grid state so the reading column keeps its width.
        workspace.classList.remove('reader-sidebar-collapsed');
        sidebar.classList.toggle('is-open', !!open);
        if (sidebarBackdrop) sidebarBackdrop.hidden = !open;
        sidebarToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        document.body.classList.toggle('reader-drawer-open', !!open);
      } else {
        workspace.classList.toggle('reader-sidebar-collapsed', !open);
        sidebarToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
    }
    function closeSidebar() {
      if (isMobile()) setSidebar(false);
    }
    function selectPane(name) {
      if (!sidebar) return;
      var pane = name === 'notes' ? 'notes' : (name === 'bookmarks' ? 'bookmarks' : 'toc');
      // Keep the responsive drawer state aligned with the selected navigation tab.
      sidebar.classList.toggle('mobile-pane-toc', pane === 'toc');
      sidebar.classList.toggle('mobile-pane-notes', pane === 'notes');
      sidebar.classList.toggle('mobile-pane-bookmarks', pane === 'bookmarks');
      paneButtons.forEach(function (button) {
        var active = button.getAttribute('data-reader-pane') === pane;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (pane === 'notes') {
        var panel = el('annotation-panel');
        var toggle = el('annotation-list-toggle');
        if (panel) panel.hidden = false;
        if (toggle) toggle.setAttribute('aria-expanded', 'true');
      }
    }
    function syncSettings() {
      var open = !!(appearancePanel && appearancePanel.open);
      if (settingsBackdrop) settingsBackdrop.hidden = !open;
      if (appearanceToggle) appearanceToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      document.body.classList.toggle('reader-settings-open', open);
      // The stylesheet owns drawer placement; clear legacy inline coordinates.
      if (appearancePanel) {
        ['position', 'top', 'right', 'bottom', 'left', 'max-height'].forEach(function (property) {
          appearancePanel.style.removeProperty(property);
        });
      }
    }
    function toggleSidebar(event) {
      if (event) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (!sidebar || !workspace) return;
      if (isMobile()) {
        var nextOpen = !sidebar.classList.contains('is-open');
        setSidebar(nextOpen);
        if (nextOpen) selectPane('toc');
      } else {
        setSidebar(workspace.classList.contains('reader-sidebar-collapsed'));
      }
    }
    function toggleSettings(event) {
      if (event) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (!appearancePanel) return;
      if (isMobile()) closeSidebar();
      appearancePanel.open = !appearancePanel.open;
      syncSettings();
    }

    // Expose shared sidebar controls so saved annotations can open their manager.
    window.frameReaderCloseSidebar = closeSidebar;
    window.frameReaderShowAnnotations = revealAnnotationManager;
    selectPane('toc');
    if (isMobile() && sidebarToggle) sidebarToggle.setAttribute('aria-expanded', 'false');

    // Capture clicks at document level so another nested listener cannot swallow
    // taps on these two primary controls.
    document.addEventListener('click', function (event) {
      var target = event.target && event.target.closest
        ? event.target.closest('#reader-sidebar-toggle, #reader-appearance-toggle')
        : null;
      if (!target) return;
      if (target.id === 'reader-sidebar-toggle') toggleSidebar(event);
      else if (target.id === 'reader-appearance-toggle') toggleSettings(event);
    }, true);

    if (sidebarClose) sidebarClose.addEventListener('click', function () {
      if (isMobile()) closeSidebar();
      else setSidebar(false);
    });
    if (sidebarBackdrop) sidebarBackdrop.addEventListener('click', closeSidebar);
    paneButtons.forEach(function (button) {
      button.addEventListener('click', function () {
        selectPane(button.getAttribute('data-reader-pane'));
      });
    });
    if (appearancePanel) appearancePanel.addEventListener('toggle', syncSettings);
    if (settingsBackdrop) {
      settingsBackdrop.addEventListener('click', function () {
        if (appearancePanel) appearancePanel.open = false;
        syncSettings();
      });
    }
    if (tocSelect) {
      tocSelect.addEventListener('change', function () {
        if (isMobile()) closeSidebar();
      });
    }
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      closeSidebar();
      if (appearancePanel) appearancePanel.open = false;
      syncSettings();
    });
    window.addEventListener('resize', function () {
      if (!isMobile()) {
        if (sidebar) sidebar.classList.remove('is-open');
        if (sidebarBackdrop) sidebarBackdrop.hidden = true;
        if (sidebarToggle) sidebarToggle.setAttribute('aria-expanded', 'true');
        if (workspace) workspace.classList.remove('reader-sidebar-collapsed');
        document.body.classList.remove('reader-drawer-open');
      } else if (workspace) {
        workspace.classList.remove('reader-sidebar-collapsed');
      }
      syncSettings();
    });
    syncSettings();
  }

  var ANNOTATION_COLORS = {
    yellow: '#F2C94C',
    violet: '#A78BFA',
    mint: '#65C9A5',
    rose: '#E88EAF',
    sky: '#6FB9E8',
    underline: '#A78BFA'
  };

  function annotationColor(name) {
    return ANNOTATION_COLORS[String(name || '')] || ANNOTATION_COLORS.yellow;
  }

  function makeAnnotationId() {
    return window.crypto && typeof window.crypto.randomUUID === 'function'
      ? window.crypto.randomUUID()
      : 'ann-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function annotationToolbar() {
    return el('annotation-selection-toolbar');
  }

  function hideSelectionToolbar(clearSelection) {
    var toolbar = annotationToolbar();
    if (toolbar) toolbar.hidden = true;
    if (clearSelection) {
      var wasPdfSelection=!!(selectedTextState&&selectedTextState.pdf);
      selectedTextState=null;
      if(wasPdfSelection){
        var pdfSelection=window.getSelection&&window.getSelection();
        if(pdfSelection)pdfSelection.removeAllRanges();
      }else if(view&&typeof view.deselect==="function")view.deselect();
    }
  }

  function captureTextSelection(doc, index) {
    if (!view || view.isFixedLayout || annotationBusy) return;
    var win = doc && doc.defaultView;
    var selection = win && win.getSelection ? win.getSelection() : null;
    if (!selection || !selection.rangeCount || selection.isCollapsed) {
      hideSelectionToolbar(false);
      return;
    }
    var quote = String(selection.toString() || '').replace(/\s+/g, ' ').trim();
    if (!quote || quote.length > 12000) {
      hideSelectionToolbar(false);
      return;
    }
    var range;
    var cfi;
    try {
      range = selection.getRangeAt(0).cloneRange();
      cfi = view.getCFI(index, range);
    } catch (error) {
      console.warn('FRAME Reader could not create a CFI for this selection:', error);
      hideSelectionToolbar(false);
      return;
    }
    var rect = range.getBoundingClientRect();
    if ((!rect || (!rect.width && !rect.height)) && range.getClientRects().length) {
      rect = range.getClientRects()[0];
    }
    if (!rect) return;
    var frame = win.frameElement;
    var frameRect = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 };
    var readerFrame = el('reader-frame');
    var hostRect = readerFrame ? readerFrame.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    var left = frameRect.left + rect.left + Math.max(0, rect.width / 2) - hostRect.left;
    var top = frameRect.top + rect.top - hostRect.top - 48;
    var toolbar = annotationToolbar();
    if (!toolbar) return;
    toolbar.hidden = false;
    var toolbarWidth = toolbar.offsetWidth || 270;
    var toolbarHeight = toolbar.offsetHeight || 46;
    left = Math.max(12 + toolbarWidth / 2, Math.min(hostRect.width - 12 - toolbarWidth / 2, left));
    top = Math.max(8, Math.min(hostRect.height - toolbarHeight - 8, top));
    toolbar.style.left = left + 'px';
    toolbar.style.top = top + 'px';
    selectedTextState = {
      cfi: cfi,
      quote: quote,
      range: range,
      index: index,
      doc: doc,
      createdAt: Date.now()
    };
  }


  function capturePdfTextSelection(detail){
    if(!detail){selectedTextState=null;hideSelectionToolbar(false);return;}
    var quote=String(detail.quote||"").trim(),range=detail.range,rect=detail.rect;
    if(!detail.cfi||!quote||!rect||!range||annotationBusy){hideSelectionToolbar(false);return;}
    var readerFrame=el("reader-frame");
    var hostRect=readerFrame?readerFrame.getBoundingClientRect():{left:0,top:0,width:window.innerWidth,height:window.innerHeight};
    var left=rect.left+Math.max(0,rect.width/2)-hostRect.left,top=rect.top-hostRect.top-48;
    var toolbar=annotationToolbar();if(!toolbar)return;
    toolbar.hidden=false;
    var toolbarWidth=toolbar.offsetWidth||270,toolbarHeight=toolbar.offsetHeight||46;
    left=Math.max(12+toolbarWidth/2,Math.min(hostRect.width-12-toolbarWidth/2,left));
    top=Math.max(8,Math.min(hostRect.height-toolbarHeight-8,top));
    toolbar.style.left=left+"px";toolbar.style.top=top+"px";
    selectedTextState={pdf:true,cfi:String(detail.cfi),quote,range,index:Number(detail.pageIndex)||0,
      pageNumber:Number(detail.pageNumber)||1,createdAt:Date.now()};
  }

  function bindSelectionEvents(doc, index) {
    if (!doc || doc.documentElement.dataset.frameReaderSelectionBound === '1') return;
    doc.documentElement.dataset.frameReaderSelectionBound = '1';
    var schedule = function (delay) {
      window.setTimeout(function () { captureTextSelection(doc, index); }, delay);
    };
    doc.addEventListener('mouseup', function () { schedule(20); });
    doc.addEventListener('keyup', function () { schedule(20); });
    doc.addEventListener('touchend', function () { schedule(100); }, { passive: true });
  }

  function revealAnnotationManager() {
    var workspace = el('reading-workspace');
    var sidebar = el('reader-sidebar');
    var sidebarToggle = el('reader-sidebar-toggle');
    var backdrop = el('reader-sidebar-backdrop');
    var panel = el('annotation-panel');
    var listToggle = el('annotation-list-toggle');
    var mobile = isReaderDrawerLayout();

    // Set the complete sidebar state directly, without a synthetic click.
    if (workspace) workspace.classList.remove('reader-sidebar-collapsed');
    if (sidebar) {
      sidebar.classList.remove('mobile-pane-toc', 'mobile-pane-bookmarks');
      sidebar.classList.add('mobile-pane-notes');
      sidebar.classList.toggle('is-open', mobile);
    }
    if (backdrop) backdrop.hidden = !mobile;
    document.body.classList.toggle('reader-drawer-open', mobile);
    if (sidebarToggle) sidebarToggle.setAttribute('aria-expanded', 'true');
    document.querySelectorAll('[data-reader-pane]').forEach(function (button) {
      var active = button.getAttribute('data-reader-pane') === 'notes';
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    if (panel) panel.hidden = false;
    if (listToggle) listToggle.setAttribute('aria-expanded', 'true');
    return !!(sidebar && panel);
  }

  function renderAnnotationList() {
    var list = el('annotation-list');
    var count = el('annotation-count');
    if (!list || !count) return;
    var annotations = activeAnnotations.filter(function (item) { return item.type !== 'bookmark'; });
    count.textContent = String(annotations.length);
    list.textContent = '';
    if (!annotations.length) {
      var empty = document.createElement('p');
      empty.className = 'annotation-empty';
      empty.textContent = '這本書還沒有筆記或高亮。選取正文中的文字即可新增。';
      list.appendChild(empty);
      return;
    }
    annotations.slice().sort(function (a, b) {
      return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
    }).forEach(function (annotation) {
      var item = document.createElement('article');
      item.className = 'annotation-item';
      var marker = document.createElement('span');
      marker.className = 'annotation-marker ' + (annotation.type === 'note' ? 'is-note' : (annotation.type === 'highlight' && annotation.color === 'underline' ? 'is-underline' : 'is-highlight'));
      marker.style.setProperty('--annotation-color', annotationColor(annotation.color));
      marker.setAttribute('aria-hidden', 'true');

      var content = document.createElement('button');
      content.type = 'button';
      content.className = 'annotation-item-content';
      content.title = '跳回這段文字';
      var kind = document.createElement('span');
      kind.className = 'annotation-kind';
      kind.textContent = annotation.type === 'note' ? '筆記' : (annotation.color === 'underline' ? '下劃線' : '高亮');
      var quote = document.createElement('span');
      quote.className = 'annotation-quote';
      quote.textContent = annotation.quote || '未附選取文字';
      content.append(kind, quote);
      if (annotation.text) {
        var note = document.createElement('span');
        note.className = 'annotation-note-preview';
        note.textContent = annotation.text;
        content.appendChild(note);
      }
      content.addEventListener('click', async function () {
        if (!view && !pdfReader) return;
        try {
          if (pdfReader) {
            var targetPage=pdfAnnotationPage(annotation.cfi);
            if(!targetPage)throw new Error('找不到這筆 PDF 標註的頁面。');
            await pdfReader.goTo(targetPage);
          } else {
            await view.goTo(annotation.cfi);
          }
          if(annotation.type==='note')openNoteComposer(annotation);
        }catch(error){
          setText('reader-status','無法跳回這筆標註：'+(error.message||String(error)));
        }
      });

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'annotation-delete';
      remove.textContent = '刪除';
      remove.setAttribute('aria-label', '刪除這筆標註');
      remove.addEventListener('click', function () { deleteAnnotationRecord(annotation); });
      item.append(marker, content, remove);
      list.appendChild(item);
    });
    if (annotations.length) revealAnnotationManager();
  }

  function pdfAnnotationPage(cfi) {
    var value=String(cfi||""),legacy=value.match(/^frame-pdf:([0-9]+)$/);
    if(legacy)return Number(legacy[1])+1;
    var prefix="frame-pdf:ann1:";
    if(value.indexOf(prefix)!==0)return 0;
    try{var parsed=JSON.parse(value.slice(prefix.length)),page=Number(parsed&&parsed.p);return Number.isInteger(page)&&page>0?page:0;}
    catch(error){return 0;}
  }

  function bookmarkTarget(bookmark) {
    var cfi = String(bookmark && bookmark.cfi || '');
    var fixed = cfi.match(/^frame-fixed:(\d+)$/);
    if (fixed) return Number(fixed[1]);
    var pdf = cfi.match(/^frame-pdf:(\d+)$/);
    return pdf ? Number(pdf[1]) + 1 : cfi;
  }

  function syncBookmarkButton() {
    var button = el('reader-bookmark-toggle');
    if (!button) return;
    var cfi = currentLocation && currentLocation.cfi;
    var bookmarked = !!cfi && activeAnnotations.some(function (item) {
      return item.type === 'bookmark' && item.cfi === cfi;
    });
    button.disabled = !cfi || !currentBookId;
    button.setAttribute('aria-pressed', bookmarked ? 'true' : 'false');
    button.classList.toggle('is-bookmarked', bookmarked);
    button.setAttribute('aria-label', bookmarked ? '移除目前頁面的書籤' : '將目前閱讀位置加入書籤');
    button.title = bookmarked ? '移除此頁書籤' : '將目前閱讀位置加入書籤';
  }

  function renderBookmarkList() {
    var list = el('bookmark-list');
    var count = el('bookmark-count');
    var tabCount = el('bookmark-tab-count');
    if (!list || !count) return;
    var bookmarks = activeAnnotations.filter(function (item) { return item.type === 'bookmark'; });
    count.textContent = String(bookmarks.length);
    if (tabCount) tabCount.textContent = String(bookmarks.length);
    list.textContent = '';
    if (!bookmarks.length) {
      var empty = document.createElement('p');
      empty.className = 'annotation-empty';
      empty.textContent = '尚無書籤。閱讀到想記住的位置時，點擊書頁右上角的書籤按鈕。';
      list.appendChild(empty);
      syncBookmarkButton();
      return;
    }
    bookmarks.slice().sort(function (a, b) {
      return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
    }).forEach(function (bookmark) {
      var item = document.createElement('article');
      item.className = 'annotation-item bookmark-item';
      var marker = document.createElement('span');
      marker.className = 'bookmark-marker';
      marker.textContent = '★';
      marker.setAttribute('aria-hidden', 'true');
      var content = document.createElement('button');
      content.type = 'button';
      content.className = 'annotation-item-content';
      content.title = '跳回這個書籤';
      var kind = document.createElement('span');
      kind.className = 'annotation-kind';
      kind.textContent = '書籤';
      var quote = document.createElement('span');
      quote.className = 'annotation-quote';
      quote.textContent = bookmark.quote || '已保存的閱讀位置';
      content.append(kind, quote);
      content.addEventListener('click', async function () {
        if (!view && !pdfReader) return;
        try {
          if (pdfReader) await pdfReader.goTo(bookmarkTarget(bookmark));
          else await view.goTo(bookmarkTarget(bookmark));
          closeFootnotePopover();
          if (isReaderDrawerLayout() && typeof window.frameReaderCloseSidebar === 'function') {
            window.frameReaderCloseSidebar();
          }
        } catch (error) {
          setText('reader-status', '無法開啟這個書籤：' + (error.message || String(error)));
        }
      });
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'annotation-delete';
      remove.textContent = '刪除';
      remove.setAttribute('aria-label', '刪除這個書籤');
      remove.addEventListener('click', function () { deleteAnnotationRecord(bookmark); });
      item.append(marker, content, remove);
      list.appendChild(item);
    });
    syncBookmarkButton();
  }

  async function toggleCurrentBookmark() {
    if (annotationBusy || !currentBookId || !currentLocation || !currentLocation.cfi) return;
    var existing = activeAnnotations.find(function (item) {
      return item.type === 'bookmark' && item.cfi === currentLocation.cfi;
    });
    if (existing) {
      await deleteAnnotationRecord(existing);
      return;
    }
    annotationBusy = true;
    var button = el('reader-bookmark-toggle');
    if (button) button.disabled = true;
    try {
      var store = await libraryStorePromise;
      var saved = await store.saveAnnotation({
        id: makeAnnotationId(),
        bookId: currentBookId,
        type: 'bookmark',
        cfi: currentLocation.cfi,
        quote: currentLocation.label || (currentLocation.percent + '% 閱讀位置'),
        text: '',
        color: 'violet',
        createdAt: Date.now()
      });
      saved.sectionIndex = currentLocation.index;
      activeAnnotations.push(saved);
      renderBookmarkList();
      setText('reader-status', '書籤已保存至雲端 D1。');
    } catch (error) {
      setText('reader-status', '書籤保存失敗：' + (error.message || String(error)));
    } finally {
      annotationBusy = false;
      syncBookmarkButton();
    }
  }

  function upsertAnnotation(annotation) {
    var index = activeAnnotations.findIndex(function (item) { return item.id === annotation.id; });
    if (index >= 0) activeAnnotations[index] = annotation;
    else activeAnnotations.push(annotation);
    renderAnnotationList();
    renderBookmarkList();
    revealAnnotationManager();
  }

  function drawAnnotation(annotation) {
    if (!view || !annotation || !annotation.cfi) return Promise.resolve();
    var targetView = view;
    return overlayerModulePromise.then(function (overlayModule) {
      Overlayer = overlayModule.Overlayer;
      if (!targetView || view !== targetView) return;
      return targetView.addAnnotation({
        value: annotation.cfi,
        type: annotation.type,
        color: annotation.color,
        id: annotation.id
      });
    }).catch(function (error) {
      console.warn('FRAME Reader could not draw annotation:', error);
    });
  }

  function openNoteComposer(annotation) {
    var dialog = el('annotation-note-dialog');
    if (!dialog) return;
    editingAnnotation = annotation || null;
    var quote = annotation ? annotation.quote : (selectedTextState && selectedTextState.quote || '');
    setText('annotation-note-quote', quote || '未取得選取文字');
    el('annotation-note-text').value = annotation ? String(annotation.text || '') : '';
    setText('annotation-note-title', annotation ? '編輯筆記' : '為這段文字寫筆記');
    el('annotation-note-delete').hidden = !annotation;
    hideSelectionToolbar(false);
    if (!dialog.open) dialog.showModal();
    if (!annotation) window.setTimeout(function () { el('annotation-note-text').focus(); }, 20);
  }

  function closeNoteComposer() {
    var dialog = el('annotation-note-dialog');
    if (dialog && dialog.open) dialog.close();
    editingAnnotation = null;
  }

  async function saveNoteFromComposer() {
    if (annotationBusy) {
      setText('annotation-note-status', '上一筆標註仍在保存，請稍候。');
      return;
    }
    var text = String(el('annotation-note-text').value || '').trim();
    if (!text) {
      setText('annotation-note-status', '請先輸入筆記內容。');
      return;
    }
    var base = editingAnnotation || selectedTextState;
    if (!base || !base.cfi || !currentBookId) {
      setText('annotation-note-status', '找不到原文定位，請重新選取文字後再新增筆記。');
      return;
    }
    annotationBusy = true;
    el('annotation-note-save').disabled = true;
    setText('annotation-note-status', '正在保存至雲端 D1……');
    try {
      var store = await libraryStorePromise;
      var saved = await store.saveAnnotation({
        id: editingAnnotation ? editingAnnotation.id : makeAnnotationId(),
        bookId: currentBookId,
        type: 'note',
        cfi: base.cfi,
        quote: base.quote || '',
        text: text,
        color: editingAnnotation ? editingAnnotation.color : 'violet',
        createdAt: editingAnnotation ? editingAnnotation.createdAt : Date.now()
      });
      if(pdfReader){
        saved.sectionIndex=Math.max(0,pdfAnnotationPage(saved.cfi)-1);
        upsertAnnotation(saved);
        await pdfReader.addAnnotation(saved);
      }else{
        var navigation=view.resolveNavigation(saved.cfi);
        saved.sectionIndex=navigation&&navigation.index;
        upsertAnnotation(saved);
        await drawAnnotation(saved);
      }
      setText('reader-status','筆記已保存至雲端 D1。');
      closeNoteComposer();
      hideSelectionToolbar(true);
    } catch (error) {
      setText('annotation-note-status', '保存失敗：' + (error.message || String(error)));
    } finally {
      annotationBusy = false;
      el('annotation-note-save').disabled = false;
    }
  }

  async function addHighlight(color, asUnderline) {
    if (annotationBusy) {
      setText('reader-status', '上一筆標註仍在保存，請稍候。');
      return;
    }
    if (!selectedTextState || !selectedTextState.cfi) {
      setText('reader-status', '沒有取得選取文字的位置。請重新選取正文後再試。');
      return;
    }
    if (!currentBookId) {
      setText('reader-status', '書籍尚未載入完成，暫時無法保存標註。');
      return;
    }
    annotationBusy = true;
    setText('reader-status', asUnderline ? '正在新增下劃線並保存至雲端 D1……' : '正在新增高亮並保存至雲端 D1……');
    var toolbar = annotationToolbar();
    closePdfAnnotationAction();
    if (toolbar) toolbar.querySelectorAll('button').forEach(function (button) { button.disabled = true; });
    try {
      var store = await libraryStorePromise;
      var saved = await store.saveAnnotation({
        id: makeAnnotationId(),
        bookId: currentBookId,
        type: 'highlight',
        cfi: selectedTextState.cfi,
        quote: selectedTextState.quote,
        text: '',
        color: asUnderline ? 'underline' : color,
        createdAt: Date.now()
      });
      if(pdfReader){
        saved.sectionIndex=Math.max(0,pdfAnnotationPage(saved.cfi)-1);
        upsertAnnotation(saved);
        await pdfReader.addAnnotation(saved);
      }else{
        var navigation=view.resolveNavigation(saved.cfi);
        saved.sectionIndex=navigation&&navigation.index;
        upsertAnnotation(saved);
        await drawAnnotation(saved);
      }
      setText('reader-status',asUnderline?'已新增下劃線，並保存至雲端 D1。':'已新增高亮，並保存至雲端 D1。');
      hideSelectionToolbar(true);
    } catch (error) {
      setText('reader-status', '高亮保存失敗：' + (error.message || String(error)));
    } finally {
      annotationBusy = false;
      if (toolbar) toolbar.querySelectorAll('button').forEach(function (button) { button.disabled = false; });
    }
  }

  var activePdfAnnotationAction = null;

  function closePdfAnnotationAction() {
    var panel = el('pdf-annotation-action');
    if (panel) panel.hidden = true;
    activePdfAnnotationAction = null;
  }

  function showPdfAnnotationAction(detail) {
    var id = String(detail && detail.annotationId || '');
    var annotation = activeAnnotations.find(function (item) { return item.id === id; });
    var panel = el('pdf-annotation-action');
    var label = el('pdf-annotation-action-label');
    var remove = el('pdf-annotation-action-delete');
    if (!annotation || !panel || !label || !remove) return;
    activePdfAnnotationAction = annotation;
    var kind = annotation.type === 'note' ? '筆記' :
      (annotation.color === 'underline' ? '下劃線' : '高亮');
    label.textContent = kind + '：' + (annotation.quote || '這段文字已有標註');
    remove.textContent = '刪除' + kind;
    panel.hidden = false;
    var x = Number(detail.clientX);
    var y = Number(detail.clientY);
    if (!Number.isFinite(x)) x = Math.round(window.innerWidth / 2);
    if (!Number.isFinite(y)) y = Math.round(window.innerHeight / 2);
    var bounds = panel.getBoundingClientRect();
    var left = Math.max(12, Math.min(x + 12, window.innerWidth - bounds.width - 12));
    var top = Math.max(12, Math.min(y + 12, window.innerHeight - bounds.height - 12));
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }

  async function deleteAnnotationRecord(annotation) {
    if (!annotation || annotationBusy || !currentBookId) return;
    if (activePdfAnnotationAction && activePdfAnnotationAction.id === annotation.id) closePdfAnnotationAction();
    if (!window.confirm(annotation.type === 'bookmark' ? '確定刪除這個書籤嗎？' : '確定刪除這筆標註嗎？')) return;
    annotationBusy = true;
    try {
      var store = await libraryStorePromise;
      await store.deleteAnnotation(annotation.id, currentBookId);
      activeAnnotations = activeAnnotations.filter(function (item) { return item.id !== annotation.id; });
      if(pdfReader&&annotation.type!=='bookmark')await pdfReader.deleteAnnotation(annotation.id);
      else if(view&&annotation.type!=='bookmark')await view.deleteAnnotation({value:annotation.cfi});
      renderAnnotationList();
      renderBookmarkList();
      syncBookmarkButton();
      setText('reader-status', annotation.type === 'bookmark' ? '書籤已從雲端 D1 刪除。' : '標註已從雲端 D1 刪除。');
    } catch (error) {
      setText('reader-status', '刪除標註失敗：' + (error.message || String(error)));
    } finally {
      annotationBusy = false;
    }
  }

  function bindAnnotationControls() {
    var toolbar = annotationToolbar();
    if (!toolbar) return;
    var bookmarkButton = el('reader-bookmark-toggle');
    var footnoteClose = el('reader-footnote-close');
    if (bookmarkButton) bookmarkButton.addEventListener('click', toggleCurrentBookmark);
    if (footnoteClose) footnoteClose.addEventListener('click', closeFootnotePopover);
    // PDF.js selection can be lost by the browser's compatibility mouse/click
    // sequence after a pointer interaction. Dispatch toolbar actions on the
    // matching pointerup instead, while retaining click activation for keyboard
    // and assistive-technology users.
    var pointerButton = null;
    var pointerHandled = new WeakSet();
    function activateSelectionButton(button) {
      if (!button || button.disabled) return;
      var color = button.getAttribute('data-highlight-color');
      if (color) {
        addHighlight(color);
      } else if (button.id === 'selection-add-underline') {
        addHighlight('underline', true);
      } else if (button.id === 'selection-add-note') {
        openNoteComposer(null);
      } else if (button.id === 'selection-dismiss') {
        hideSelectionToolbar(true);
      }
    }
    // Match pointerdown and pointerup to the same button so drag-outs never activate an action.
    toolbar.addEventListener('pointerdown', function (event) {
      event.stopPropagation();
      var button = event.target && event.target.closest ? event.target.closest('button') : null;
      pointerButton = button && toolbar.contains(button) ? button : null;
    }, true);
    toolbar.addEventListener('pointerup', function (event) {
      event.stopPropagation();
      var button = event.target && event.target.closest ? event.target.closest('button') : null;
      var pressed = pointerButton;
      pointerButton = null;
      if (!button || button !== pressed || button.disabled) return;
      event.preventDefault();
      pointerHandled.add(button);
      window.setTimeout(function () { pointerHandled.delete(button); }, 0);
      activateSelectionButton(button);
    }, true);
    toolbar.addEventListener('pointercancel', function () { pointerButton = null; }, true);
    toolbar.addEventListener('click', function (event) {
      var button = event.target && event.target.closest ? event.target.closest('button') : null;
      if (!button || !toolbar.contains(button)) return;
      event.preventDefault();
      event.stopPropagation();
      // Pointer activation was already handled on pointerup. detail === 0 is
      // reserved for keyboard and assistive-technology click activation.
      if (event.detail !== 0 || pointerHandled.has(button)) return;
      activateSelectionButton(button);
    }, true);
    el('annotation-note-cancel').addEventListener('click', closeNoteComposer);
    el('annotation-note-save').addEventListener('click', saveNoteFromComposer);
    el('annotation-note-delete').addEventListener('click', function () {
      var item = editingAnnotation;
      closeNoteComposer();
      if (item) deleteAnnotationRecord(item);
    });
    var pdfActionPanel = el('pdf-annotation-action');
    var pdfActionDelete = el('pdf-annotation-action-delete');
    var pdfActionClose = el('pdf-annotation-action-close');
    if (pdfActionDelete) pdfActionDelete.addEventListener('click', function () {
      var annotation = activePdfAnnotationAction;
      closePdfAnnotationAction();
      if (annotation) deleteAnnotationRecord(annotation);
    });
    if (pdfActionClose) pdfActionClose.addEventListener('click', closePdfAnnotationAction);
    document.addEventListener('pointerdown', function (event) {
      if (pdfActionPanel && !pdfActionPanel.hidden && !pdfActionPanel.contains(event.target)) closePdfAnnotationAction();
    }, true);
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') closePdfAnnotationAction();
    });
    el('annotation-list-toggle').addEventListener('click', function () {
      var panel = el('annotation-panel');
      panel.hidden = !panel.hidden;
      el('annotation-list-toggle').setAttribute('aria-expanded', panel.hidden ? 'false' : 'true');
    });
    el('annotation-refresh').addEventListener('click', async function () {
      if (!currentBookId) return;
      try {
        var store = await libraryStorePromise;
        activeAnnotations = await store.listAnnotations(currentBookId);
        activeAnnotations.forEach(function (annotation) {
          if (annotation.type === 'bookmark' && /^frame-fixed:\d+$/.test(annotation.cfi)) {
            annotation.sectionIndex = Number(annotation.cfi.split(':')[1]);
          } else {
            var nav = view && view.resolveNavigation(annotation.cfi);
            annotation.sectionIndex = nav && nav.index;
          }
        });
        renderAnnotationList();
        renderBookmarkList();
        syncBookmarkButton();
        setText('reader-status', '已重新整理本書標註與書籤。');
      } catch (error) {
        setText('reader-status', '讀取標註失敗：' + (error.message || String(error)));
      }
    });
  }

  function titleText(value) {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') {
      return value['zh-Hant'] || value.zh || value.en || value[Object.keys(value)[0]] || '未命名書籍';
    }
    return '未命名書籍';
  }
  function tocChildren(item) {
    if (!item || typeof item !== 'object') return [];
    if (Array.isArray(item.subitems)) return item.subitems;
    if (Array.isArray(item.children)) return item.children;
    return [];
  }
  var tocBuildSequence = 0;
  function scheduleReaderFrame(callback) {
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(callback);
    } else {
      window.setTimeout(callback, 16);
    }
  }
  function populateTOC(items) {
    var select = el('toc-select');
    var tree = el('toc-tree');
    if (!select || !tree) return;

    var buildId = ++tocBuildSequence;
    var roots = Array.isArray(items) ? items : [];
    select.textContent = '';
    tree.textContent = '';
    select.disabled = true;

    if (!roots.length) {
      var empty = document.createElement('p');
      empty.className = 'toc-tree-empty';
      empty.textContent = '這本書沒有可用目錄';
      tree.appendChild(empty);
      var emptyOption = document.createElement('option');
      emptyOption.value = '';
      emptyOption.textContent = '這本書沒有可用目錄';
      select.appendChild(emptyOption);
      return;
    }

    var list = document.createElement('ul');
    list.className = 'toc-tree-list';
    tree.appendChild(list);
    var stack = [];
    for (var rootIndex = roots.length - 1; rootIndex >= 0; rootIndex--) {
      stack.push({ item: roots[rootIndex], parent: list, depth: 0, itemIndex: rootIndex });
    }

    var rendered = 0;
    var startedAt = window.performance && performance.now ? performance.now() : Date.now();
    function processBatch() {
      if (buildId !== tocBuildSequence) return;
      var processed = 0;
      while (stack.length && processed < 48) {
        var task = stack.pop();
        var item = task.item;
        if (!item || typeof item !== 'object') continue;
        var parent = task.parent;
        var depth = task.depth;
        var itemIndex = task.itemIndex;
        var children = tocChildren(item);
        let href = item.href ? String(item.href) : '';
        let label = titleText(item.label);

        let entry = document.createElement('li');
        entry.className = 'toc-tree-item';
        entry.dataset.depth = String(depth);
        var row = document.createElement('div');
        row.className = 'toc-tree-row';

        let disclosure = null;
        if (children.length) {
          disclosure = document.createElement('button');
          disclosure.type = 'button';
          disclosure.className = 'toc-tree-disclosure';
          disclosure.textContent = '›';
          disclosure.setAttribute('aria-expanded', 'false');
          disclosure.setAttribute('aria-label', '展開「' + label + '」子目錄');
          disclosure.addEventListener('click', function () {
            var expanded = entry.classList.toggle('is-expanded');
            disclosure.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            disclosure.textContent = expanded ? '⌄' : '›';
            disclosure.setAttribute('aria-label', (expanded ? '收合「' : '展開「') + label + '」子目錄');
          });
          row.appendChild(disclosure);
        } else {
          var spacer = document.createElement('span');
          spacer.className = 'toc-tree-disclosure-spacer';
          row.appendChild(spacer);
        }

        let chapter = href ? document.createElement('button') : document.createElement('span');
        if (href) {
          chapter.type = 'button';
          chapter.className = 'toc-tree-link';
          chapter.addEventListener('click', function () {
            tree.querySelectorAll('.toc-tree-link.is-current').forEach(function (node) {
              node.classList.remove('is-current');
              node.removeAttribute('aria-current');
            });
            chapter.classList.add('is-current');
            chapter.setAttribute('aria-current', 'location');
            select.value = href;
            if (view) {
              view.goTo(href).catch(function (error) {
                setText('reader-status', '無法開啟這個章節：' + (error.message || String(error)));
              });
            }
            if (isReaderDrawerLayout()) {
              if (typeof window.frameReaderCloseSidebar === 'function') {
                window.frameReaderCloseSidebar();
              } else {
                var sidebar = el('reader-sidebar');
                var toggle = el('reader-sidebar-toggle');
                var backdrop = el('reader-sidebar-backdrop');
                if (sidebar) sidebar.classList.remove('is-open');
                if (toggle) toggle.setAttribute('aria-expanded', 'false');
                if (backdrop) backdrop.hidden = true;
              }
            }
          });
        } else {
          chapter.className = 'toc-tree-label';
        }
        chapter.textContent = label;
        chapter.title = label;
        row.appendChild(chapter);
        entry.appendChild(row);

        if (children.length) {
          var nested = document.createElement('ul');
          nested.className = 'toc-tree-children';
          var expandAtStart = depth === 0 && roots.length === 1 && itemIndex === 0;
          nested.hidden = !expandAtStart;
          if (expandAtStart) {
            entry.classList.add('is-expanded');
            if (disclosure) {
              disclosure.textContent = '⌄';
              disclosure.setAttribute('aria-expanded', 'true');
              disclosure.setAttribute('aria-label', '收合「' + label + '」子目錄');
            }
          }
          entry.appendChild(nested);
          for (var childIndex = children.length - 1; childIndex >= 0; childIndex--) {
            stack.push({
              item: children[childIndex],
              parent: nested,
              depth: depth + 1,
              itemIndex: childIndex
            });
          }
        }
        parent.appendChild(entry);
        if (href) {
          var option = document.createElement('option');
          option.value = href;
          option.textContent = label;
          select.appendChild(option);
        }
        rendered++;
        processed++;
      }

      if (stack.length) {
        scheduleReaderFrame(processBatch);
      } else {
        select.disabled = rendered === 0;
        if (!rendered) {
          var noEntries = document.createElement('p');
          noEntries.className = 'toc-tree-empty';
          noEntries.textContent = '這本書沒有可用目錄';
          tree.appendChild(noEntries);
          var noEntriesOption = document.createElement('option');
          noEntriesOption.value = '';
          noEntriesOption.textContent = '這本書沒有可用目錄';
          select.appendChild(noEntriesOption);
        }
        var elapsed = ((window.performance && performance.now ? performance.now() : Date.now()) - startedAt) / 1000;
        console.info('[FRAME Reader] TOC rendered in batches:', {
          items: rendered,
          seconds: Number(elapsed.toFixed(2))
        });
      }
    }

    // Yield before touching the tree. The first chapter can start laying out
    // while the sidebar TOC is progressively populated in small batches.
    scheduleReaderFrame(processBatch);
  }
  async function flushLibraryProgress() {
    if (progressSaveTimer) {
      clearTimeout(progressSaveTimer);
      progressSaveTimer = null;
    }
    if (progressFlushPromise) {
      await progressFlushPromise;
      if (pendingProgress && pendingProgressBookId) return flushLibraryProgress();
      return;
    }
    if (!pendingProgress || !pendingProgressBookId) return;
    var bookId = pendingProgressBookId;
    var patch = pendingProgress;
    pendingProgress = null;
    pendingProgressBookId = null;
    var task = (async function () {
      try {
        var store = await libraryStorePromise;
        var book = await store.getBook(bookId);
        if (book) {
          var updated = await store.updateBook(bookId, {
            progress: Object.assign({}, book.progress || {}, patch),
            lastOpenedAt: Date.now()
          });
          console.info('[FRAME Reader] Cloud reading position saved:', {
            index: Number.isInteger(updated.progress?.index) ? updated.progress.index : null,
            percent: Number(updated.progress?.percent) || 0
          });
        }
      } catch (error) {
        console.warn('FRAME Reader could not save cloud progress:', error);
        setText('reader-status', '雲端閱讀位置保存失敗，請檢查連線後重新載入。');
      }
    })();
    progressFlushPromise = task;
    try {
      await task;
    } finally {
      if (progressFlushPromise === task) progressFlushPromise = null;
    }
    if (pendingProgress && pendingProgressBookId) return flushLibraryProgress();
  }
  window.FRAME_READER_FLUSH_BEFORE_RETURN = flushLibraryProgress;
  function queueLibraryProgress(patch) {
    if (!currentBookId) return;
    pendingProgressBookId = currentBookId;
    pendingProgress = Object.assign({}, pendingProgress || {}, patch);
    if (progressSaveTimer) clearTimeout(progressSaveTimer);
    progressSaveTimer = setTimeout(function () {
      flushLibraryProgress();
    }, 1000);
  }
  function setReaderProgressMeter(name, percent) {
    var value = Math.max(0, Math.min(100, Number(percent) || 0));
    var bar = el(name + '-bar');
    var track = el(name + '-track');
    setText(name + '-percent', Math.round(value) + '%');
    if (bar) bar.style.width = value + '%';
    if (track) track.setAttribute('aria-valuenow', String(Math.round(value)));
  }

  function textOffsetBeforeElement(doc, element) {
    if (!doc || !element || !element.nodeType) return 0;
    var root = doc.body || doc.documentElement;
    if (!root || element === root) return 0;
    try {
      var range = doc.createRange();
      range.selectNodeContents(root);
      range.setEndBefore(element);
      return range.toString().length;
    } catch (error) {
      return 0;
    }
  }

  function textOffsetAtRange(doc, range) {
    if (!doc || !range || !range.startContainer) return null;
    var root = doc.body || doc.documentElement;
    if (!root) return null;
    try {
      var position = doc.createRange();
      position.selectNodeContents(root);
      position.setEnd(range.startContainer, range.startOffset);
      return position.toString().length;
    } catch (error) {
      return null;
    }
  }

  function chapterProgressFromTOC(detail) {
    var book = view && view.book;
    var item = detail && detail.tocItem;
    var index = Number(detail && detail.index);
    var range = detail && detail.range;
    if (!book || !item || !item.href || !range || !Number.isInteger(index) ||
        typeof book.resolveHref !== 'function' || !Array.isArray(book.sections)) return null;

    var doc = range.startContainer && range.startContainer.ownerDocument;
    if (!doc) return null;
    if (!readerProgressHelpers || typeof readerProgressHelpers.flattenTOC !== 'function') return null;
    var items = readerProgressHelpers.flattenTOC(book.toc || []);
    var href = String(item.href);
    var itemIndex = items.findIndex(function (entry) { return entry.href === href; });
    if (itemIndex < 0) return null;
    var nextItem = items.slice(itemIndex + 1).find(function (entry) {
      return entry.href && entry.href !== href;
    });

    var start = book.resolveHref(href);
    var end = nextItem ? book.resolveHref(nextItem.href) : null;
    if (!start || !Number.isInteger(start.index) || start.index > index) return null;

    var sections = book.sections;
    var weights = sections.map(function (section) {
      return section && section.linear !== 'no' && Number(section.size) > 0
        ? Number(section.size) : 0;
    });
    var totalSize = weights.reduce(function (sum, size) { return sum + size; }, 0);
    if (!(totalSize > 0) || !weights[index]) return null;

    var prefix = [0];
    weights.forEach(function (size) { prefix.push(prefix[prefix.length - 1] + size); });
    var root = doc.body || doc.documentElement;
    var textLength = root && root.textContent ? root.textContent.length : 0;
    if (!textLength) return null;

    var currentOffset = textOffsetAtRange(doc, range);
    if (currentOffset == null) return null;
    var currentLocal = Math.max(0, Math.min(1, currentOffset / textLength));

    var startLocal = 0;
    if (start.index === index) {
      var startAnchor = typeof start.anchor === 'function' ? start.anchor(doc) : null;
      if (startAnchor && startAnchor.nodeType) {
        startLocal = Math.max(0, Math.min(1, textOffsetBeforeElement(doc, startAnchor) / textLength));
      }
    }

    var endIndex = end && Number.isInteger(end.index) ? end.index : sections.length;
    var endLocal = 0;
    if (endIndex === index) {
      var endAnchor = typeof end.anchor === 'function' ? end.anchor(doc) : null;
      if (endAnchor && endAnchor.nodeType) {
        endLocal = Math.max(0, Math.min(1, textOffsetBeforeElement(doc, endAnchor) / textLength));
      }
    }
    if (endIndex < index || endIndex < start.index || endIndex > sections.length) return null;

    var startPosition = prefix[start.index] + weights[start.index] * startLocal;
    var endPosition = endIndex === sections.length
      ? totalSize
      : prefix[endIndex] + weights[endIndex] * endLocal;
    var currentPosition = prefix[index] + weights[index] * currentLocal;
    if (!(endPosition > startPosition)) return null;
    return Math.max(0, Math.min(100,
      ((currentPosition - startPosition) / (endPosition - startPosition)) * 100));
  }

  function updateLocation(detail) {
    if (!detail || restoring) return;
    var progressPatch = {};
    var book = view && view.book;
    var bookPercent = null;

    if (typeof detail.fraction === 'number' && isFinite(detail.fraction)) {
      bookPercent = Math.max(0, Math.min(100, detail.fraction * 100));
    } else if (book && Array.isArray(book.sections) && Number.isInteger(detail.index) && book.sections.length) {
      bookPercent = Math.max(0, Math.min(100, ((detail.index + 1) / book.sections.length) * 100));
    }

    var tocItem = detail.tocItem;
    var chapterName = tocItem && tocItem.label
      ? titleText(tocItem.label)
      : (Number.isInteger(detail.index) ? '第 ' + (detail.index + 1) + ' 節' : '閱讀位置已更新');

    if (bookPercent != null) {
      var roundedBookPercent = Math.round(bookPercent);
      setText('progress-percent', '全書 ' + roundedBookPercent + '%');
      setReaderProgressMeter('reader-book-progress', bookPercent);
      progressPatch.percent = roundedBookPercent;
      progressPatch.label = chapterName;
    }

    var chapterPercent = chapterProgressFromTOC(detail);
    var isReflowableEpub = !!(book && view && !view.isFixedLayout &&
      Array.isArray(book.sections) && book.sections.length);
    var chapterLabel = tocItem && tocItem.href ? '本章進度' : '本節進度';
    if (chapterPercent == null && isReflowableEpub &&
        typeof detail.sectionFraction === 'number' && isFinite(detail.sectionFraction)) {
      chapterPercent = Math.max(0, Math.min(100, detail.sectionFraction * 100));
    }
    // Very short spine sections can produce NaN from the paginated renderer's
    // page-count denominator. Fall back to the visible text position so an
    // EPUB still has a useful section meter rather than silently hiding it.
    if (chapterPercent == null && isReflowableEpub && detail.range && detail.range.startContainer) {
      var chapterDoc = detail.range.startContainer.ownerDocument;
      var chapterRoot = chapterDoc && (chapterDoc.body || chapterDoc.documentElement);
      var chapterLength = chapterRoot && chapterRoot.textContent ? chapterRoot.textContent.length : 0;
      var chapterOffset = textOffsetAtRange(chapterDoc, detail.range);
      if (chapterLength > 0 && chapterOffset != null) {
        chapterPercent = Math.max(0, Math.min(100, chapterOffset / chapterLength * 100));
      }
    }
    var chapterRow = el('reader-chapter-progress-row');
    if (chapterPercent != null) {
      if (chapterRow) chapterRow.hidden = false;
      setText('reader-chapter-progress-label', chapterLabel);
      setReaderProgressMeter('reader-chapter-progress', chapterPercent);
    } else if (chapterRow) {
      chapterRow.hidden = true;
    }
    setText('progress-detail', chapterName);

    if (detail.cfi) {
      progressPatch.cfi = detail.cfi;
      setText('reader-status', '閱讀位置正在保存至雲端 D1……');
    }
    if (typeof detail.index === 'number') progressPatch.index = detail.index;
    currentLocation = {
      cfi: detail.cfi || (view && view.isFixedLayout && Number.isInteger(detail.index)
        ? 'frame-fixed:' + detail.index : ''),
      index: Number.isInteger(detail.index) ? detail.index : null,
      percent: bookPercent == null ? 0 : Math.round(bookPercent),
      label: (progressPatch.label || '閱讀位置') + (bookPercent == null
        ? '' : ' · ' + Math.round(bookPercent) + '%')
    };
    syncBookmarkButton();
    if (Object.keys(progressPatch).length) queueLibraryProgress(progressPatch);
  }
  function makeLoader(zip) {
    return {
      loadText: function (name) {
        var entry = zip.file(name);
        return entry ? entry.async('string') : Promise.resolve(null);
      },
      loadBlob: function (name, type) {
        var entry = zip.file(name);
        if (!entry) return Promise.resolve(null);
        return entry.async('uint8array').then(function (bytes) {
          return new Blob([bytes], { type: type || 'application/octet-stream' });
        });
      },
      getSize: function (name) {
        var entry = zip.file(name);
        return entry && entry._data && typeof entry._data.uncompressedSize === 'number' ? entry._data.uncompressedSize : 0;
      }
    };
  }
  function loadAppearance(savedValue) {
    Object.assign(appearance, {
      fontScale: '1', lineHeight: '1.65', verticalMargin: '16', horizontalMargin: '7',
      fontFamily: 'original', fontWeight: 'original', paragraphSpacing: 'original', textAlign: 'original',
      readingMode: 'paginated', pageLayout: '2', comicReadingMode: 'paginated',
      comicPageLayout: '2', comicReadingDirection: 'auto', comicImageFit: 'fit-page', pdfFit: 'width', pdfRotation: '0', pdfFlow: 'paginated', pdfPageLayout: 'single', backdrop: 'slate', theme: 'sepia'
    });
    var value = savedValue && typeof savedValue === 'object' ? savedValue : {};
    if (value && typeof value === 'object') {
      if (['0.9', '1', '1.1', '1.2', '1.3'].indexOf(String(value.fontScale)) !== -1) appearance.fontScale = String(value.fontScale);
      if (['1.45', '1.65', '1.85', '2'].indexOf(String(value.lineHeight)) !== -1) appearance.lineHeight = String(value.lineHeight);
      if (['8', '16', '24', '32', '40', '48', '64'].indexOf(String(value.verticalMargin)) !== -1) appearance.verticalMargin = String(value.verticalMargin);
      if (['4', '7', '10', '13', '16', '20'].indexOf(String(value.horizontalMargin)) !== -1) appearance.horizontalMargin = String(value.horizontalMargin);
      if (['original', 'serif', 'sans'].indexOf(String(value.fontFamily)) !== -1) appearance.fontFamily = String(value.fontFamily);
      if (['original', 'normal', 'medium'].indexOf(String(value.fontWeight)) !== -1) appearance.fontWeight = String(value.fontWeight);
      if (['original', 'compact', 'standard', 'loose'].indexOf(String(value.paragraphSpacing)) !== -1) appearance.paragraphSpacing = String(value.paragraphSpacing);
      if (['original', 'left', 'justify'].indexOf(String(value.textAlign)) !== -1) appearance.textAlign = String(value.textAlign);
      if (['paginated', 'scrolled'].indexOf(String(value.readingMode)) !== -1) appearance.readingMode = String(value.readingMode);
      if (['1', '2'].indexOf(String(value.pageLayout)) !== -1) appearance.pageLayout = String(value.pageLayout);
      if (['paginated', 'scrolled'].indexOf(String(value.comicReadingMode)) !== -1) appearance.comicReadingMode = String(value.comicReadingMode);
      if (['1', '2'].indexOf(String(value.comicPageLayout)) !== -1) appearance.comicPageLayout = String(value.comicPageLayout);
      if (['auto', 'ltr', 'rtl'].indexOf(String(value.comicReadingDirection)) !== -1) appearance.comicReadingDirection = String(value.comicReadingDirection);
      if (['fit-page', 'fit-width'].indexOf(String(value.comicImageFit)) !== -1) appearance.comicImageFit = String(value.comicImageFit);
      if (['width', 'page', 'height'].indexOf(String(value.pdfFit)) !== -1) appearance.pdfFit = String(value.pdfFit);
      if (['0', '90', '180', '270'].indexOf(String(value.pdfRotation)) !== -1) appearance.pdfRotation = String(value.pdfRotation);
      if (['paginated', 'scrolled'].indexOf(String(value.pdfFlow)) !== -1) appearance.pdfFlow = String(value.pdfFlow);
      if (['single', 'double'].indexOf(String(value.pdfPageLayout)) !== -1) appearance.pdfPageLayout = String(value.pdfPageLayout);
      if (['wood', 'linen', 'slate'].indexOf(String(value.backdrop)) !== -1) appearance.backdrop = String(value.backdrop);
      if (!value.verticalMargin && !value.horizontalMargin && ['8', '16', '24'].indexOf(String(value.margin)) !== -1) {
        appearance.verticalMargin = String(value.margin);
        appearance.horizontalMargin = ({ '8': '4', '16': '7', '24': '10' })[String(value.margin)];
      }
      if (Object.prototype.hasOwnProperty.call(THEMES, value.theme)) appearance.theme = value.theme;
    }
    el('font-scale').value = appearance.fontScale;
    el('line-height').value = appearance.lineHeight;
    el('vertical-margin').value = appearance.verticalMargin;
    el('horizontal-margin').value = appearance.horizontalMargin;
    el('font-family').value = appearance.fontFamily;
    el('font-weight').value = appearance.fontWeight;
    el('paragraph-spacing').value = appearance.paragraphSpacing;
    el('text-align').value = appearance.textAlign;
    el('reading-mode').value = appearance.readingMode;
    el('page-layout').value = appearance.pageLayout;
    el('comic-reading-mode').value = appearance.comicReadingMode;
    el('comic-page-layout').value = appearance.comicPageLayout;
    el('comic-reading-direction').value = appearance.comicReadingDirection;
    el('comic-image-fit').value = appearance.comicImageFit;
    updateThemeButtons();
    updateBackdropButtons();
    updateLayoutControlState();
  }
  function saveAppearance() {
    if (!currentBookId) {
      setText('appearance-status', '請從雲端書架開啟已索引的書籍。');
      return;
    }
    setText('appearance-status', '外觀設定正在保存至雲端 D1……');
    libraryStorePromise.then(function (store) {
      return store.updateBook(currentBookId, { appearance: Object.assign({}, appearance) });
    }).then(function () {
      setText('appearance-status', '外觀設定已保存至雲端，可在其他裝置繼續使用。');
    }).catch(function (error) {
      setText('appearance-status', '雲端保存失敗：' + (error && error.message ? error.message : String(error)));
      console.error(error);
    });
  }
  function updateThemeButtons() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-theme]'), function (button) {
      button.setAttribute('aria-pressed', button.getAttribute('data-theme') === appearance.theme ? 'true' : 'false');
    });
  }
  function updateBackdropButtons() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-backdrop]'), function (button) {
      button.setAttribute('aria-pressed', button.getAttribute('data-backdrop') === appearance.backdrop ? 'true' : 'false');
    });
  }
  function documentStyleText() {
    var theme = THEMES[appearance.theme];
    var scale = Number(appearance.fontScale);
    var line = Number(appearance.lineHeight);
    var rules = [
      ':root { color-scheme: ' + theme.colorScheme + ' !important; font-size: ' + Math.round(scale * 100) + '% !important; background-color: ' + theme.background + ' !important; color: ' + theme.foreground + ' !important; }',
      'html, body { background-color: ' + theme.background + ' !important; color: ' + theme.foreground + ' !important; }',
      'body { line-height: ' + line + ' !important; }',
      'body p, body li, body blockquote, body dd, body dt { line-height: ' + line + ' !important; }',
      'body, body *:not(img):not(svg):not(video):not(canvas):not(iframe) { color: ' + theme.foreground + ' !important; }',
      'body *:not(img):not(svg):not(video):not(canvas):not(iframe) { background-color: transparent !important; }',
      'img, svg, video, canvas { max-width: 100%; }'
    ];

    var fontFamilies = {
      serif: 'ui-serif, "Songti TC", "Songti SC", "Noto Serif CJK TC", "PMingLiU", serif',
      sans: '-apple-system, BlinkMacSystemFont, "PingFang TC", "Noto Sans CJK TC", sans-serif'
    };
    if (fontFamilies[appearance.fontFamily]) {
      rules.push('body, body p, body h1, body h2, body h3, body h4, body h5, body h6, body li, body blockquote, body dd, body dt { font-family: ' + fontFamilies[appearance.fontFamily] + ' !important; }');
    }

    if (appearance.fontWeight !== 'original') {
      var weight = appearance.fontWeight === 'medium' ? '500' : '400';
      rules.push('body p, body li, body blockquote, body dd, body dt { font-weight: ' + weight + ' !important; }');
    }

    var paragraphSpacing = {
      compact: '0.4em',
      standard: '0.8em',
      loose: '1.2em'
    };
    if (paragraphSpacing[appearance.paragraphSpacing]) {
      rules.push('body p { margin-block-end: ' + paragraphSpacing[appearance.paragraphSpacing] + ' !important; }');
    }

    if (appearance.textAlign !== 'original') {
      var alignment = appearance.textAlign === 'justify' ? 'justify' : 'left';
      rules.push('body p, body li, body blockquote, body dd, body dt { text-align: ' + alignment + ' !important; }');
    }

    return rules.join('\n');
  }
  function applyDocumentAppearance(doc) {
    if (!doc || !doc.documentElement || !doc.head) return;
    var style = doc.getElementById('frame-reader-user-appearance');
    if (!style) {
      style = doc.createElement('style');
      style.id = 'frame-reader-user-appearance';
      doc.head.appendChild(style);
    }
    style.textContent = documentStyleText();
  }
  function updateReadingModeNote() {
    var note = el('reading-mode-note');
    if (!note) return;
    if (view && view.isFixedLayout) {
      if (appearance.comicReadingMode === 'scrolled') {
        note.textContent = '直式長卷：圖片依螢幕寬度垂直串接，接近可視區時才載入頁面。';
      } else if (appearance.comicPageLayout === '2') {
        note.textContent = '雙頁優先：桌面與平板橫向呈現跨頁，手機直向自動單頁；閱讀方向預設依檔案 metadata，也可手動切換。';
      } else {
        note.textContent = '單頁翻頁：所有裝置一次顯示一頁，適合逐頁閱讀。';
      }
    } else if (!view) {
      note.textContent = '圖像閱讀設定會在載入 CBZ 或固定版面 EPUB 後啟用。';
    } else if (appearance.readingMode === 'scrolled') {
      note.textContent = '連續捲動模式；左右外側留白設定只在分頁模式生效。';
    } else if (appearance.pageLayout === '2') {
      note.textContent = '雙頁優先：橫向寬螢幕呈現雙頁，中央頁縫固定為 7%；左右留白由上方設定控制。直向畫面自動切回單頁。';
    } else {
      note.textContent = '單頁翻頁模式；頁面外側左右留白由上方設定控制。';
    }
  }
  function updateLayoutControlState() {
    var fixed = !!(view && view.isFixedLayout);
    el('reading-mode').disabled = fixed;
    el('page-layout').disabled = fixed;
    el('comic-reading-mode').disabled = !fixed;
    el('comic-page-layout').disabled = !fixed;
    el('comic-reading-direction').disabled = !fixed;
    el('comic-image-fit').disabled = !fixed || appearance.comicReadingMode === 'scrolled';
    updateReadingModeNote();
  }
  function applyFoliatePageTheme(theme) {
    if (!view || !theme) return;
    [view, view.renderer].forEach(function (target) {
      if (!target || !target.style || typeof target.style.setProperty !== 'function') return;
      target.style.setProperty('--frame-reader-page-background', theme.background);
      target.style.setProperty('--frame-reader-page-foreground', theme.foreground);
    });
  }

  function applyAppearance() {
    var theme = THEMES[appearance.theme] || THEMES.sepia;
    var viewport = el('reader-viewport');
    viewport.dataset.theme = appearance.theme;
    viewport.dataset.backdrop = appearance.backdrop;
    viewport.dataset.comicFlow = appearance.comicReadingMode;
    viewport.style.backgroundColor = theme.background;
    viewport.style.color = theme.foreground;

    // The paginator's outer page surface lives in its own shadow tree.
    // Set the palette on both Foliate hosts so its background follows the theme.
    applyFoliatePageTheme(theme);

    if (view && view.renderer && !view.isFixedLayout) {
      // Keep the axes independent: vertical margin stays in pixels,
      // while the two-page gutter is fixed at 7% and outer margins stay adjustable.
      view.renderer.setAttribute('margin', appearance.verticalMargin + 'px');
      // Keep the page gutter consistent; the user setting now controls only outer margins.
      view.renderer.setAttribute('gap', '7%');
      view.renderer.setAttribute('outer-margin', appearance.horizontalMargin + '%');
      if (appearance.readingMode === 'scrolled') {
        view.renderer.setAttribute('flow', 'scrolled');
      } else {
        view.renderer.removeAttribute('flow');
      }
      view.renderer.setAttribute('max-column-count', appearance.pageLayout);
      try {
        view.renderer.getContents().forEach(function (item) {
          applyDocumentAppearance(item.doc);
        });
      } catch (e) {}
      if (typeof view.renderer.render === 'function') {
        view.renderer.render();
      }
    } else if (view && view.renderer && view.isFixedLayout) {
      var activeRenderer = view.renderer;
      var directionTask = typeof activeRenderer.setReadingDirection === 'function'
        ? activeRenderer.setReadingDirection(appearance.comicReadingDirection)
        : Promise.resolve();
      Promise.resolve(directionTask).then(function () {
        if (view && view.renderer === activeRenderer && typeof activeRenderer.setPageLayout === 'function') {
          return activeRenderer.setPageLayout(appearance.comicPageLayout);
        }
      }).catch(console.error);
      if (typeof activeRenderer.setFlow === 'function') {
        activeRenderer.setFlow(appearance.comicReadingMode);
      }
      activeRenderer.setAttribute('zoom', appearance.comicImageFit);
    }
    updateThemeButtons();
    updateBackdropButtons();
    updateReadingModeNote();
  }
  function setAppearance(name, value) {
    appearance[name] = String(value);
    saveAppearance();
    applyAppearance();
    updateLayoutControlState();
  }
  function normalizedZipPath(base, href) {
    var raw = String(href || '').split('#')[0].split('?')[0].replace(/\\/g, '/');
    try { raw = decodeURIComponent(raw); } catch (error) {}
    var parts = (String(base || '') + raw).split('/');
    var clean = [];
    parts.forEach(function (part) {
      if (!part || part === '.') return;
      if (part === '..') clean.pop();
      else clean.push(part);
    });
    return clean.join('/');
  }

  async function makeMacCoverThumbnail(blob) {
    if (!(blob instanceof Blob) || !blob.size || blob.size > 15 * 1024 * 1024) return null;
    var bitmap;
    try {
      bitmap = await createImageBitmap(blob);
      var width = bitmap.width || bitmap.displayWidth;
      var height = bitmap.height || bitmap.displayHeight;
      if (!width || !height || width * height > 150000000) return null;
      var scale = Math.min(1, 480 / Math.max(width, height));
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      var context = canvas.getContext('2d', { alpha: false });
      if (!context) return null;
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      var output = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/webp', 0.82); });
      if (!output || !output.size || output.size > 2 * 1024 * 1024) {
        output = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/jpeg', 0.82); });
      }
      return output && output.size && output.size <= 2 * 1024 * 1024 ? output : null;
    } catch (error) {
      console.info('[FRAME Ebook] EPUB 封面縮圖略過：', error);
      return null;
    } finally {
      try { if (bitmap) bitmap.close(); } catch (error) {}
    }
  }

  async function saveMacEpubCover(zip, bookId, initialRecord) {
    if (!window.FRAME_LOCAL_APP || !bookId || (initialRecord && initialRecord.coverBlob)) return;
    try {
      var containerEntry = zip.file('META-INF/container.xml');
      if (!containerEntry) return;
      var containerText = await containerEntry.async('string');
      var containerXml = new DOMParser().parseFromString(containerText, 'application/xml');
      var rootfile = containerXml.getElementsByTagName('rootfile')[0];
      var opfPath = String(rootfile && rootfile.getAttribute('full-path') || '');
      if (!opfPath || containerXml.getElementsByTagName('parsererror').length) return;
      var opfEntry = zip.file(opfPath);
      if (!opfEntry) return;
      var opfText = await opfEntry.async('string');
      var opfXml = new DOMParser().parseFromString(opfText, 'application/xml');
      if (opfXml.getElementsByTagName('parsererror').length) return;
      var elements = Array.from(opfXml.getElementsByTagName('*'));
      var manifest = elements.filter(function (node) { return node.localName === 'item'; });
      var metas = elements.filter(function (node) { return node.localName === 'meta'; });
      var coverId = '';
      metas.some(function (meta) {
        var name = String(meta.getAttribute('name') || '').toLowerCase();
        var property = String(meta.getAttribute('property') || '').toLowerCase();
        if (name === 'cover' || property === 'cover-image') {
          coverId = String(meta.getAttribute('content') || '').trim();
          return !!coverId;
        }
        return false;
      });
      var coverItem = coverId ? manifest.find(function (item) { return item.getAttribute('id') === coverId; }) : null;
      if (!coverItem) coverItem = manifest.find(function (item) {
        return String(item.getAttribute('properties') || '').split(/\s+/).includes('cover-image');
      });
      if (!coverItem) coverItem = manifest.find(function (item) {
        return /^image\//i.test(item.getAttribute('media-type') || '') &&
          /cover|front/i.test(item.getAttribute('href') || '');
      });
      var base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
      var coverPath = coverItem ? normalizedZipPath(base, coverItem.getAttribute('href')) : '';
      var coverEntry = coverPath ? zip.file(coverPath) : null;
      if (!coverEntry) {
        var names = Object.keys(zip.files || {}).filter(function (name) {
          return /\.(?:jpe?g|png|webp|gif|bmp)$/i.test(name) && !zip.files[name].dir;
        });
        var chosen = names.find(function (name) { return /(^|[/_-])(cover|front)([/_.-]|$)/i.test(name); }) || names[0];
        if (chosen) coverEntry = zip.file(chosen);
      }
      if (!coverEntry) return;
      var coverBlob = await coverEntry.async('blob');
      var thumbnail = await makeMacCoverThumbnail(coverBlob);
      if (!thumbnail) return;
      var store = await libraryStorePromise;
      await store.saveLocalBookCover(bookId, thumbnail);
      console.info('[FRAME Ebook] 已保存 EPUB 封面縮圖至本機書架：' + thumbnail.size + ' bytes');
    } catch (error) {
      console.info('[FRAME Ebook] EPUB 封面擷取失敗：', error);
    }
  }

  async function openPdf(record, bookId, initialRecord) {
    activeDeliveryLabel = '';
    await flushLibraryProgress();
    await readingTrackerPromise.then(function (tracker) { return tracker.stop(); });
    if (pdfReader) {
      try { await pdfReader.destroy(); } catch (error) {}
      pdfReader = null;
    }
    if (view) {
      try { view.close(); } catch (error) {}
      view = null;
    }
    currentLocation = null;
    activeAnnotations = [];
    closeFootnotePopover();
    renderAnnotationList();
    renderBookmarkList();
    syncBookmarkButton();
    document.documentElement.dataset.readerFormat = 'pdf';
    setText('reader-status', '正在準備 PDF Range 閱讀……');
    setText('engine-status', 'PDF.js · 按頁 Range 載入');
    el('prev-page').disabled = true;
    el('next-page').disabled = true;
    el('toc-select').disabled = true;

    currentBookId = String(bookId || '');
    if (!/^cloud:[a-f0-9]{64}$/.test(currentBookId)) {
      throw new Error('閱讀室只接受從 Alist／OpenList 掃描索引導入的雲端 PDF。');
    }
    var libraryStore = await libraryStorePromise;
    var libraryRecord = initialRecord || await libraryStore.getBook(currentBookId);
    if (!libraryRecord) throw new Error('無法讀取這份 PDF 的雲端索引與閱讀資料，請返回書架重新開啟。');
    loadAppearance(libraryRecord.appearance || {});
    restoreCfi = null;
    var savedProgress = libraryRecord.progress || {};
    var initialPage = Number.isInteger(savedProgress.index) && savedProgress.index >= 0
      ? savedProgress.index + 1 : 1;
    restoring = true;

    setText('book-title', libraryRecord.manualTitle && libraryRecord.title
      ? libraryRecord.title : (libraryRecord.title || record.fileName || '未命名 PDF'));
    setText('book-author', libraryRecord.manualAuthor && libraryRecord.author
      ? libraryRecord.author : (libraryRecord.author || 'PDF 文件'));
    setText('progress-detail', savedProgress.label || '等待閱讀');
    setReaderProgressMeter('reader-book-progress', Number(savedProgress.percent) || 0);
    setText('progress-percent', '全書 ' + (Number(savedProgress.percent) || 0) + '%');

    var bookmarkButton = el('reader-bookmark-toggle');
    if (bookmarkButton) {
      bookmarkButton.disabled = false;
      bookmarkButton.setAttribute('aria-label', '將目前 PDF 頁面加入書籤');
      bookmarkButton.title = '將目前 PDF 頁面加入書籤';
    }
    var sidebarToggle = el('reader-sidebar-toggle');
    if (sidebarToggle) {
      sidebarToggle.disabled = false;
      sidebarToggle.setAttribute('aria-label', 'PDF 目錄與書籤');
      sidebarToggle.title = '顯示或隱藏 PDF 目錄與書籤';
    }
    var tocTree = el('toc-tree');
    if (tocTree) {
      tocTree.replaceChildren();
      var emptyToc = document.createElement('p');
      emptyToc.className = 'toc-tree-empty';
      emptyToc.textContent = '正在讀取 PDF 內嵌目錄……';
      tocTree.appendChild(emptyToc);
    }

    var sourceModule = await cloudBookSourcePromise;
    var source = await sourceModule.fetchCloudBookFile(libraryRecord, {
      onDeliveryModeChange: function (mode) {
        updateDeliveryLabel({ frameDeliveryMode: mode });
      }
    });
    updateDeliveryLabel(source);
    setText('engine-status', 'PDF.js · 按頁 Range 載入');

    var pdfModule = await import('/assets/pdf-reader.js?v=20261217-pdf-highlight-vertical-bounds-r1');
    setText('reader-status', '正在讀取 PDF 文件資訊與頁面索引……');
    pdfReader = await pdfModule.openPdfReader({
      container: el('reader-viewport'),
      file: source,
      initialPage: initialPage,
      initialFit: appearance.pdfFit,
      initialRotation: appearance.pdfRotation,
      initialFlow: appearance.pdfFlow,
      initialLayout: appearance.pdfPageLayout,
      onSettingsChange: function (settings) {
        if (settings && ["width", "page", "height"].indexOf(String(settings.pdfFit)) !== -1) {
          appearance.pdfFit = String(settings.pdfFit);
        }
        if (settings && ["0", "90", "180", "270"].indexOf(String(settings.pdfRotation)) !== -1) {
          appearance.pdfRotation = String(settings.pdfRotation);
        }
        if (settings && ["paginated", "scrolled"].indexOf(String(settings.pdfFlow)) !== -1) {
          appearance.pdfFlow = String(settings.pdfFlow);
        }
        if (settings && ["single", "double"].indexOf(String(settings.pdfPageLayout)) !== -1) {
          appearance.pdfPageLayout = String(settings.pdfPageLayout);
        }
        saveAppearance();
      },
      onStatus: function (message) {
        setText('reader-status', message);
        setText('engine-status', 'PDF.js · 按頁 Range 載入');
      },
      onOutline: function (entries) {
        var tree = el('toc-tree');
        if (!tree) return;
        tree.replaceChildren();
        var select = el('toc-select');
        if (select) {
          select.replaceChildren();
          var placeholder = document.createElement('option');
          placeholder.value = '';
          placeholder.textContent = entries.length ? '選擇章節' : '此 PDF 沒有內嵌目錄';
          select.appendChild(placeholder);
        }
        if (!entries.length) {
          var empty = document.createElement('p');
          empty.className = 'toc-tree-empty';
          empty.textContent = '這份 PDF 沒有內嵌目錄，可使用頁碼跳轉或全文搜尋。';
          tree.appendChild(empty);
          return;
        }
        entries.forEach(function (entry) {
          var button = document.createElement('button');
          button.type = 'button';
          button.className = 'pdf-outline-item';
          button.style.paddingInlineStart = (10 + Math.min(12, entry.level || 0) * 12) + 'px';
          button.textContent = String(entry.title || '未命名章節');
          button.title = button.textContent + ' · 第 ' + entry.pageNumber + ' 頁';
          button.addEventListener('click', function () {
            if (pdfReader) pdfReader.goTo(entry.pageNumber).catch(function (error) {
              setText('reader-status', '無法跳至 PDF 章節：' + (error.message || String(error)));
            });
          });
          tree.appendChild(button);
          if (select) {
            var option = document.createElement('option');
            option.value = String(entry.pageNumber);
            option.textContent = String(entry.title || '未命名章節');
            select.appendChild(option);
          }
        });
      },
      onTextSelection: capturePdfTextSelection,
      onAnnotationActivate: function (detail) {
        showPdfAnnotationAction(detail);
      },
      onPageChange: function (detail) {
        closePdfAnnotationAction();
        if (currentBookId !== String(bookId || '')) return;
        var percent = Math.max(0, Math.min(100, Number(detail.percent) || 0));
        var rounded = Math.round(percent);
        currentLocation = {
          cfi: 'frame-pdf:' + Number(detail.index || 0),
          index: Number(detail.index || 0),
          percent: rounded,
          label: String(detail.label || 'PDF 閱讀位置') + ' · ' + rounded + '%'
        };
        setText('progress-detail', String(detail.label || 'PDF 閱讀位置'));
        setText('progress-percent', '全書 ' + rounded + '%');
        setReaderProgressMeter('reader-book-progress', percent);
        el('prev-page').disabled = typeof detail.canPrevious === 'boolean' ? !detail.canPrevious : Number(detail.index) <= 0;
        el('next-page').disabled = typeof detail.canNext === 'boolean' ? !detail.canNext : Number(detail.index) >= Number(detail.pageCount) - 1;
        syncBookmarkButton();
        if (!restoring) {
          queueLibraryProgress({
            index: Number(detail.index) || 0,
            percent: rounded,
            label: String(detail.label || 'PDF 閱讀位置'),
            cfi: ''
          });
        }
      }
    });

    restoring = false;
    var pdfAnnotationBookId = currentBookId;
    libraryStore.listAnnotations(pdfAnnotationBookId).then(function (annotations) {
      if (currentBookId !== pdfAnnotationBookId || !pdfReader) return;
      activeAnnotations = (Array.isArray(annotations) ? annotations : []).filter(function (annotation) {
        var cfi=String(annotation.cfi||'');
        return annotation.type==='bookmark'
          ? /^frame-pdf:[0-9]+$/.test(cfi)
          : annotation.type!=='bookmark'&&cfi.indexOf('frame-pdf:ann1:')===0&&!!pdfAnnotationPage(cfi);
      });
      renderAnnotationList();
      renderBookmarkList();
      pdfReader.setAnnotations(activeAnnotations);
      if (activeAnnotations.some(function (annotation) { return annotation.type !== 'bookmark'; })) {
        revealAnnotationManager();
      }
      syncBookmarkButton();
    }).catch(function (error) {
      console.warn('FRAME Reader could not restore PDF bookmarks:', error);
      setText('reader-status', 'PDF 已開啟；雲端筆記與書籤暫時無法載入。');
    });
    var pdfPageCount = Number(pdfReader && pdfReader.pageCount) || 0;
    libraryStore.updateBook(currentBookId, {
      pageCount: pdfPageCount,
      lastOpenedAt: Date.now()
    }).catch(function (error) {
      console.warn('FRAME Reader could not sync PDF metadata:', error);
    });
    setText('reader-status', 'PDF 已開啟。頁面會按需透過 HTTP Range 讀取，閱讀頁碼會同步保存至 D1。');
    setText('engine-status', 'PDF.js · 按頁 Range 載入');
    await readingTrackerPromise.then(function (tracker) {
      return tracker.start({
        id: currentBookId,
        title: libraryRecord.title || record.fileName || '未命名 PDF',
        format: 'PDF'
      });
    });
  }

  async function openEpub(source, name, bookId, initialRecord) {
    if (pdfReader) {
      try { await pdfReader.destroy(); } catch (error) {}
      pdfReader = null;
    }
    delete document.documentElement.dataset.readerFormat;
    var bookmarkButton = el('reader-bookmark-toggle');
    if (bookmarkButton) {
      bookmarkButton.disabled = false;
      bookmarkButton.setAttribute('aria-label', '將目前閱讀位置加入書籤');
      bookmarkButton.title = '將目前閱讀位置加入書籤';
    }
    var sidebarToggle = el('reader-sidebar-toggle');
    if (sidebarToggle) {
      sidebarToggle.disabled = false;
      sidebarToggle.setAttribute('aria-label', '目錄、筆記與書籤');
      sidebarToggle.title = '顯示或隱藏目錄與筆記';
    }
    await flushLibraryProgress();
    await readingTrackerPromise.then(function (tracker) { return tracker.stop(); });
    currentLocation = null;
    activeAnnotations = [];
    closeFootnotePopover();
    renderAnnotationList();
    renderBookmarkList();
    syncBookmarkButton();
    setText('reader-status', '正在讀取書籍封裝與目錄……');
    setText('engine-status', '正在解析書籍');
    el('prev-page').disabled = true;
    el('next-page').disabled = true;
    el('toc-select').disabled = true;
    var isCbz = String(source && source.name || name || '').toLowerCase().endsWith('.cbz');
    var isAndroidNativeShell = String(navigator.userAgent || '').indexOf('FRAMEReaderAndroid/1') >= 0;
    console.info('[FRAME Reader] Opening source:', {
      name: String(source && source.name || name || ''),
      type: String(source && source.type || ''),
      size: Number(source && source.size) || 0,
      deliveryMode: String(source && source.frameDeliveryMode || 'unknown'),
      format: isCbz ? 'CBZ' : 'EPUB',
      rangeBacked: !!(source && typeof source.slice === 'function'),
      androidNativeShell: isAndroidNativeShell
    });
    var archiveSize = Number(source && source.size) || 0;
    var archiveSizeLabel = archiveSize >= 1024 * 1024
      ? (archiveSize / (1024 * 1024)).toFixed(1) + ' MB'
      : (archiveSize ? Math.ceil(archiveSize / 1024) + ' KB' : '大小未知');
    var parsedBook;
    var zip = null;
    setText('reader-status', (isCbz ? '正在讀取漫畫' : '正在讀取 EPUB') + ' ZIP 目錄索引（' + archiveSizeLabel + '）……');
    setText('engine-status', isAndroidNativeShell
      ? 'Android · 原生 302 Range ZIP 讀取'
      : 'Foliate · HTTP Range ZIP 讀取');
    var foliateViewModule = await import('/vendor/foliate-js/view.js?v=20261216-font-first-render-r1');
    var parseStartedAt = window.performance && performance.now ? performance.now() : Date.now();
    // Foliate's BlobReader uses file.slice() to fetch only the ZIP directory
    // and the resources needed for the current chapter/page. No full archive
    // ArrayBuffer, File, Blob or persistent media copy is created here.
    parsedBook = await foliateViewModule.makeBook(source);
    var parseElapsed = ((window.performance && performance.now ? performance.now() : Date.now()) - parseStartedAt) / 1000;
    console.info('[FRAME Reader] Range-backed ZIP parse completed:', {
      size: archiveSize,
      sections: parsedBook && parsedBook.sections ? parsedBook.sections.length : 0,
      seconds: Number(parseElapsed.toFixed(2))
    });
    setText('reader-status', (isCbz ? '漫畫' : 'EPUB') + ' ZIP 目錄已解析，正在建立閱讀視圖……');
    if (view) { try { view.close(); } catch (e) {} }
    var viewport = el('reader-viewport');
    viewport.innerHTML = '';
    view = document.createElement('foliate-view');
    view.style.display = 'block';
    view.style.width = '100%';
    view.style.height = '100%';
    view.addEventListener('load', function (event) {
      var detail = event.detail || {};
      bindPageTapNavigation(detail.doc, detail.index);
      if (!view.isFixedLayout) applyDocumentAppearance(detail.doc);
    });
    view.addEventListener('relocate', function (event) {
      updateLocation(event.detail || {});
    });
    viewport.appendChild(view);
    setText('reader-status', '正在建立閱讀視圖與章節導航……');
    setText('engine-status', '正在初始化 Foliate 排版器');
    await view.open(parsedBook);
    parsedBook = view.book;
    // Apply the selected palette before Foliate's first chapter/page render.
    applyFoliatePageTheme(THEMES[appearance.theme] || THEMES.sepia);
    var firstLayoutStageWatchdog = 0;
    var firstLayoutStageSeen = false;
    if (view.renderer && typeof view.renderer.addEventListener === 'function') {
      var isFixedLayoutReader = !!view.isFixedLayout || isCbz;
      view.renderer.addEventListener('frame-reader-stage', function (event) {
        var detail = event.detail || {};
        var stageIndex = Number.isInteger(detail.index) ? detail.index + 1 : 1;
        var status = '';
        if (firstLayoutStageWatchdog) {
          window.clearTimeout(firstLayoutStageWatchdog);
          firstLayoutStageWatchdog = 0;
        }
        firstLayoutStageSeen = true;
        switch (detail.stage) {
          case 'section-loading':
            status = isFixedLayoutReader
              ? '正在读取漫画第 ' + stageIndex + ' 组页面资源'
              : '正在读取 EPUB 第 ' + stageIndex + ' 章资源（ZIP 解压）';
            break;
          case 'section-ready':
            status = isFixedLayoutReader
              ? '漫画第 ' + stageIndex + ' 组资源已就绪，正在建立画面'
              : '第 ' + stageIndex + ' 章资源已就绪，正在建立正文画面';
            break;
          case 'iframe-loading':
            status = isFixedLayoutReader
              ? '正在载入漫画第 ' + stageIndex + ' 组阅读画面'
              : '正在载入 EPUB 第 ' + stageIndex + ' 章阅读画面';
            break;
          case 'iframe-ready':
            status = isFixedLayoutReader
              ? '漫画画面已载入，正在完成页面布局'
              : '正文画面已载入，正在恢复阅读位置';
            break;
          case 'anchor-restoring':
            status = '正文已载入，正在计算分页并恢复位置';
            break;
          case 'layout-ready':
            status = isFixedLayoutReader
              ? '漫画第 ' + stageIndex + ' 组页面排版已完成'
              : 'EPUB 第 ' + stageIndex + ' 章排版已完成';
            break;
          case 'failed':
            status = (isFixedLayoutReader
              ? '漫画第 ' + stageIndex + ' 组页面阶段失败：'
              : 'EPUB 第 ' + stageIndex + ' 章阶段失败：') +
              (detail.message || '未知错误');
            break;
        }
        if (status) {
          // The larger primary line used to remain stuck on the generic
          // "排版首章" message even when engine-status had advanced.
          setText('reader-status', status);
          setText('engine-status', status);
        }
        console.info('[FRAME Reader] Section render stage:', {
          renderer: isFixedLayoutReader ? 'fixed-layout' : 'paginator',
          ...detail
        });
      });
    }
    setText('reader-status', 'Foliate 已建立，正在準備閱讀資料與章節目錄……');
    setText('engine-status', featureSummary() + ' · Foliate 核心已就緒');
    if (!isCbz && window.FRAME_LOCAL_APP) {
      void saveMacEpubCover(zip, bookId, initialRecord);
    }

    // Overlayer is not required to open the book. drawAnnotation() awaits
    // this module only when notes/highlights actually need to be drawn.
    overlayerModulePromise.catch(function (error) {
      console.warn('FRAME Reader annotation overlay module unavailable:', error);
    });
    view.addEventListener('draw-annotation', function (event) {
      var detail = event.detail || {};
      var annotation = detail.annotation || {};
      if (annotation.type === 'highlight' && annotation.color === 'underline') {
        var writingMode = 'horizontal-tb';
        try { writingMode = detail.doc.defaultView.getComputedStyle(detail.doc.documentElement).writingMode || writingMode; } catch (error) {}
        detail.draw(Overlayer.underline, { color: annotationColor('underline'), width: 2.2, writingMode: writingMode });
      } else if (annotation.type === 'highlight') {
        detail.draw(Overlayer.highlight, { color: annotationColor(annotation.color) });
      } else if (annotation.type === 'note') {
        var writingMode = 'horizontal-tb';
        try { writingMode = detail.doc.defaultView.getComputedStyle(detail.doc.documentElement).writingMode || writingMode; } catch (error) {}
        detail.draw(Overlayer.squiggly, {
          color: '#9873D6',
          width: 1.5,
          writingMode: writingMode
        });
      }
    });
    view.addEventListener('load', function (event) {
      var detail = event.detail || {};
      bindSelectionEvents(detail.doc, detail.index);
    });
    view.addEventListener('create-overlay', function (event) {
      var index = Number(event.detail && event.detail.index);
      window.setTimeout(function () {
        if (!view || !Array.isArray(activeAnnotations)) return;
        activeAnnotations.forEach(function (annotation) {
          if (annotation.type !== 'bookmark' && Number(annotation.sectionIndex) === index) drawAnnotation(annotation);
        });
      }, 0);
    });
    view.addEventListener('show-annotation', function (event) {
      var value = event.detail && event.detail.value;
      var annotation = activeAnnotations.find(function (item) { return item.cfi === value; });
      if (!annotation) return;
      if (annotation.type === 'note') openNoteComposer(annotation);
      else setText('reader-status', (annotation.color === 'underline' ? '下劃線原文：' : '高亮原文：') + (annotation.quote || '已定位到標記文字'));
    });

    setText('reader-status', '正在讀取書籍閱讀資料……');
    var metadata = parsedBook.metadata || {};
    currentBookId = String(bookId || '');
    if (!/^cloud:[a-f0-9]{64}$/.test(currentBookId)) {
      throw new Error('閱讀室只接受從 Alist／OpenList 掃描索引導入的雲端書籍。');
    }
    var libraryStore = await libraryStorePromise;
    var libraryRecord = initialRecord || await libraryStore.getBook(currentBookId);
    if (!libraryRecord) throw new Error('無法讀取這本書的雲端索引與閱讀資料，請返回書架重新開啟。');
    loadAppearance(libraryRecord.appearance || {});
    // The first page and saved reading position must not wait for the D1
    // annotations endpoint. Load annotations after the reader becomes usable.
    activeAnnotations = [];
    renderAnnotationList();
    renderBookmarkList();
    var savedProgress = libraryRecord.progress || {};
    console.info('[FRAME Reader] Cloud reading position loaded:', {
      index: Number.isInteger(savedProgress.index) ? savedProgress.index : null,
      percent: Number(savedProgress.percent) || 0,
      hasCfi: !!savedProgress.cfi,
      fixedLayout: !!view.isFixedLayout,
      sectionCount: parsedBook.sections && parsedBook.sections.length || 0
    });
    var restoreHelper = await readerProgressPromise;
    readerProgressHelpers = restoreHelper;
    var restorePlan = restoreHelper.createReaderRestorePlan(savedProgress, {
      isFixedLayout: !!view.isFixedLayout,
      sectionCount: parsedBook.sections && parsedBook.sections.length || 0,
      resolveNavigation: view.resolveNavigation.bind(view)
    });
    restoreCfi = restorePlan.cfi;
    restorePageIndex = restorePlan.index;
    restoring = !!restoreCfi || restorePageIndex !== null;
    console.info('[FRAME Reader] Saved reading position restore plan:', {
      mode: restorePlan.mode,
      index: restorePageIndex,
      fixedLayout: !!view.isFixedLayout,
      sectionCount: parsedBook.sections && parsedBook.sections.length || 0
    });
    setText('book-title', libraryRecord.manualTitle && libraryRecord.title
      ? libraryRecord.title : (titleText(metadata.title) || libraryRecord.title || name));
    setText('book-author', libraryRecord.manualAuthor && libraryRecord.author
      ? libraryRecord.author : (titleText(metadata.author) || libraryRecord.author || (isCbz ? '漫畫圖像檔' : name)));
    setText('reader-status', '正在分批建立章節目錄，正文會同步開始載入……');
    populateTOC(parsedBook.toc || []);
    var metadataPatch = { lastOpenedAt: Date.now() };
    if (!libraryRecord.manualTitle && titleText(metadata.title)) metadataPatch.title = titleText(metadata.title);
    if (!libraryRecord.manualAuthor && titleText(metadata.author)) metadataPatch.author = titleText(metadata.author);
    if (metadata.language) metadataPatch.language = String(metadata.language);
    if (!Number(libraryRecord.pageCount) && parsedBook.sections) metadataPatch.pageCount = parsedBook.sections.length;
    // Metadata synchronization is ancillary. Do not let a slow D1 write hold
    // the reader before the first chapter is laid out.
    libraryStore.updateBook(currentBookId, metadataPatch).catch(function (error) {
      console.warn('FRAME Reader could not sync book metadata:', error);
    });

    if (view.isFixedLayout) {
      var hasSavedOpeningPosition = !!restoreCfi || restorePageIndex !== null;
      setText('reader-status', isCbz
        ? (hasSavedOpeningPosition ? '正在準備上次閱讀的漫畫頁面……' : '正在準備漫畫首頁……')
        : (hasSavedOpeningPosition ? '正在恢復上次固定版面位置……' : '正在準備固定版面首頁……'));
      setText('engine-status', isCbz ? '漫畫頁面索引已建立，正在套用顯示設定' : '正在套用固定版面設定');
      if (typeof view.renderer.setReadingDirection === 'function') {
        await view.renderer.setReadingDirection(appearance.comicReadingDirection, { deferNavigation: true });
      }
      if (typeof view.renderer.setPageLayout === 'function') {
        await view.renderer.setPageLayout(appearance.comicPageLayout, { deferNavigation: true });
      }
      view.renderer.setAttribute('zoom', appearance.comicImageFit);
      // Keep the renderer in its default paginated mode until the saved page has
      // been opened. setFlow() immediately renders the current index, which is
      // still zero before the initial navigation and would flash the cover.
    }

    var locationMessage = (isCbz
      ? 'CBZ 漫畫已載入。閱讀位置會自動保存至雲端。'
      : 'EPUB 已載入。閱讀位置會自動保存至雲端。') +
      (source.frameDeliveryMode === 'redirect' ? ' 已使用瀏覽器 302 直連。' :
        source.frameDeliveryMode === 'stream-fallback' ? ' 漫畫來源不支援瀏覽器跨來源讀取，已自動回退串流。' : '');
    try {
      setText('reader-status', isCbz
        ? '正在定位並載入漫畫閱讀頁面……'
        : '正在準備 EPUB 閱讀畫面……');
      setText('engine-status', isCbz
        ? '正在載入漫畫第一組圖片'
        : '正在初始化 EPUB 首章排版');
      console.info('[FRAME Reader] First layout navigation started:', {
        format: isCbz ? 'CBZ' : 'EPUB',
        fixedLayout: !!view.isFixedLayout,
        sections: parsedBook.sections ? parsedBook.sections.length : 0,
        restoring: !!restoreCfi || restorePageIndex !== null,
        initialTarget: restoreCfi ? 'cfi' : restorePageIndex !== null ? 'section-index' : 'start'
      });
      var firstLayoutStartedAt = window.performance && performance.now ? performance.now() : Date.now();
      if (view.renderer && typeof view.renderer.addEventListener === 'function') {
        firstLayoutStageWatchdog = window.setTimeout(function () {
          if (!firstLayoutStageSeen) {
            var message = (view.isFixedLayout || isCbz)
              ? '閱讀引擎尚未回報漫畫首組頁面階段事件，請檢查 WebView／閱讀器模組載入。'
              : '閱讀引擎尚未回報 EPUB 首章階段事件，請檢查 WebView／閱讀器模組載入。';
            setText('reader-status', message);
            setText('engine-status', message);
            console.error('[FRAME Reader] First layout stage event missing:', {
              format: isCbz ? 'CBZ' : 'EPUB',
              fixedLayout: !!view.isFixedLayout,
              renderer: view.renderer && view.renderer.constructor
                ? view.renderer.constructor.name : 'unknown'
            });
          }
        }, 12000);
      }
      if (restoreCfi) {
        try {
          await view.init({ lastLocation: restoreCfi, showTextStart: true });
          locationMessage = '已從雲端恢復上次的閱讀位置。';
        } catch (cfiError) {
          console.warn('[FRAME Reader] Saved CFI could not be restored; trying the saved section index.', cfiError);
          if (restorePageIndex !== null && parsedBook.sections?.length) {
            await view.goTo(Math.min(restorePageIndex, parsedBook.sections.length - 1));
            locationMessage = '精確閱讀位置無法恢復，已使用雲端保存的章節頁碼恢復。';
          } else {
            await view.goToTextStart();
            locationMessage = '舊閱讀位置無法恢復，已從正文開頭開始。';
          }
        }
      } else if (restorePageIndex !== null && parsedBook.sections?.length) {
        // Navigate straight to the saved section. Calling init(showTextStart)
        // first exposes the cover/start page and then visibly jumps to this page.
        await view.goTo(Math.min(restorePageIndex, parsedBook.sections.length - 1));
        locationMessage = view.isFixedLayout
          ? '已從雲端恢復漫畫上次的閱讀頁面。'
          : '已使用雲端保存的章節位置恢復閱讀。';
      } else {
        await view.init({ showTextStart: true });
      }
    } catch (navigationError) {
      console.warn('[FRAME Reader] Primary reading position restore failed:', navigationError);
      if (restorePageIndex !== null && parsedBook.sections?.length) {
        try {
          await view.goTo(Math.min(restorePageIndex, parsedBook.sections.length - 1));
          locationMessage = '閱讀位置恢復遇到問題，已使用雲端保存的章節頁碼恢復。';
        } catch (fallbackError) {
          console.warn('[FRAME Reader] Saved section index fallback failed; returning to the beginning.', fallbackError);
          await view.goToTextStart();
          locationMessage = '保存的位置與目前書籍內容不匹配，已從正文開頭開始。';
        }
      } else {
        await view.goToTextStart();
        locationMessage = '舊閱讀位置無法恢復，已從正文開頭開始。';
      }
    }
    if (firstLayoutStageWatchdog) {
      window.clearTimeout(firstLayoutStageWatchdog);
      firstLayoutStageWatchdog = 0;
    }
    var firstLayoutElapsed = ((window.performance && performance.now ? performance.now() : Date.now()) - firstLayoutStartedAt) / 1000;
    console.info('[FRAME Reader] First chapter layout completed:', {
      bookId: currentBookId,
      restoredIndex: Number.isInteger(view?.lastLocation?.index) ? view.lastLocation.index : null,
      restoreMode: restorePlan.mode,
      seconds: Number(firstLayoutElapsed.toFixed(2)),
      sections: parsedBook.sections ? parsedBook.sections.length : 0
    });
    restoring = false;
    if (view && view.lastLocation) updateLocation(view.lastLocation);
    restoreCfi = null;
    restorePageIndex = null;
    updateLayoutControlState();
    applyAppearance();
    syncBookmarkButton();
    el('prev-page').disabled = false;
    el('next-page').disabled = false;
    setText('reader-status', locationMessage);
    setText('engine-status', featureSummary() + ' · Foliate ready');

    // Restore notes and highlights in the background. A slow or unavailable
    // D1 annotations endpoint must never leave the EPUB on a white screen.
    var annotationBookId = currentBookId;
    var annotationView = view;
    var annotationStartedAt = window.performance && performance.now ? performance.now() : Date.now();
    libraryStore.listAnnotations(annotationBookId).then(function (annotations) {
      if (currentBookId !== annotationBookId || view !== annotationView) return;
      activeAnnotations = Array.isArray(annotations) ? annotations : [];
      activeAnnotations.forEach(function (annotation) {
        if (annotation.type === 'bookmark' && /^frame-fixed:\d+$/.test(annotation.cfi)) {
          annotation.sectionIndex = Number(annotation.cfi.split(':')[1]);
        } else {
          var navigation = view.resolveNavigation(annotation.cfi);
          annotation.sectionIndex = navigation && navigation.index;
        }
      });
      renderAnnotationList();
      renderBookmarkList();
      activeAnnotations.forEach(function (annotation) {
        if (annotation.type !== 'bookmark') drawAnnotation(annotation);
      });
      var annotationElapsed = ((window.performance && performance.now ? performance.now() : Date.now()) - annotationStartedAt) / 1000;
      console.info('[FRAME Reader] Cloud annotations restored:', {
        count: activeAnnotations.length,
        seconds: Number(annotationElapsed.toFixed(2))
      });
    }).catch(function (annotationError) {
      if (currentBookId !== annotationBookId || view !== annotationView) return;
      console.warn('FRAME Reader could not restore annotations:', annotationError);
      var list = el('annotation-list');
      if (list && !activeAnnotations.length) {
        list.textContent = '';
        var empty = document.createElement('p');
        empty.className = 'annotation-empty';
        empty.textContent = '雲端標註暫時無法讀取，請點擊「重新整理」重試。';
        list.appendChild(empty);
      }
    });

    var trackerTitle = libraryRecord.title || titleText(metadata.title) || name || '未命名書籍';
    await readingTrackerPromise.then(function (tracker) {
      return tracker.start({ id: currentBookId, title: trackerTitle, format: isCbz ? 'CBZ' : 'EPUB' });
    });
  }
  function featureSummary() {
    var features = [
      ['Custom Elements', !!window.customElements],
      ['Shadow DOM', !!(window.Element && Element.prototype.attachShadow)],
      ['ResizeObserver', !!window.ResizeObserver],
      ['matchMedia', typeof window.matchMedia === 'function'],
      ['Blob.arrayBuffer', !!(window.Blob && Blob.prototype.arrayBuffer)],
      ['JSZip', !!window.JSZip]
    ];
    var missing = features.filter(function (item) { return !item[1]; }).map(function (item) { return item[0]; });
    return missing.length ? '相容性提示：未檢出 ' + missing.join('、') : '閱讀引擎基礎 API 已檢出';
  }

  window.addEventListener('frame-reader-reading-time', function (event) {
    var detail = event.detail || {};
    var seconds = Math.max(0, Number(detail.seconds) || 0);
    var hours = Math.floor(seconds / 3600);
    var minutes = Math.floor((seconds % 3600) / 60);
    var remainder = seconds % 60;
    var label = hours
      ? String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0') + ':' + String(remainder).padStart(2, '0')
      : String(minutes).padStart(2, '0') + ':' + String(remainder).padStart(2, '0');
    setText('reading-live-duration', label);
    setText('reading-live-label', detail.stopped ? '本次閱讀已暫停' : '正在記錄本次閱讀');
  });

  // The Flutter Web host owns the outer toolbar and sends narrowly scoped
  // commands to this same-origin iframe. Foliate remains the reader engine.
  var flutterReaderEmbed = new URLSearchParams(window.location.search).get('embed') === 'flutter';
  if (flutterReaderEmbed && window.parent !== window) {
    window.addEventListener('message', function (event) {
      if (event.origin !== window.location.origin || event.source !== window.parent) return;
      var message = event.data;
      if (typeof message === 'string') {
        try { message = JSON.parse(message); } catch (error) { return; }
      }
      if (!message || message.channel !== 'frame-ebook-reader') return;
      switch (message.command) {
        case 'toggle-sidebar':
          if (el('reader-sidebar-toggle')) el('reader-sidebar-toggle').click();
          break;
        case 'toggle-appearance':
          if (el('reader-appearance-toggle')) el('reader-appearance-toggle').click();
          break;
        case 'toggle-bookmark':
          toggleCurrentBookmark().catch(function (error) {
            setText('reader-status', '切換書籤失敗：' + (error.message || String(error)));
          });
          break;
        case 'previous-page':
          turnReaderPage(-1);
          break;
        case 'next-page':
          turnReaderPage(1);
          break;
        case 'toggle-fullscreen':
          toggleReaderFullscreen();
          break;
        case 'enter-immersive':
          setReaderImmersiveMode(true);
          break;
        case 'exit-immersive':
          setReaderImmersiveMode(false);
          break;
        case 'fullscreen-denied':
          setReaderImmersiveMode(false);
          setText('reader-status', '瀏覽器未允許全螢幕，請再點一次全螢幕按鈕。');
          break;
        case 'show-toc':
        case 'show-notes':
        case 'show-bookmarks':
          if (el('reader-sidebar-toggle') &&
              el('reader-sidebar') &&
              !el('reader-sidebar').classList.contains('is-open') &&
              isReaderDrawerLayout()) {
            el('reader-sidebar-toggle').click();
          }
          var paneName = message.command === 'show-notes' ? 'notes' :
            (message.command === 'show-bookmarks' ? 'bookmarks' : 'toc');
          var paneButton = document.querySelector('[data-reader-pane="' + paneName + '"]');
          if (paneButton) paneButton.click();
          break;
      }
    });
  }

  bindReaderRoomControls();
  loadAppearance({});
  bindAnnotationControls();
  window.addEventListener('frame-reader-cloud-save-error', function (event) {
    var detail = event && event.detail || {};
    var message = String(detail.message || '請檢查網路連線。');
    var pendingCount = Math.max(0, Number(detail.pendingCount) || 0);
    var reason = message === 'Failed to fetch'
      ? '目前網路或 Access 連線暫時不可用'
      : message;
    setText('reader-status', '雲端統計暫時無法同步（' + pendingCount +
      ' 筆已暫存，連線恢復後自動補傳）：' + reason);
  });
  window.addEventListener('frame-reader-cloud-save-ok', function (event) {
    var detail = event && event.detail || {};
    var status = el('reader-status');
    if (status && status.textContent.indexOf('雲端統計暫時無法同步') === 0) {
      setText('reader-status', '雲端閱讀統計已恢復同步。');
    }
  });
  el('font-scale').addEventListener('change', function (event) { setAppearance('fontScale', event.target.value); });
  el('line-height').addEventListener('change', function (event) { setAppearance('lineHeight', event.target.value); });
  el('vertical-margin').addEventListener('change', function (event) { setAppearance('verticalMargin', event.target.value); });
  el('horizontal-margin').addEventListener('change', function (event) { setAppearance('horizontalMargin', event.target.value); });
  el('font-family').addEventListener('change', function (event) { setAppearance('fontFamily', event.target.value); });
  el('font-weight').addEventListener('change', function (event) { setAppearance('fontWeight', event.target.value); });
  el('paragraph-spacing').addEventListener('change', function (event) { setAppearance('paragraphSpacing', event.target.value); });
  el('text-align').addEventListener('change', function (event) { setAppearance('textAlign', event.target.value); });
  el('reading-mode').addEventListener('change', function (event) { setAppearance('readingMode', event.target.value); });
  el('page-layout').addEventListener('change', function (event) { setAppearance('pageLayout', event.target.value); });
  el('comic-reading-mode').addEventListener('change', function (event) { setAppearance('comicReadingMode', event.target.value); });
  el('comic-page-layout').addEventListener('change', function (event) { setAppearance('comicPageLayout', event.target.value); });
  el('comic-reading-direction').addEventListener('change', function (event) { setAppearance('comicReadingDirection', event.target.value); });
  el('comic-image-fit').addEventListener('change', function (event) { setAppearance('comicImageFit', event.target.value); });
  Array.prototype.forEach.call(document.querySelectorAll('[data-theme]'), function (button) {
    button.addEventListener('click', function () { setAppearance('theme', button.getAttribute('data-theme')); });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-backdrop]'), function (button) {
    button.addEventListener('click', function () { setAppearance('backdrop', button.getAttribute('data-backdrop')); });
  });
  el('prev-page').addEventListener('click', function () {
    turnReaderPage(-1);
  });
  el('next-page').addEventListener('click', function () {
    turnReaderPage(1);
  });
  var readerViewport = el('reader-viewport');
  if (readerViewport) {
    readerViewport.addEventListener('click', function (event) {
      if (event.target !== readerViewport && event.target !== view) return;
      handleReaderWindowTap(event, null);
    });
  }
  el('toc-select').addEventListener('change', function (event) {
    if (view && event.target.value) view.goTo(event.target.value).catch(function (error) { console.error(error); });
  });

  function updateReaderFullscreenButton() {
    var workspace = el('reading-workspace');
    var button = el('reader-fullscreen');
    if (!workspace || !button) return;
    var active = isReaderFullscreen();
    if (!active) {
      workspace.classList.remove('reader-immersive-mode', 'reader-immersive-exiting');
      document.body.classList.remove('reader-immersive-open');
    }
    button.classList.toggle('is-fullscreen-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    button.setAttribute('aria-label', active ? '退出沉浸式閱讀' : '進入沉浸式閱讀');
    button.title = active ? '退出沉浸式閱讀' : '進入沉浸式閱讀';
  }

  function setReaderImmersiveMode(active) {
    var workspace = el('reading-workspace');
    if (!workspace) return;
    workspace.classList.toggle('reader-immersive-mode', !!active);
    document.body.classList.toggle('reader-immersive-open', !!active);
    updateReaderFullscreenButton();
  }

  function getReaderFullscreenDocument() {
    if (flutterReaderEmbed && window.parent !== window) {
      try {
        var frame = window.frameElement;
        var parentDocument = window.parent.document;
        if (frame && (
            parentDocument.fullscreenElement === frame ||
            parentDocument.webkitFullscreenElement === frame
        )) return parentDocument;
      } catch (error) {}
    }
    return document;
  }

  async function toggleReaderFullscreen() {
    var workspace = el('reading-workspace');
    if (!workspace) return;
    var active = isReaderFullscreen();
    try {
      if (active) {
        // Leave immersive layout first, then exit whichever document owns
        // fullscreen (the reader document or Flutter's host document).
        setReaderImmersiveMode(false);
        var fullscreenDocument = getReaderFullscreenDocument();
        if (fullscreenDocument.exitFullscreen) {
          await fullscreenDocument.exitFullscreen();
        } else if (fullscreenDocument.webkitExitFullscreen) {
          fullscreenDocument.webkitExitFullscreen();
        }
      } else {
        var request = workspace.requestFullscreen || workspace.webkitRequestFullscreen;
        if (!request) {
          setText('reader-status', '目前瀏覽器不支援真正的全螢幕閱讀。');
          return;
        }
        var result = request.call(workspace);
        if (result && typeof result.then === 'function') await result;
        setReaderImmersiveMode(true);
      }
    } catch (error) {
      setReaderImmersiveMode(false);
      setText('reader-status', '無法切換全螢幕：' + (error && error.message ? error.message : String(error)));
      console.warn('FRAME Reader fullscreen request failed:', error);
    }
    updateReaderFullscreenButton();
  }

  function handleReaderFullscreenChange() {
    updateReaderFullscreenButton();
  }

  el('reader-fullscreen').addEventListener('click', toggleReaderFullscreen);
  document.addEventListener('fullscreenchange', handleReaderFullscreenChange);
  document.addEventListener('webkitfullscreenchange', handleReaderFullscreenChange);
  updateReaderFullscreenButton();

  window.addEventListener('pagehide', function () {
    flushLibraryProgress();
    readingTrackerPromise.then(function (tracker) { return tracker.stop(); });
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) flushLibraryProgress();
  });
  async function ensureLocalReaderLogin() {
    var local = await import('/assets/local-openlist.js?v=20261215-range-recovery-r1');
    await local.restoreLocalOpenListSession();
    if (local.isLocalOpenListReady()) return;
    var panel = el('local-reader-login');
    var baseInput = el('reader-local-base-url');
    var userInput = el('reader-local-username');
    var passwordInput = el('reader-local-password');
    var button = el('reader-local-login');
    var status = el('reader-local-login-status');
    baseInput.value = local.getSavedLocalOpenListBaseUrl();
    panel.hidden = false;
    status.textContent = '尚未找到此裝置已保存的登入憑證，請登入本地 OpenList。成功後會使用本機加密保存 Token。';
    await new Promise(function (resolve) {
      button.onclick = async function () {
        button.disabled = true;
        status.textContent = '正在登入本地 OpenList……';
        try {
          await local.loginLocalOpenList({
            baseUrl: baseInput.value,
            username: userInput.value,
            password: passwordInput.value
          });
          passwordInput.value = '';
          status.textContent = '登入成功，正在載入書籍……';
          button.onclick = null;
          panel.hidden = true;
          resolve();
        } catch (error) {
          status.textContent = '登入失敗：' + (error && error.message ? error.message : String(error));
        } finally {
          button.disabled = false;
        }
      };
    });
  }

  setText('engine-status', featureSummary());
  Promise.resolve().then(async function () {
    setText('engine-status', featureSummary() + ' · Foliate ready');
    var params = new URLSearchParams(window.location.search);
    var bookId = params.get('book');
    if (!bookId) throw new Error('請回到我的書架，從已掃描索引的雲端書籍開啟閱讀室。');
    var descriptor = {
      id: bookId,
      provider: params.get('provider'),
      library: params.get('library'),
      rootPath: params.get('root_path'),
      path: params.get('path'),
      profileId: params.get('profile_id'),
      sourceId: params.get('source_id')
    };
    var store = await libraryStorePromise;
    var record = await store.getBook(descriptor);
    if (!record) throw new Error('找不到這本書的雲端索引與閱讀資料。請確認 Alist／OpenList 索引仍存在。');
    if (record.cloudSource && record.cloudSource.provider === 'local') {
      setText('reader-status', '正在恢復本地 OpenList 加密登入……');
      await ensureLocalReaderLogin();
    }
    setText('reader-status', record.cloudSource && record.cloudSource.provider === 'webdav'
      ? '正在透過 Mac 原生 WebDAV 通道讀取書檔……'
      : (record.cloudSource && record.cloudSource.provider === 'local'
        ? '正在透過本地 OpenList 讀取書檔……'
        : '正在透過伺服器端 Alist／OpenList 讀取書檔……'));
    setText('engine-status', '正在載入雲端書籍');
    var sourceModule = await cloudBookSourcePromise;
    var recordFormat = String(record.format || (record.fileName || "").split(".").pop() || "EPUB").toUpperCase();
    if (recordFormat === 'PDF') {
      await openPdf(record, record.id, record);
      return;
    }
    var source = await sourceModule.fetchCloudBookFile(record, {
      onDeliveryModeChange: function (mode) {
        updateDeliveryLabel({ frameDeliveryMode: mode });
      }
    });
    updateDeliveryLabel(source);
    setText('engine-status', featureSummary() + ' · Foliate ready');
    await openEpub(source, record.fileName, record.id, record);
  }).catch(function (error) {
    setText('engine-status', '書籍或閱讀引擎載入失敗');
    setText('reader-status', '錯誤：' + (error && error.message ? error.message : String(error)));
    console.error(error);
  });
}());
