import { fetchRangeWithFreshUrl } from "./local-openlist-range.js?v=20261218-pdf-range-recovery-r1";

const STORAGE_KEY = "frame-reader-local-openlist-base-url";
const ANDROID_BRIDGE_NAME = "FrameLocalOpenListSecure";
const WEB_SESSION_DB = "frame-reader-local-openlist-secure";
const WEB_SESSION_STORE = "vault";
const WEB_SESSION_KEY_ID = "aes-gcm-key-v1";
const WEB_SESSION_DATA_ID = "credentials-v1";
const IS_ANDROID_NATIVE_SHELL = (navigator.userAgent || "").indexOf("FRAMEReaderAndroid/1") >= 0;
let connection = { baseUrl: "", token: "" };
let restorePromise = null;
let nativeSessionPersisted = false;
let browserSessionPersisted = false;
let browserSessionDbPromise = null;
let nativeBridgeHandlerInstalled = false;
let nativeRequestSequence = 0;
const pendingNativeRequests = new Map();
const fileInfoCache = new Map();
const fileInfoRequests = new Map();
const fileInfoRefreshRequests = new Map();


function openBrowserSessionDb() {
  if (!window.indexedDB || !window.crypto || !window.crypto.subtle) return Promise.resolve(null);
  if (browserSessionDbPromise) return browserSessionDbPromise;
  browserSessionDbPromise = new Promise((resolve, reject) => {
    const request = window.indexedDB.open(WEB_SESSION_DB, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(WEB_SESSION_STORE)) db.createObjectStore(WEB_SESSION_STORE, { keyPath: "id" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); browserSessionDbPromise = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
    request.onblocked = () => reject(new Error("IndexedDB is blocked by another tab"));
  }).catch(() => { browserSessionDbPromise = null; return null; });
  return browserSessionDbPromise;
}
function browserDbRequest(mode, operation) {
  return openBrowserSessionDb().then(db => {
    if (!db) return null;
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(WEB_SESSION_STORE, mode);
        const request = operation(tx.objectStore(WEB_SESSION_STORE));
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
        tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
      } catch (error) { reject(error); }
    });
  });
}
async function browserDbGet(id) { return browserDbRequest("readonly", store => store.get(id)); }
async function browserDbPut(record) { return browserDbRequest("readwrite", store => store.put(record)); }
async function browserDbAdd(record) { return browserDbRequest("readwrite", store => store.add(record)); }
async function browserDbDelete(id) { return browserDbRequest("readwrite", store => store.delete(id)); }
function encodeBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return window.btoa(binary);
}
function decodeBase64(value) {
  const binary = window.atob(String(value || ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
async function getBrowserSessionKey(createIfMissing) {
  const existing = await browserDbGet(WEB_SESSION_KEY_ID);
  if (existing && existing.key) return existing.key;
  if (!createIfMissing) return null;
  const generated = await window.crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  try { await browserDbAdd({ id: WEB_SESSION_KEY_ID, key: generated }); } catch (_) {}
  const saved = await browserDbGet(WEB_SESSION_KEY_ID);
  if (!saved || !saved.key) throw new Error("瀏覽器無法持久保存非匯出的加密金鑰。");
  return saved.key;
}
async function saveBrowserEncryptedSession(baseUrl, token) {
  try {
    if (!await openBrowserSessionDb()) return false;
    const key = await getBrowserSessionKey(true);
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify({ baseUrl, token }));
    const ciphertext = await window.crypto.subtle.encrypt({ name: "AES-GCM", iv, tagLength: 128 }, key, plaintext);
    await browserDbPut({ id: WEB_SESSION_DATA_ID, version: 1, iv: encodeBase64(iv), ciphertext: encodeBase64(new Uint8Array(ciphertext)) });
    const verified = await loadBrowserEncryptedSession();
    return !!(verified && verified.baseUrl === baseUrl && verified.token === token);
  } catch (_) { return false; }
}
async function loadBrowserEncryptedSession() {
  try {
    const record = await browserDbGet(WEB_SESSION_DATA_ID);
    if (!record) return null;
    if (Number(record.version) !== 1) throw new Error("Unsupported browser credential format");
    const key = await getBrowserSessionKey(false);
    if (!key) throw new Error("Browser credential key is missing");
    const plaintext = await window.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: decodeBase64(record.iv), tagLength: 128 }, key, decodeBase64(record.ciphertext)
    );
    const payload = JSON.parse(new TextDecoder().decode(plaintext));
    const baseUrl = String(payload && payload.baseUrl || "");
    const token = String(payload && payload.token || "");
    if (!baseUrl || !token) throw new Error("Browser credential payload is incomplete");
    return { baseUrl, token };
  } catch (_) {
    await clearBrowserEncryptedSession();
    return null;
  }
}
async function clearBrowserEncryptedSession() {
  try { await browserDbDelete(WEB_SESSION_DATA_ID); await browserDbDelete(WEB_SESSION_KEY_ID); } catch (_) {}
}
function getNativeBridge() {
  const bridge = window[ANDROID_BRIDGE_NAME];
  return bridge && typeof bridge.postMessage === "function" ? bridge : null;
}
function installNativeBridgeHandler(bridge) {
  if (nativeBridgeHandlerInstalled) return;
  nativeBridgeHandlerInstalled = true;
  bridge.onmessage = event => {
    let response = {};
    try { response = JSON.parse(String(event?.data || "{}")); } catch (_) {}
    const pending = pendingNativeRequests.get(String(response.requestId || ""));
    if (!pending) return;
    pendingNativeRequests.delete(String(response.requestId));
    clearTimeout(pending.timer);
    pending.resolve(response);
  };
}
function nativeRequest(action, payload = {}) {
  if (!IS_ANDROID_NATIVE_SHELL) return Promise.resolve(null);
  const bridge = getNativeBridge();
  if (!bridge) return Promise.resolve(null);
  installNativeBridgeHandler(bridge);
  const requestId = "local-openlist-" + Date.now() + "-" + (++nativeRequestSequence);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingNativeRequests.delete(requestId);
      resolve(null);
    }, 5000);
    pendingNativeRequests.set(requestId, { resolve, timer });
    try {
      bridge.postMessage(JSON.stringify({ requestId, action, ...payload }));
    } catch (_) {
      clearTimeout(timer);
      pendingNativeRequests.delete(requestId);
      resolve(null);
    }
  });
}

