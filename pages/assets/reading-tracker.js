import { recordReadingEvent, localDayKey } from "/assets/library-store.js?v=20261213-cloud-idb-cache-r1";

const HEARTBEAT_MS = 30000;
const IDLE_LIMIT_MS = 5 * 60 * 1000;
const OUTBOX_KEY = "frame-reader-reading-events-outbox-v1";

let activeBook = null;
let timer = null;
let lastTickAt = 0;
let lastActivityAt = 0;
let tickWasActive = false;
let syncing = false;
let cloudBackoffUntil = 0;
let sessionSeconds = 0;
let pendingEvents = [];
let outboxLoaded = false;
let hadCloudFailure = false;

function isForegroundActive(now = Date.now()) {
  return !!activeBook &&
    document.visibilityState === "visible" &&
    (!document.hasFocus || document.hasFocus()) &&
    now - lastActivityAt <= IDLE_LIMIT_MS;
}

function makeId() {
  if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return "evt-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
}

function isValidQueuedEvent(event) {
  return !!event &&
    typeof event === "object" &&
    typeof event.id === "string" &&
    /^cloud:[a-f0-9]{64}$/.test(String(event.bookId || "")) &&
    /^\d{4}-\d{2}-\d{2}$/.test(String(event.dayKey || "")) &&
    Number.isInteger(Number(event.seconds)) &&
    Number(event.seconds) >= 1 &&
    Number(event.seconds) <= 30;
}

function loadOutbox() {
  if (outboxLoaded) return;
  outboxLoaded = true;
  try {
    const saved = JSON.parse(localStorage.getItem(OUTBOX_KEY) || "[]");
    pendingEvents = Array.isArray(saved) ? saved.filter(isValidQueuedEvent) : [];
    if (pendingEvents.length) hadCloudFailure = true;
  } catch (error) {
    pendingEvents = [];
    console.warn("FRAME Reader could not read its local statistics outbox:", error);
  }
}

function saveOutbox() {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(pendingEvents));
    return true;
  } catch (error) {
    // Keep the in-memory queue even when local storage is unavailable or full.
    console.warn("FRAME Reader could not persist its local statistics outbox:", error);
    return false;
  }
}

function enqueueEvent(event) {
  loadOutbox();
  if (!isValidQueuedEvent(event)) return false;
  if (!pendingEvents.some(item => item.id === event.id)) {
    pendingEvents.push(event);
    saveOutbox();
  }
  return true;
}

function notifyCloudSaveFailure(error) {
  hadCloudFailure = true;
  window.dispatchEvent(new CustomEvent("frame-reader-cloud-save-error", {
    detail: {
      message: String(error?.message || error || "請檢查網路連線。"),
      pendingCount: pendingEvents.length
    }
  }));
}

async function flushPendingEvents() {
  loadOutbox();
  if (syncing || !pendingEvents.length || Date.now() < cloudBackoffUntil) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;

  syncing = true;
  try {
    // Event IDs are stable in the local outbox. The API uses INSERT OR IGNORE,
    // so retrying after an ambiguous network timeout cannot double-count time.
    while (pendingEvents.length) {
      if (typeof navigator !== "undefined" && navigator.onLine === false) break;
      const event = pendingEvents[0];
      await recordReadingEvent(event);
      pendingEvents.shift();
      saveOutbox();
    }

    if (hadCloudFailure && pendingEvents.length === 0) {
      hadCloudFailure = false;
      cloudBackoffUntil = 0;
      window.dispatchEvent(new CustomEvent("frame-reader-cloud-save-ok", {
        detail: { pendingCount: 0, recovered: true }
      }));
    }
    return pendingEvents.length === 0;
  } catch (error) {
    cloudBackoffUntil = Date.now() + 60000;
    notifyCloudSaveFailure(error);
    return false;
  } finally {
    syncing = false;
  }
}

async function persistInterval(startAt, endAt) {
  if (!activeBook) return false;
  const book = { ...activeBook };
  let cursor = startAt;

  while (cursor < endAt) {
    const date = new Date(cursor);
    const midnight = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
    const dayEnd = Math.min(endAt, midnight);
    const eventEnd = Math.min(dayEnd, cursor + HEARTBEAT_MS);
    const seconds = Math.floor((eventEnd - cursor) / 1000);

    if (seconds > 0) {
      enqueueEvent({
        id: makeId(),
        dayKey: localDayKey(cursor),
        bookId: book.id,
        bookTitle: book.title,
        format: book.format,
        localHour: new Date(cursor).getHours(),
        seconds,
        startedAt: cursor,
        endedAt: eventEnd
      });
    }
    cursor = eventEnd;
  }

  return flushPendingEvents();
}

