/*
 * Registers the shared FRAME Reader PWA for the web app.
 * The native Tauri reader intentionally keeps its existing runtime.
 */
(() => {
  if (window.FRAME_LOCAL_APP) return;
  const isAndroidNativeShell = (navigator.userAgent || "").indexOf("FRAMEReaderAndroid/1") >= 0;
  if (isAndroidNativeShell) {
    if ("serviceWorker" in navigator) {
      const wasControlled = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.getRegistrations().then(async registrations => {
        await Promise.all(registrations.map(registration => registration.unregister()));
        if (wasControlled) {
          const marker = "frame-reader-android-sw-cleanup-v1";
          try {
            if (!sessionStorage.getItem(marker)) {
              sessionStorage.setItem(marker, "1");
              location.reload();
            }
          } catch (_) {}
        }
      }).catch(error => console.warn("FRAME Reader Android Service Worker cleanup failed:", error));
    }
    return;
  }
  if (!("serviceWorker" in navigator)) return;
  if (location.protocol !== "https:" && location.hostname !== "localhost") return;

  const register = () => {
    navigator.serviceWorker.register("/service-worker.js", {
      scope: "/",
      updateViaCache: "none"
    }).then(registration => {
      registration.update().catch(() => {});
    }).catch(error => {
      console.warn("FRAME Reader PWA registration failed:", error);
    });
  };

  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
})();
