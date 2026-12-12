import { json, requireAuth, getDatabase, normalizePath, isWithinRoot } from "../../_lib/common.js";

const PROVIDERS = new Set(["vps", "worker", "mobile", "local"]);

export async function onRequestGet({ request, env }) {
  const denied = await requireAuth(request, env);
  if (denied) return denied;
  const db = getDatabase(env);
  if (!db || typeof db.prepare !== "function") {
    return json({ error: "FRAME_READER_DB 尚未綁定。" }, 503);
  }

  const url = new URL(request.url);
  const provider = String(url.searchParams.get("provider") || "vps");
  const library = url.searchParams.get("library") === "comics" ? "comics" : "books";
  const rootPath = normalizePath(url.searchParams.get("root_path") || "");
  const path = normalizePath(url.searchParams.get("path") || "");
  if (!PROVIDERS.has(provider) || !rootPath || !path || !isWithinRoot(path, rootPath)) {
    return json({ error: "書架狀態查詢路徑無效或超出目前根目錄。" }, 400);
  }

  const prefix = path === "/" ? "/" : path + "/";
  const formats = library === "books" ? "'EPUB'" : "'EPUB','CBZ'";
  try {
    const rows = await db.prepare(
      "SELECT path FROM cloud_catalog WHERE provider IN ('vps','worker','mobile','local') " +
      "AND library=? AND root_path=? AND is_dir=0 AND format IN (" + formats + ") " +
      "AND substr(path,1,?)=? ORDER BY path LIMIT 10000"
    ).bind(library, rootPath, prefix.length, prefix).all();

    const indexedFolders = new Set();
    for (const row of rows.results || []) {
      const filePath = normalizePath(row.path || "");
      if (!filePath || !isWithinRoot(filePath, path) || filePath === path) continue;
      const relative = filePath.slice(prefix.length);
      const slash = relative.indexOf("/");
      if (slash <= 0) continue;
      indexedFolders.add(prefix + relative.slice(0, slash));
    }

    return json({
      ok: true,
      provider,
      library,
      rootPath,
      path,
      indexedFolders: Array.from(indexedFolders).sort()
    });
  } catch (error) {
    return json({
      error: "讀取資料夾入庫狀態失敗：" + String(error?.message || error).slice(0, 160)
    }, 503);
  }
}
