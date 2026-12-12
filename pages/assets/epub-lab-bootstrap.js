/* Reader-only bootstrap kept external so the strict Pages CSP can remain enabled. */
window.FRAME_LOCAL_APP = Boolean(window.__TAURI__ || window.__TAURI_INTERNALS__);

document.addEventListener("DOMContentLoaded", () => {
  const refreshButton = document.getElementById("reader-sidebar-refresh");
  refreshButton?.addEventListener("click", () => {
    document.getElementById("annotation-refresh")?.click();
  });
}, { once: true });
