/*
 * Registers the shared FRAME Reader PWA for the web app.
 * The native Tauri reader intentionally keeps its existing runtime.
 */
(() => {
  if (window.FRAME_LOCAL_APP) return;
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
