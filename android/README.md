# FRAME Ebook for Android

This is the native Android WebView shell for the existing FRAME Reader Cloudflare Pages application. The bookshelf, Cloudflare Access session, D1 reading state and Foliate interface remain the same web product; Android supplies a native file-delivery transport.


## Android launcher icon spacing (0.2.11 Preview 8)

- The adaptive foreground keeps the existing purple open-book artwork and colors, but scales the entire vector group to `0.72` around the 54/54 viewport center. This matches FRAME Audio's launcher foreground scale and creates more breathing room on all four sides.
- The adaptive background and launcher shape remain unchanged. No web favicon, in-app Reader mark, or UI branding is modified.
- Preview 8 uses application ID `com.kimkingv2.frameebook.preview8`, versionCode 13 / versionName `0.2.11-preview8`; it installs alongside Preview 7 without replacing that app or its app-private WebView / Keystore data. Preview 8 needs its own Access and Local OpenList sign-in.

## Current native shell layout (0.2.10 Preview 7)

- The Android WebView fills the complete app content area below the Android system status bar. The native `FRAME EBOOK` title row, back button, reload button and text status strip have been removed; there is no reserved 84dp header area.
- Only a thin 2dp purple loading indicator briefly appears at the top while a page navigates. It disappears after loading. Normal navigation and refresh are handled by the Reader web interface; Android's system Back action still navigates WebView history and exits at the root.
- Android system status and navigation bars remain enabled. Android 15+ edge-to-edge safe insets and the pre-Android 15 decor-fitting behavior are retained; Cloudflare Access uses the same full available WebView area.
- The Reader's in-page navigation, bookshelf, Reading Room engine status, Access sign-in, secure Local OpenList bridge, HTTP allowlist, native 302／Range transport and fullscreen playback remain unchanged. Native diagnostic messages are now written to Logcat rather than displayed in a separate app status strip.

## Local OpenList over Tailscale

The Android WebView can connect to a user-configured local OpenList over HTTP, including Tailscale IPv4 addresses in `100.64.0.0/10`. Android permits cleartext at the platform network layer so this local endpoint can work from the HTTPS reader page, but `MainActivity` blocks HTTP destinations outside loopback, RFC1918, link-local, and Tailscale IPv4 ranges for WebView and Service Worker requests. Public-site traffic should remain HTTPS. The web source also recognizes Tailscale's CGNAT range as a local target for its fetch address-space hint.

## Encrypted Local OpenList login

Android 0.2.2 keeps Local OpenList login across the Cloud Manager iframe, Reading Room page changes and app restarts:

- The app stores only the OpenList base URL and API token. It never stores the username or password.
- The token and base URL are encrypted together with AES-256-GCM. The non-exportable AES key is created and managed by Android Keystore; only the ciphertext and IV are stored in the app-private SharedPreferences file.
- A WebMessageListener is exposed only to the exact HTTPS origin `https://frame-ebook.pages.dev`, including the same-origin Cloud Manager iframe. Third-party origins cannot use the bridge.
- The web module restores the token when the Cloud Manager opens and again on demand when the Reading Room requests a local file. A 401 response clears the encrypted credential and asks for a new login.
- Using the Cloud Manager's sign-out action or switching away from Local OpenList clears the saved token. The base URL may remain prefilled; it is not an authentication secret.
- Normal browser sessions do not use Android Keystore and continue to keep the token in page memory only.

Android backup is disabled for the app, so the encrypted preference file is not included in app backup.

## Android direct-delivery path

For server-side Alist／OpenList sources (vps, worker, mobile), Android attempts the authenticated Pages 302 path for EPUB／PDF Books and CBZ／EPUB Comics:

1. The Reader requests the existing same-origin endpoint /api/cloud/file with the indexed library=books or library=comics and delivery=redirect.
2. The Android shell adds the FRAMEReaderAndroid/1 User-Agent marker. The Reader JavaScript detects this marker and requests the native 302 path for EPUB, PDF and CBZ.
3. WebViewClient.shouldInterceptRequest (and the WebView Service Worker client for compatibility) intercepts only the exact production Pages file endpoint, GET requests, and the two supported library names.
4. The native transport sends the authenticated request to Pages using the WebView's Cloudflare Access cookie. It requires a real HTTP redirect, validates each redirect as HTTPS, follows the signed OpenList URL on Android, and streams the final upstream body back as a same-origin WebView response.
5. The Pages Function validates the Access session and indexed file, resolves the temporary signed URL, and returns HTTP 302 without relaying the file body.

