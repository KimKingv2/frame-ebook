(() => {
  "use strict";
  const trigger = document.getElementById("open-cloud-manager");
  const dialog = document.getElementById("cloud-manager-dialog");
  const closeButton = document.getElementById("close-cloud-manager");
  const frame = document.getElementById("cloud-manager-frame");
  if (!trigger || !dialog || !closeButton || !frame) return;

  let frameStarted = false;
  let frameReady = false;
  let pendingFolderScan = null;
  const sendToManager = message => {
    const payload = typeof message === "string" ? { type: message } : message;
    try { frame.contentWindow?.postMessage(payload, window.location.origin); } catch (_) {}
  };
  const deliverPending = () => {
    sendToManager("frame-reader-cloud-manager-open");
    if (pendingFolderScan) {
      sendToManager({ type:"frame-reader-cloud-manager-scan-folder", request:pendingFolderScan });
      pendingFolderScan = null;
    }
  };
  const open = () => {
    if (!dialog.open) {
      try { dialog.showModal(); }
      catch (_) { dialog.setAttribute("open", ""); }
    }
    if (!frameStarted) {
      frameStarted = true;
      frame.src = frame.dataset.src || "/cloud/?manager=1";
    } else if (frameReady) {
      deliverPending();
    }
  };
  window.FRAMECloudManagerStartFolderScan = request => {
    if (!request || !["books", "comics"].includes(request.library) ||
        !String(request.rootPath || "").startsWith("/") ||
        !String(request.targetPath || "").startsWith("/") ||
        request.targetPath === request.rootPath) return;
    pendingFolderScan = {
      library: request.library,
      rootPath: String(request.rootPath),
      targetPath: String(request.targetPath),
      folderTitle: String(request.folderTitle || "資料夾"),
      mode: request.mode === "rescan" ? "rescan" : "incremental"
    };
    open();
  };
  const close = () => {
    if (dialog.open && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  };

  trigger.addEventListener("click", open);
  closeButton.addEventListener("click", close);
  dialog.addEventListener("click", event => {
    if (event.target === dialog) close();
  });
  dialog.addEventListener("close", () => sendToManager("frame-reader-cloud-manager-close"));
  frame.addEventListener("load", () => {
    frameReady = true;
    if (dialog.open) deliverPending();
  });
})();
