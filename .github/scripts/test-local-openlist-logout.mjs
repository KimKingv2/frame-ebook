import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync("pages/cloud/index.html", "utf8");
const manager = fs.readFileSync("pages/assets/cloud-library.js", "utf8");
const worker = fs.readFileSync("pages/service-worker.js", "utf8");
const localModule = fs.readFileSync("pages/assets/local-openlist.js", "utf8");

assert.ok(html.includes('id="cloud-local-logout"') && html.includes('id="cloud-local-logout" class="quiet-button" type="button" hidden'), "Local OpenList has a hidden-by-default dedicated logout button");
assert.ok(html.includes("不會登出 Cloudflare Access"), "The Local OpenList button explains that Access remains signed in");
assert.ok(manager.includes('localLogoutButton.hidden=!state.localConnectionReady'), "Logout is shown only while a local session is restored or active");
assert.ok(manager.includes('$("cloud-local-logout").addEventListener("click",logoutLocalOpenListFromManager)'), "The dedicated logout button has an action handler");

const start = manager.indexOf("async function logoutLocalOpenListFromManager()");
const end = manager.indexOf("function isActiveSourceReady()", start);
assert.ok(start >= 0 && end > start, "Dedicated Local OpenList logout handler exists");
const logout = manager.slice(start, end);
assert.ok(logout.includes("local.logoutLocalOpenList()"), "Logout clears the Local OpenList session");
assert.ok(logout.includes("state.localConnectionReady=false"), "Logout resets the local session state");
assert.ok(logout.includes("Cloudflare Access") && logout.includes("保持登入"), "Logout explicitly preserves Cloudflare Access");
assert.ok(!logout.includes("/cdn-cgi/access/logout") && !logout.includes("location.href"), "Local-only logout does not navigate to Access logout");

const clearStart = localModule.indexOf("async function clearStoredNativeCredentials(");
const clearEnd = localModule.indexOf("function addressSpace(", clearStart);
assert.ok(clearStart >= 0 && clearEnd > clearStart, "Native credential clear helper exists");
const clearHelper = localModule.slice(clearStart, clearEnd);
assert.ok(clearHelper.includes("const result = await nativeRequest(\"clear\")"), "Android logout explicitly requests Keystore deletion");
assert.ok(clearHelper.includes("!result?.ok || !result.cleared"), "Keystore deletion requires a positive confirmation");
assert.ok(clearHelper.includes("requireConfirmation") && clearHelper.includes("尚不能確認原生憑證已清除"), "A missing bridge cannot be reported as a successful native logout");
assert.ok(!clearHelper.includes("catch (_) {}"), "Native clear errors are no longer silently swallowed");
assert.ok(localModule.includes("await clearStoredNativeCredentials({ requireConfirmation: nativeSessionPersisted })"), "Logout preserves the retry state until native deletion is confirmed");

const saveStart = manager.indexOf("async function saveSourceSettings()");
const saveEnd = manager.indexOf("async function logoutLocalOpenListFromManager()", saveStart);
assert.ok(saveStart >= 0 && saveEnd > saveStart, "Source settings handler exists");
const saveSource = manager.slice(saveStart, saveEnd);
assert.ok(!saveSource.includes("await local.logoutLocalOpenList()"), "Switching to a server provider does not silently delete the saved Local OpenList credential");

assert.ok(manager.includes('local-openlist-logout-r2'), "The manager uses the current Local OpenList asset version");
assert.ok(worker.includes('CACHE_VERSION = "20261217-pdf-highlight-vertical-bounds-r1"'), "Service Worker cache namespace is renewed");
assert.ok(worker.includes('/assets/cloud-library.js?v=20261216-pdf-cover-r1'), "Service Worker precaches the current manager script");
assert.ok(worker.includes('/assets/local-openlist.js?v=20261215-range-recovery-r1'), "Service Worker precaches the current local credential module");
assert.ok(worker.includes('/assets/local-openlist-range.js?v=20261215-range-recovery-r1'), "Service Worker precaches the Local OpenList Range recovery helper");

console.log("FRAME Reader independent Local OpenList logout checks passed.");