The Cloudflare Access cookie is sent only to https://frame-ebook.pages.dev/api/cloud/file; it is never forwarded to the signed storage URL. Redirects are capped at six hops and URL user-info is rejected. Valid single-byte Range headers are forwarded to the upstream host and upstream 206/Content-Range headers are returned to WebView.

## Automatic fallback and visible transport status

If the native 302 attempt fails for a transport/provider reason, Reader retries through the existing same-origin Cloudflare Pages stream. A Cloudflare Access 401 is treated as an authentication error and is not disguised as a proxy fallback.

The Reading Room's existing engine-status line displays the actual delivery mode before the engine status, for example:

- HTTP 302 網盤直連 · 閱讀引擎基礎 API 已檢出 · Foliate ready
- Cloudflare 代理載入 · 閱讀引擎基礎 API 已檢出 · Foliate ready

Other source modes remain explicit too: Local OpenList is labelled as local direct, while the macOS WebDAV native path is labelled separately. The status is derived from the file object actually returned by the source loader, not from a guessed device setting.

The Android shell uses the User-Agent marker to skip browser PWA Service Worker registration and removes any existing same-origin registration in its WebView profile. This keeps native request interception in control; regular Chrome/Safari PWA behavior is unchanged.

## What this does not change

- The existing Reader HTML/CSS layout, controls, reader engine, D1 progress, annotations and appearance settings are retained.
- EPUB／CBZ now use Foliate's ZIP reader with a Range-backed slice source; ZIP central-directory and chapter/image entries are read on demand. PDF uses PDF.js with the same source interface, 256 KiB byte ranges, auto-fetch disabled and a single-page canvas.
- The Android path avoids relaying original file bytes through Cloudflare Pages when 302 succeeds. Each Range request is forwarded through the native redirect path and returns upstream 206／Content-Range; if native delivery fails, Reader retries through the Pages Range proxy.

## Security boundaries

- Cloudflare Access cookies are sent only to the protected Pages file endpoint.
- Cookies are never forwarded to signed storage URLs.
- Redirects must use HTTPS, may not contain URL user-info, and are capped at six hops.
- Only GET requests to /api/cloud/file with delivery=redirect and library=books|comics are intercepted. Other site traffic remains in WebView's normal network stack.
- WebView file/content access remains disabled. Mixed HTTP is enabled only for configured local OpenList endpoints; MainActivity blocks non-local HTTP destinations in WebView and Service Worker request callbacks.
- The Android native shell bypasses the browser PWA Service Worker so native transport handling is not shadowed by an earlier browser cache registration.

## Build

Open the android/ folder in Android Studio, or build from a machine with JDK 17, Android SDK 35 and Gradle 8.11.1:

    gradle --no-daemon -p android :app:assembleDebug

The GitHub Actions workflow builds the debug APK and uploads it as the artifact frame-ebook-android-debug-apk.

The current 0.2.10 Preview 7 APK uses application ID `com.kimkingv2.frameebook.preview7`, versionCode 12 / versionName `0.2.10-preview7`. It installs alongside the existing Preview 6 app (`com.kimkingv2.frameebook.preview6`) and preserves the older app and its local data. Because Android app storage is isolated by application ID, Preview 7 needs its own Cloudflare Access and Local OpenList sign-in; Preview 6 remains installed and unchanged.

## First-use checklist

1. Install the debug APK on Android 8.0 or later.
2. Open FRAME Reader and complete the Cloudflare Access email verification inside the app.
3. Open a scanned EPUB from the Books shelf and a CBZ/EPUB from the Comics shelf.
4. Confirm the Reading Room engine line displays HTTP 302 網盤直連 when native redirect succeeds.
5. Confirm that a failed native redirect falls back to Cloudflare 代理載入.
6. Confirm reading progress, bookmarks and annotations still save through the existing D1 APIs.

The APK build is not the same as device verification. Install and test on a real Android device before calling the direct-delivery path production-verified.


## Cloudflare Access login viewport (0.2.3)

