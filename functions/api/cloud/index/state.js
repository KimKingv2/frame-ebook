import { json, requireAuth, getDatabase, isSameOrigin, normalizePath, isWithinRoot } from "../../../_lib/common.js";

const PROVIDERS = new Set(["vps", "worker", "mobile", "local"]);
const LIBRARIES = new Set(["books", "comics"]);
const CATALOG_PROVIDER = "vps";

function validScope(provider, library, rootPath) {
  return PROVIDERS.has(provider) && LIBRARIES.has(library) && !!rootPath;
}

async function stateKey(library, rootPath, targetPath = rootPath) {
  const input = targetPath === rootPath
    ? CATALOG_PROVIDER + "\n" + library + "\n" + rootPath
    : CATALOG_PROVIDER + "\n" + library + "\n" + rootPath + "\n" + targetPath;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  return "reader_scan_" + hex;
}

async function writeSharedState(db, key, library, rootPath, state, now) {
  const storedState = { ...state, provider: CATALOG_PROVIDER, targetPath: rootPath };
  await db.prepare(
    "INSERT INTO cloud_scan_state (scan_key,provider,library,root_path,state_json,updated_at) VALUES (?,?,?,?,?,?) " +
    "ON CONFLICT(scan_key) DO UPDATE SET state_json=excluded.state_json,updated_at=excluded.updated_at"
  ).bind(key, CATALOG_PROVIDER, library, rootPath, JSON.stringify(storedState), now).run();
  return storedState;
}

export async function onRequest({ request, env }) {
  const denied = await requireAuth(request, env);
  if (denied) return denied;
  const db = getDatabase(env);
  if (!db || typeof db.prepare !== "function") return json({ error: "FRAME_READER_DB 尚未綁定。" }, 503);

  if (request.method === "GET") {
    const url = new URL(request.url);
    const provider = url.searchParams.get("provider") || "";
    const library = url.searchParams.get("library") || "";
    const rootPath = normalizePath(url.searchParams.get("root_path") || "");
    const targetPath = normalizePath(url.searchParams.get("target_path") || rootPath || "");
    if (!validScope(provider, library, rootPath) || !targetPath || !isWithinRoot(targetPath, rootPath)) {
      return json({ error: "索引來源、分類、根目錄或目標資料夾無效。" }, 400);
    }
    try {
      const key = await stateKey(library, rootPath, targetPath);
      const sharedRow = await db.prepare("SELECT state_json,updated_at FROM cloud_scan_state WHERE scan_key=?").bind(key).first();
      const latestRow = targetPath === rootPath ? await db.prepare(
        "SELECT state_json,updated_at FROM cloud_scan_state WHERE library=? AND root_path=? ORDER BY updated_at DESC LIMIT 1"
      ).bind(library, rootPath).first() : null;
      let row = sharedRow;
      if (targetPath === rootPath && (!row || (latestRow?.updated_at && String(latestRow.updated_at) > String(row.updated_at || "")))) {
        row = latestRow;
        if (row) {
          const legacyState = JSON.parse(row.state_json);
          await writeSharedState(db, key, library, rootPath, legacyState, row.updated_at || new Date().toISOString());
        }
      }
      let state = row ? JSON.parse(row.state_json) : null;
      if (state) state = { ...state, provider, targetPath };
      return json({ ok: true, state, targetPath, updatedAt: row?.updated_at || null });
    } catch {
      return json({ error: "讀取 D1 掃描進度失敗。請確認已執行 migrations/0002_cloud_catalog.sql。" }, 503);
    }
  }

  if (request.method === "POST") {
    if (!isSameOrigin(request)) return json({ error: "不允許跨來源保存索引進度。" }, 403);
    let body;
    try { body = await request.json(); } catch { return json({ error: "索引進度格式無效。" }, 400); }
    const provider = String(body?.provider || "");
    const library = String(body?.library || "");
    const rootPath = normalizePath(body?.rootPath || "");
    const state = body?.state;
    const targetPath = normalizePath(body?.targetPath || state?.targetPath || rootPath || "");
    if (!validScope(provider, library, rootPath) || !targetPath || !isWithinRoot(targetPath, rootPath) ||
        !state || typeof state !== "object" || state.version !== 1 || state.rootPath !== rootPath ||
        normalizePath(state.targetPath || rootPath) !== targetPath ||
        !Array.isArray(state.pendingFolders) || !Array.isArray(state.seenFolders)) {
      return json({ error: "索引進度內容無效。" }, 400);
    }
    const value = JSON.stringify({ ...state, provider: CATALOG_PROVIDER, targetPath });
    if (value.length > 800000) return json({ error: "索引進度超過 800 KB 上限。" }, 413);
    try {
      const key = await stateKey(library, rootPath, targetPath);
      const now = new Date().toISOString();
      await db.prepare(
        "INSERT INTO cloud_scan_state (scan_key,provider,library,root_path,state_json,updated_at) VALUES (?,?,?,?,?,?) " +
        "ON CONFLICT(scan_key) DO UPDATE SET state_json=excluded.state_json,updated_at=excluded.updated_at"
      ).bind(key, CATALOG_PROVIDER, library, rootPath, value, now).run();
      return json({ ok: true, updatedAt: now });
    } catch {
      return json({ error: "保存 D1 掃描進度失敗。請保留目前畫面並重試。" }, 503);
    }
  }

  return json({ error: "Method Not Allowed" }, 405);
}
