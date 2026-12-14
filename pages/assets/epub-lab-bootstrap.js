/* Reader-only bootstrap kept external so the strict Pages CSP can remain enabled. */
window.FRAME_LOCAL_APP = Boolean(window.__TAURI__ || window.__TAURI_INTERNALS__);

const previousPageWasShelf = (() => {
  try {
    const referrer = new URL(document.referrer);
    return referrer.origin === location.origin && referrer.pathname === "/";
  } catch (_) {
    return false;
  }
})();

document.addEventListener("click", event => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const origin = event.target instanceof Element ? event.target : event.target?.parentElement;
  const link = origin?.closest('a[href="/"]');
  if (!link || (link.target && link.target !== "_self") || link.hasAttribute("download") ||
      !previousPageWasShelf || history.length <= 1) return;

  event.preventDefault();
  const flush = window.FRAME_READER_FLUSH_BEFORE_RETURN;
  Promise.resolve(typeof flush === "function" ? flush() : undefined)
    .catch(error => console.warn("FRAME Reader could not flush progress before returning to the shelf:", error))
    .finally(() => history.back());
}, true);

document.addEventListener("DOMContentLoaded", () => {
  const refreshButton = document.getElementById("reader-sidebar-refresh");
  refreshButton?.addEventListener("click", () => {
    document.getElementById("annotation-refresh")?.click();
  });
}, { once: true });