While Cloudflare Access authentication is active inside the WebView, the app hides its own fixed toolbar, loading strip, and native status strip. This gives the hosted email / one-time-code form the full WebView height; the app chrome returns automatically after navigation leaves the Access login route. The system status/navigation bars and `adjustResize` keyboard behavior remain enabled.

The native status strip also reports the installed Android System WebView provider version after returning to FRAME Reader. This helps distinguish an outdated WebView runtime from a Reader JavaScript or deployment issue.

This is an Android-native change: install the 0.2.3 APK to receive it. Updating Cloudflare Pages JavaScript alone cannot change the wrapper's reserved screen area.


### 0.2.3 Preview 安裝方式（與既有 Debug 版並存）

- 為避免 0.2.2 舊 Debug APK 與不同 GitHub runner 簽出的新 APK 因憑證不同而無法原地更新，0.2.3 Debug variant 改用獨立 application ID：`com.kimkingv2.frameebook.preview`，啟動器名稱為 `FRAME Reader 0.2.3 Preview`。
- 舊版 `com.kimkingv2.frameebook.debug` 保留安裝，不需先卸載；兩個 App 的 WebView Cookie、Android Keystore 和 Local OpenList 加密憑證彼此隔離。Preview 需要單獨完成 Cloudflare Access 與本地 OpenList 登入，但不會清除舊 App 的資料。
- 後續若要把 Preview 升級為正式可持續更新版本，仍需固定簽名金鑰；本次不把 runner 自動產生的 debug signing certificate 當作長期發布金鑰。


## Android 0.2.4 Preview 2: system insets and Reader stage visibility

- Target SDK 35 now applies system-bar insets to the native root container. The WebView content no longer extends beneath Android 15's enforced transparent status/navigation areas; this includes the bottom region of hosted Access authentication.
- The WebView explicitly honours responsive viewport metadata (`setUseWideViewPort(true)`) and avoids overview-mode desktop scaling. Vertical page scrolling remains enabled for hosted authentication forms.
- The Reader's visible primary status line now changes with every Foliate stage instead of leaving the generic `正在排版首章并恢復閱讀位置` message unchanged. The smaller engine status is updated in parallel.
- Reflowable EPUB and fixed-layout EPUB/CBZ renderers now emit the same first-page stage events. A 12-second watchdog displays a diagnostic when no renderer-stage event arrives at all.
- Android Preview 2 uses independent application ID `com.kimkingv2.frameebook.preview2`, launcher label `FRAME Reader 0.2.4 Preview 2`, versionCode 6 / versionName 0.2.4. It can be installed alongside the existing 0.2.3 Preview and 0.2.2 app without uninstalling either.
- This remains a diagnostic / viewport correction build; real-device Access and book-opening verification is required before calling either issue fixed.


## Android 0.2.5 Preview 3: Audio-style WebView shell and Access viewport

- The native root now uses a full-screen `FrameLayout` WebView with the Reader's toolbar, progress strip and status line layered above it. On Cloudflare Access routes the native chrome is hidden and the WebView uses the full content viewport; in normal Reader routes the WebView reserves the 84dp toolbar/status overlay area.
- The WebView cookie policy now matches FRAME Audio by accepting third-party cookies, and cookies are explicitly flushed after page navigation. The forced wide-viewport/overview overrides were removed so hosted Access pages and Reader pages use their own viewport metadata and WebView defaults.
- WebView JavaScript console errors are surfaced in the native status line (truncated) to help distinguish a Foliate/runtime failure from a native layout problem.
- The existing Reader-specific Android Keystore credential bridge, local-network cleartext guard, Service Worker interception and authenticated native 302/Range delivery path are retained.
- Preview 3 uses application ID `com.kimkingv2.frameebook.preview3` and launcher label `FRAME Reader 0.2.5 Preview 3`. It can be installed alongside Preview 2 and older builds. This is a shell/diagnostic change, not proof that EPUB rendering is fixed; real-device Access and EPUB tests remain required.


## Android 0.2.6 Preview 4: Foliate Blob iframe navigation and system inset correction

