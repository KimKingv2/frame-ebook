/* macOS-only sync bootstrap; loaded as a same-origin ES module. */
if (window.FRAME_LOCAL_APP && window.__TAURI__?.core?.invoke) {
  const { startMacSync } = await import("/mac/sync.js?v=20261117-sync-r1");
  const manager = startMacSync({
    invoke: (name, args = {}) => window.__TAURI__.core.invoke(name, args),
    getProfiles: () => window.__TAURI__.core.invoke("list_webdav_profiles"),
    onLog: (level, message, detail) => {
      if (level === "ERROR") console.error("[FRAME Sync]", message, detail || "");
    }
  });
  window.__FRAME_MAC_SYNC_MANAGER = manager || window.__FRAME_MAC_SYNC_MANAGER;
}