export async function restoreLocalOpenListSession() {
  if (connection.baseUrl && connection.token) return true;
  if (restorePromise) return restorePromise;
  restorePromise = (async () => {
    let credentials = null;
    let storage = "";
    if (IS_ANDROID_NATIVE_SHELL) {
      const result = await nativeRequest("load");
      credentials = result && result.ok ? result.credentials : null;
      if (credentials) storage = "android";
    }
    if (!credentials) {
      credentials = await loadBrowserEncryptedSession();
      if (credentials) storage = "browser";
    }
    const baseUrl = String(credentials?.baseUrl || "");
    const token = String(credentials?.token || "");
    if (!baseUrl || !token) return false;
    let normalized;
    try { normalized = normalizeLocalOpenListUrl(baseUrl); }
    catch (_) {
      if (storage === "android") await clearStoredNativeCredentials({ requireConfirmation: true });
      else await clearBrowserEncryptedSession();
      return false;
    }
    if (normalized !== baseUrl) {
      if (storage === "android") await clearStoredNativeCredentials({ requireConfirmation: true });
      else await clearBrowserEncryptedSession();
      return false;
    }
    connection = { baseUrl: normalized, token };
    nativeSessionPersisted = storage === "android";
    browserSessionPersisted = storage === "browser";
    fileInfoCache.clear();
    saveBaseUrl(normalized);
    return true;
  })();
  try { return await restorePromise; }
  finally { restorePromise = null; }
}
async function requireConnection() {
  if (connection.baseUrl && connection.token) return connection;
  if (await restoreLocalOpenListSession()) return connection;
  throw new Error("本地 OpenList 尚未登入，請先在「連接與掃描」登入一次。Android App 會自動恢復此裝置的加密登入憑證。");
}
async function clearStoredNativeCredentials({ requireConfirmation = nativeSessionPersisted } = {}) {
  let nativeError = null;
  if (IS_ANDROID_NATIVE_SHELL) {
    const bridge = getNativeBridge();
    if (bridge) {
      const result = await nativeRequest("clear");
      if (!result?.ok || !result.cleared) {
        nativeError = new Error("Android Keystore 憑證清除未獲確認。請保持 App 開啟後重試登出。");
      }
    } else if (requireConfirmation) {
      nativeError = new Error("目前無法連接 Android Keystore 安全橋接，尚不能確認原生憑證已清除。請重開 App 後重試登出。");
    }
  }
  await clearBrowserEncryptedSession();
  browserSessionPersisted = false;
  if (nativeError) throw nativeError;
  nativeSessionPersisted = false;
}