- Android WebView navigation now explicitly allows HTTPS, about: and blob: schemes. Foliate creates each EPUB section as a Blob URL and loads it in a sandboxed iframe; the previous Reader shell blocked every non-HTTPS navigation, which could prevent the iframe load event and produce the 45-second first-page timeout. A deprecated String URL callback is retained for older WebView providers.
- System bar handling now mirrors FRAME Audio: Android 15+ enables edge-to-edge and applies systemBars plus displayCutout insets once; Android 14 and earlier leave decor fitting in charge and explicitly use zero root padding. This avoids double-counting status/navigation bar space on pre-Android-15 devices and keeps the Access form viewport larger.
- Existing Keystore credentials, origin restriction, local HTTP request guard, service-worker interception and native 302/Range transport are preserved.
- Preview 4 uses application ID `com.kimkingv2.frameebook.preview4`, launcher label `FRAME Reader 0.2.6 Preview 4`, versionCode 8 / versionName 0.2.6. It can coexist with Preview 3. Re-login to Access and local OpenList is required because WebView cookies and Keystore state are app-ID scoped.
- The code-level Blob navigation issue is fixed, but EPUB rendering and the Access button position still require real-device confirmation. The Access inset correction is conditional on Android version; if clipping remains on Android 15+, capture the exact device Android version and Access screen for another targeted pass.


## Android 0.2.7 Preview 5: strict-CSP Reader bootstrap and dynamic Access form

- The Reading Room's three inline script blocks have been moved into same-origin external JavaScript / ES module files. The Pages CSP remains strict (`script-src 'self' 'wasm-unsafe-eval'`); the app does not enable `unsafe-inline`.
- The external bootstrap still sets the Tauri local-app flag before PWA registration and restores the Reader sidebar refresh handler after DOM parsing. macOS sync initialization remains a same-origin ES module.
- The Access form helper now observes late DOM changes and viewport resizing for up to 20 seconds, and scrolls nested overflow containers before correcting the WebView viewport. This is a targeted compatibility attempt and remains subject to real-device confirmation.
- Native JavaScript error diagnostics now include a shortened source location; errors originating in a Blob-backed EPUB chapter are labelled separately from Reader page scripts.
- Preview 5 uses application ID `com.kimkingv2.frameebook.preview5`, launcher label `FRAME Reader 0.2.7 Preview 5`, versionCode 9 / versionName 0.2.7. It installs alongside Preview 4 and requires a fresh Access / Local OpenList sign-in because its WebView storage is isolated.
- CI success and APK packaging do not prove the Access button or EPUB reading issue is fixed on the user's device. Test both on the same device and book before closing either issue.


## 2026-12-13 Reader Range streaming and PDF

- The Android shell does not need a new APK for this web/Functions-only change; no Kotlin or Gradle source changed.
- EPUB／CBZ use the shared Range-backed file-slice interface with Foliate ZIP reading. PDF uses PDF.js PDFDataRangeTransport, 256 KiB ranges and single-page rendering; page progress goes to D1.
- The existing Android /api/cloud/file?delivery=redirect route remains in place. Native transport forwards Range to the signed upstream URL and returns 206／Content-Range to WebView. Cloudflare Access cookies remain limited to the protected Pages request.
- Static validation: PWA integrity [Run #350](https://github.com/KimKingv2/frame-ebook/actions/runs/49101446220) completed／success. This validates syntax and static integration checks, not runtime PDF.js operation or real device transport.
- **Still required:** on an Android device, open EPUB／CBZ／PDF and verify Network/console evidence for each 206 Range, native 302 success, Access authentication behavior, D1 page progress restoration and memory pressure. Verify Pages Production has deployed the matching frontend before testing. Do not mark the native path production-verified on CI alone.


### Partial 206 Range response handling

- The shared Reader source now accepts valid partial 206 responses and assembles contiguous verified byte segments. This handles providers that clamp a large Range request to a smaller segment or return an aligned segment covering the requested offset.
- The Android native 302 path remains unchanged: native transport follows Pages 302, forwards each Range request upstream and returns the upstream 206／Content-Range. The JS source then validates and assembles the requested bytes.
- Every segment must have a valid Content-Range and exact body length. A 200 full-file response, uncovered gaps, a mismatched source total／D1 indexed size, or more than 64 sub-ranges are rejected. Stale index size asks the user to run an incremental folder scan.
- Added simulated Range unit tests; PWA integrity [Run #359](https://github.com/KimKingv2/frame-ebook/actions/runs/49104204091) completed／success.
- No Kotlin／Gradle changes were required; the Android APK does not need rebuilding for this JS/Pages change. Actual device verification of native 302／206 and Access authentication remains required.