function tick(now = Date.now()) {
  if (!activeBook) return;
  if (tickWasActive && lastTickAt > 0) {
    const elapsed = Math.min(now - lastTickAt, HEARTBEAT_MS * 2);
    if (elapsed > 0) {
      sessionSeconds += Math.round(elapsed / 1000);
      void persistInterval(lastTickAt, now);
      window.dispatchEvent(new CustomEvent("frame-reader-reading-time", {
        detail: { seconds: sessionSeconds, bookId: activeBook.id, title: activeBook.title }
      }));
    }
  }
  lastTickAt = now;
  tickWasActive = isForegroundActive(now);
}

function activity() {
  if (!activeBook) return;
  lastActivityAt = Date.now();
  if (!tickWasActive) {
    lastTickAt = lastActivityAt;
    tickWasActive = isForegroundActive(lastActivityAt);
  }
}

function onVisibilityChange() {
  if (document.visibilityState === "hidden") {
    tick(Date.now());
    tickWasActive = false;
  } else {
    lastTickAt = Date.now();
    lastActivityAt = lastTickAt;
    tickWasActive = isForegroundActive(lastTickAt);
    cloudBackoffUntil = 0;
    void flushPendingEvents();
  }
}

function onWindowBlur() {
  tick(Date.now());
  tickWasActive = false;
}

function onWindowFocus() {
  lastTickAt = Date.now();
  lastActivityAt = lastTickAt;
  tickWasActive = isForegroundActive(lastTickAt);
  cloudBackoffUntil = 0;
  void flushPendingEvents();
}

function onNetworkOnline() {
  cloudBackoffUntil = 0;
  void flushPendingEvents();
}

window.addEventListener("online", onNetworkOnline);

function attachListeners() {
  ["pointerdown", "keydown", "wheel", "touchstart"].forEach(name => {
    window.addEventListener(name, activity, { passive: true });
  });
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("focus", onWindowFocus);
  const viewport = document.getElementById("reader-viewport");
  if (viewport) viewport.addEventListener("scroll", activity, { passive: true });
}

function detachListeners() {
  ["pointerdown", "keydown", "wheel", "touchstart"].forEach(name => {
    window.removeEventListener(name, activity);
  });
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("blur", onWindowBlur);
  window.removeEventListener("focus", onWindowFocus);
  const viewport = document.getElementById("reader-viewport");
  if (viewport) viewport.removeEventListener("scroll", activity);
}

async function start(book) {
  await stop();
  const id = String(book && book.id || "");
  if (!/^cloud:[a-f0-9]{64}$/.test(id)) {
    throw new Error("只能為已掃描索引的雲端書籍記錄閱讀時間。");
  }
  loadOutbox();
  activeBook = {
    id,
    title: String(book && book.title || "未命名書籍").slice(0, 240),
    format: String(book && book.format || "EPUB").toUpperCase()
  };
  sessionSeconds = 0;
  const now = Date.now();
  lastTickAt = now;
  lastActivityAt = now;
  tickWasActive = isForegroundActive(now);
  attachListeners();
  timer = window.setInterval(() => tick(Date.now()), HEARTBEAT_MS);
  cloudBackoffUntil = 0;
  void flushPendingEvents();
  return true;
}

async function stop() {
  if (activeBook && tickWasActive) tick(Date.now());
  if (timer) window.clearInterval(timer);
  timer = null;
  tickWasActive = false;
  detachListeners();
  activeBook = null;
  lastTickAt = 0;
  window.dispatchEvent(new CustomEvent("frame-reader-reading-time", {
    detail: { stopped: true, seconds: sessionSeconds }
  }));
  cloudBackoffUntil = 0;
  void flushPendingEvents();
  return true;
}

async function syncPending() {
  cloudBackoffUntil = 0;
  return flushPendingEvents();
}

export { start, stop, activity, syncPending, isForegroundActive };