function addressSpace(urlValue) {
  try {
    const url = new URL(String(urlValue || ""));
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.startsWith("127.")) return "loopback";
    const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return "";
    const [a,b] = [Number(m[1]),Number(m[2])];
    if (a===10 || (a===100 && b>=64 && b<=127) || (a===172 && b>=16 && b<=31) || (a===192 && b===168) || (a===169 && b===254)) return "local";
  } catch {}
  return "";
}
function fetchAddressOptions(url) {
  const targetAddressSpace = addressSpace(url);
  return targetAddressSpace ? { targetAddressSpace } : {};
}
export function normalizeLocalOpenListUrl(value) {
  let url;
  try { url = new URL(String(value || "").trim()); }
  catch { throw new Error("本地 OpenList 網址格式不正確。"); }
  if (!["https:","http:"].includes(url.protocol)) throw new Error("本地 OpenList 網址必須使用 HTTP 或 HTTPS。");
  if (url.protocol === "http:" && !addressSpace(url.href)) {
    throw new Error("HTTP 僅允許 localhost、私有／區域網路或 Tailscale IPv4；其他網域請使用 HTTPS。");
  }
  if (url.username || url.password || url.search || url.hash) throw new Error("OpenList 網址不可包含帳密、查詢參數或片段。");
  return url.origin + url.pathname.replace(/\/+$/,"");
}
export function getSavedLocalOpenListBaseUrl() {
  try { return normalizeLocalOpenListUrl(localStorage.getItem(STORAGE_KEY) || ""); }
  catch { return ""; }
}
function saveBaseUrl(baseUrl) {
  try { localStorage.setItem(STORAGE_KEY, baseUrl); } catch {}
}
async function parseOpenListResponse(response, operation) {
  let payload = {};
  try { payload = await response.json(); }
  catch { throw new Error("本地 OpenList " + operation + " 回應不是有效 JSON（HTTP " + response.status + "）。"); }
  if (!response.ok || Number(payload?.code) !== 200 || !payload?.data) {
    const reason = String(payload?.message || payload?.error || "");
    if (response.status === 401 || Number(payload?.code) === 401) {
      connection.token = "";
      fileInfoCache.clear();
      await clearStoredNativeCredentials({ requireConfirmation: nativeSessionPersisted });
      throw new Error("本地 OpenList 登入已失效，已清除此裝置保存的憑證，請重新登入。");
    }
    throw new Error("本地 OpenList " + operation + " 失敗（HTTP " + response.status + "）" + (reason ? "：" + reason : "。"));
  }
  return payload.data;
}
async function postApi(endpoint, body, timeoutMs=45000) {
  const active = await requireConnection();
  const target = new URL("api/fs/" + endpoint, active.baseUrl + "/").href;
  const controller = new AbortController();
  const timeout = setTimeout(()=>controller.abort(),Math.max(1000,Math.min(180000,Number(timeoutMs)||45000)));
  try {
    const response = await fetch(target,{
      method:"POST",mode:"cors",credentials:"omit",redirect:"error",
      headers:{Authorization:active.token,"Content-Type":"application/json"},
      body:JSON.stringify(body),signal:controller.signal,
      ...fetchAddressOptions(target)
    });
    return await parseOpenListResponse(response,endpoint);
  } catch(error) {
    if(error?.name==="AbortError")throw new Error("本地 OpenList "+endpoint+" 請求逾時。");
    if(/登入已失效|失敗（HTTP|有效 JSON/.test(String(error?.message||"")))throw error;
    throw new Error("無法直接連接本地 OpenList。請檢查服務是否啟動、網址、CORS（Authorization／Content-Type）及瀏覽器本機網路存取權限。"+(error?.message?" 詳情："+String(error.message).slice(0,140):""));
  } finally { clearTimeout(timeout); }
}
export async function loginLocalOpenList({baseUrl,username,password}) {
  const normalized = normalizeLocalOpenListUrl(baseUrl);
  const user = String(username||"").trim();
  const secret = String(password||"");
  if(!user||!secret)throw new Error("請輸入本地 OpenList 帳號與密碼。");
  const target = new URL("api/auth/login",normalized+"/").href;
  const controller = new AbortController();
  const timeout=setTimeout(()=>controller.abort(),20000);
  try {
    const response=await fetch(target,{
      method:"POST",mode:"cors",credentials:"omit",redirect:"error",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({username:user,password:secret}),signal:controller.signal,
      ...fetchAddressOptions(target)
    });
    let payload={};
    try{payload=await response.json();}catch{throw new Error("本地 OpenList 登入回應不是有效 JSON。");}
    const token=String(payload?.data?.token||"");
    if(!response.ok||Number(payload?.code)!==200||!token) {
      throw new Error("本地 OpenList 登入失敗（HTTP "+response.status+"）"+(payload?.message?"："+String(payload.message):"。請檢查帳號與密碼。"));
    }
    connection = { baseUrl: normalized, token };
    fileInfoCache.clear();
    saveBaseUrl(normalized);
    let persisted = false;
    let storage = "memory";
    nativeSessionPersisted = false;
    browserSessionPersisted = false;
    if (IS_ANDROID_NATIVE_SHELL) {
      const saved = await nativeRequest("save", { baseUrl: normalized, token });
      if (saved && saved.ok && saved.saved) {
        persisted = true;
        storage = "android-keystore";
        nativeSessionPersisted = true;
        await clearBrowserEncryptedSession();
      }
    }
    if (!persisted) {
      browserSessionPersisted = await saveBrowserEncryptedSession(normalized, token);
      persisted = browserSessionPersisted;
      if (persisted) storage = "web-crypto";
    }
    return {
      baseUrl: normalized, persisted, secureStorage: persisted, storage,
      storageLabel: storage === "android-keystore" ? "Android Keystore" :
        storage === "web-crypto" ? "Web Crypto / IndexedDB" : "目前頁面記憶體"
    };
  }catch(error){
    if(error?.name==="AbortError")throw new Error("本地 OpenList 登入逾時。");
    if(/登入失敗|不是有效 JSON/.test(String(error?.message||"")))throw error;
    throw new Error("無法連接本地 OpenList 登入 API。請檢查網址、CORS、本機網路權限及 HTTPS／VPN 設定。"+(error?.message?" 詳情："+String(error.message).slice(0,140):""));
  }finally{clearTimeout(timeout);}
}
export function isLocalOpenListReady() {
  return !!(connection.baseUrl && connection.token);
}
export function isLocalOpenListSecurelyPersisted() {
  return nativeSessionPersisted || browserSessionPersisted;
}
export function getLocalOpenListStorageLabel() {
  if (nativeSessionPersisted) return "Android Keystore";
  if (browserSessionPersisted) return "Web Crypto / IndexedDB";
  return "目前頁面記憶體";
}
export async function logoutLocalOpenList() {
  connection = { baseUrl: "", token: "" };
  fileInfoCache.clear();
  await clearStoredNativeCredentials({ requireConfirmation: nativeSessionPersisted });
}
export async function listLocalOpenListDirectory(path,page=1,perPage=100,refresh=false){
  const safePath=String(path||"/");
  if(!safePath.startsWith("/")||safePath.includes("\0"))throw new Error("本地 OpenList 目錄路徑無效。");
  const data=await postApi("list",{path:safePath,password:"",page:Math.max(1,Number(page)||1),per_page:Math.max(1,Math.min(500,Number(perPage)||100)),refresh:refresh===true},45000);
  const content=Array.isArray(data.content)?data.content:[];
  return {
    provider:"local",path:safePath,page:Number(data.page)||page,perPage:Number(data.per_page)||perPage,
    total:Math.max(0,Number(data.total)||content.length),
    items:content.map(item=>({
      name:String(item?.name||""),path:(safePath.replace(/\/+$/,"")+"/"+String(item?.name||"")).replace(/^$/,"/"),
      parentPath:safePath,isDir:!!item?.is_dir,size:Math.max(0,Number(item?.size)||0),
      modified:item?.modified||item?.created||null
    })).filter(item=>item.name&&!item.name.includes("/")&&!item.name.includes("\\"))
  };
}
async function getLocalFileInfo(path, options = {}) {
  const key = String(path || "");
  const refresh = options.refresh === true;

  if (!refresh) {
    if (fileInfoRefreshRequests.has(key)) return fileInfoRefreshRequests.get(key);
    if (fileInfoCache.has(key)) return fileInfoCache.get(key);
    if (fileInfoRequests.has(key)) return fileInfoRequests.get(key);
  } else if (fileInfoRefreshRequests.has(key)) {
    return fileInfoRefreshRequests.get(key);
  }

  if (refresh) fileInfoCache.delete(key);
  const requestMap = refresh ? fileInfoRefreshRequests : fileInfoRequests;
  const request = (async () => {
    const data = await postApi("get", {
      path: key,
      password: "",
      page: 1,
      per_page: 0,
      refresh: false
    }, 45000);
    if (!data || data.is_dir || !data.raw_url) {
      throw new Error("本地 OpenList 沒有提供檔案下載位址。");
    }
    const rawUrl = new URL(String(data.raw_url), connection.baseUrl + "/");
    if (!["http:", "https:"].includes(rawUrl.protocol) || rawUrl.username || rawUrl.password) {
      throw new Error("本地 OpenList 回傳的檔案位址無效。");
    }
    const info = { ...data, rawUrl: rawUrl.href };
    fileInfoCache.set(key, info);
    return info;
  })();

  requestMap.set(key, request);
  try {
    return await request;
  } finally {
    if (requestMap.get(key) === request) requestMap.delete(key);
  }
}
export async function getLocalFileDetails(path) {
  const info = await getLocalFileInfo(path);
  return { size: Math.max(0, Number(info.size) || 0), rawUrl: info.rawUrl };
}
export async function getLocalFileUrl(path) {
  const info = await getLocalFileInfo(path);
  return info.rawUrl;
}
export async function fetchLocalFileRange(path, start, end, options = {}) {
  const key = String(path || "");
  return fetchRangeWithFreshUrl({
    getInfo: () => getLocalFileInfo(key),
    refreshInfo: () => getLocalFileInfo(key, { refresh: true }),
    signal: options.signal || null,
    fetchRange: info => fetch(info.rawUrl, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      redirect: "follow",
      headers: { Range: "bytes=" + start + "-" + end },
      ...fetchAddressOptions(info.rawUrl),
      cache: "no-store",
      signal: options.signal || undefined
    })
  });
}
export async function fetchLocalFileArrayBuffer(path){
  const info=await getLocalFileInfo(path);
  const response=await fetch(info.rawUrl,{
    method:"GET",mode:"cors",credentials:"omit",redirect:"follow",
    ...fetchAddressOptions(info.rawUrl),
    cache:"no-store"
  });
  if(!response.ok)throw new Error("本地 OpenList 檔案下載失敗（HTTP "+response.status+"）。");
  return response.arrayBuffer();
}
