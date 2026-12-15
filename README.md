# FRAME Reader

**A private cloud bookshelf for EPUB, PDF and comics.**

FRAME Reader adds books through a recursive scan of a configured Alist／OpenList source. It does not offer local filesystem import. Source connections support both server-side providers and an optional browser-direct Local OpenList provider.

## Current architecture

| Data | Authoritative storage |
|---|---|
| Original EPUB / PDF / CBZ files | Alist／OpenList |
| Book and comic index, scan cursors | Cloudflare D1 |
| Cover thumbnails | Private Cloudflare R2 |
| Per-user bookshelf preferences and source/root selection | Cloudflare D1 |
| Reading position (EPUB CFI / PDF page / comic page), per-book metadata and appearance | Cloudflare D1 |
| Bookmarks, highlights and notes | Cloudflare D1 |
| Reading history, statistics and daily goal | Cloudflare D1 |

The browser persists a scoped copy of the D1 bookshelf catalog and bounded R2 cover thumbnails in IndexedDB so the shelf can reopen offline. These are metadata and thumbnail caches only: complete EPUB／PDF／CBZ files are never written to IndexedDB, Cache Storage, localStorage or OPFS by the application. Original book bytes are fetched through `no-store` Range requests and exposed as an in-memory `slice()` source. Foliate reads ZIP entries on demand; PDF.js reads byte ranges and renders one page at a time. The application does not deliberately persist complete EPUB／PDF／CBZ bytes. The browser cannot control OS swapping or undocumented internal browser memory handling, but the application does not deliberately write book bytes to persistent storage. The optional local OpenList provider connects directly from the browser to the configured OpenList address and also uses `no-store` for full-file and Range reads; the original files remain in Alist／OpenList.

All user-owned reading data is partitioned by a SHA-256-derived owner ID from the Cloudflare Access JWT identity accepted at the edge. Raw email addresses and Access tokens are not stored in D1.

## Routes

- `/` — bookshelf assembled directly from the D1 cloud catalog.
- `/epub-lab/` — Reading Room for EPUB, PDF and CBZ files that already exist in the scanned D1 index.
- `/reading-stats/` — D1-backed reading history, trends, goals and cloud export.
- `/cloud/` — Alist／OpenList source configuration, path settings, directory browsing, recursive scanning and resumable indexing. The page is labelled “檔案瀏覽”.
- `/health.json` — same-origin connectivity endpoint.

## Progressive Web App (PWA)

The production web app is installable as one root-scoped PWA. Its manifest starts at `/` and covers the bookshelf, Reading Room, reading statistics, cloud source manager and device-link page. The native Tauri runtime is intentionally excluded from service-worker registration.

The root service worker caches the app route shells and same-origin static interface assets, including the Reader stylesheet, Foliate/JSZip code and the Noto Sans TC font. It uses network-first navigation and static-resource requests with Cache Storage as an offline fallback. The existing HTML/CSS/DOM and Reader controls are not restyled by the PWA layer.

**Offline boundary:** Cloudflare Access authentication, every `/api/*` request, `/health.json`, user-selected Local OpenList endpoints, upstream CDN URLs, signed download URLs, Range requests and original EPUB/PDF/CBZ bytes remain network-only at the Service Worker layer. The application separately mirrors the D1 bookshelf catalog and bounded R2 cover thumbnails into IndexedDB; it never places the complete book archive in that database or in Cache Storage／localStorage／OPFS. The PWA can reopen its cached interface shell and cached shelf metadata offline, but it cannot authenticate, refresh cloud data or open a cloud book without its source connection.

The service worker is served from `/service-worker.js` with root scope and revalidated on updates. The manifest and registration are shared by the five production web routes. Browser installation is subject to platform support and the existing Cloudflare Access policy.

## Supported sources

**Server-side providers:**

- VPS Alist
- OpenList Worker
- Mobile Device Alist

Each server-side source uses its own Cloudflare Pages Variables／Secrets for the API base URL and read-only account credentials. Pages Functions perform Alist authentication. Short-lived provider JWTs may be cached through the shared `MEDIA_AUTH_TOKEN_CACHE` KV binding; neither passwords nor JWTs reach browser JavaScript.

**Browser-direct provider:**

- Local OpenList — the browser connects to the user-configured HTTP(S) endpoint. The browser's Local Network Access permission and the OpenList server's CORS response headers still apply. The account password is sent directly to the selected OpenList endpoint, not to Pages Functions; the local source token is kept on the client.

The Pages Content Security Policy allows `connect-src 'self' http: https:` so this user-selected direct provider can reach its configured OpenList endpoint. Script, style, image, font, frame and other CSP restrictions remain separately constrained.

## Cloudflare resources

- D1: `frame-reader-db`, binding `FRAME_READER_DB`.
- Private R2: `frame-reader-covers`, binding `FRAME_READER_COVERS`.
- Shared KV: `MEDIA_AUTH_TOKEN_CACHE`. Production uses `frame-series-auth-cache-production`; Preview uses the separate Preview namespace.
- Cloudflare Access must protect the complete hostname and all Pages Functions routes.
- Pages Functions use the same Cloudflare Access edge-authentication gate as FRAME Audio. The edge validates the Access assertion; Reader derives a per-user D1 owner ID from its subject. No Reader-specific Team Domain/AUD Variables are required.

Apply migrations in order for a new database. For an existing installation, apply any missing migrations in numeric order. If the Reading Room reports `no such table: reader_annotations`, apply the idempotent repair migration below. It creates the annotation table and indexes only when missing and does not delete existing annotation data.

```sh
npx wrangler d1 execute frame-reader-db --remote --file=migrations/0009_ensure_reader_annotations.sql
```

See [Cloudflare setup](docs/CLOUDFLARE-SETUP.md) for the full binding, Access and provider configuration.

## Migration notes

The cloud catalog and cloud annotations from earlier releases remain in D1. Migration 0005 adds user-scoped preferences, per-book state and reading events. Migration 0006 removes the old unscoped `reading_events` and unused `auth_attempts` tables. Migration 0009 is an idempotent repair for installations where `reader_annotations` is missing.

On first visit, the app automatically deletes the old `frame-reader-library` IndexedDB database and all `frame-reader-*` localStorage/sessionStorage keys. Legacy local-only books and progress are intentionally discarded. Books that exist only as local imports must first be placed in an Alist／OpenList source and scanned before they can appear in this cloud-only Reader.

## Reader engine

The Reading Room uses Foliate.js ZIP Range reading for EPUB／CBZ and PDF.js Range transport for PDF. EPUB CFI, PDF page index and fixed-layout comic page index are saved to D1. PDF currently provides page rendering, previous／next navigation, zoom and width fit; EPUB-style text annotations and CFI bookmarks are not yet supported for PDF. Appearance options are validated against an allow-list before being written to D1. Reading duration is sent directly to the per-user D1 event table with idempotent event IDs.

See [Architecture](docs/ARCHITECTURE.md), [Cloudflare setup](docs/CLOUDFLARE-SETUP.md) and [third-party notices](docs/THIRD-PARTY.md).


## 共用書庫

VPS Alist、OpenList Worker 與 Mobile Device Alist 僅作為伺服器端檔案連線來源。本地 OpenList 則由瀏覽器直接連線，不經 Pages Functions。D1 書目索引、掃描進度、封面與 EPUB metadata 由所有來源共用，目錄根路徑亦使用全域共用設定。首次升級時執行 `migrations/0008_shared_provider_catalog.sql`，將先前各來源的目錄索引合併至共用命名空間；原來源資料列不刪除。

## Android app

The Android app shell is in `android/`. It reuses the production FRAME Reader site in an embedded WebView and intercepts server-side `/api/cloud/file?delivery=redirect` requests for EPUB／PDF Books and CBZ／EPUB Comics. The native transport sends the Cloudflare Access cookie only to the protected Pages endpoint, follows its actual 302 to the signed storage URL, and returns the upstream body to WebView without relaying file bytes through Pages. It forwards valid Range headers. If native direct delivery fails, the Reader falls back to the existing Cloudflare Pages stream. The Reading Room's existing engine status line reports `HTTP 302 網盤直連` or `Cloudflare 代理載入` according to the returned file object.

The Android shell uses a dedicated User-Agent marker and skips the browser PWA Service Worker so native request interception remains in control. WebView HTTP resource caching is disabled (`LOAD_NO_CACHE`) and its legacy HTTP cache is cleared on startup, while DOM storage／IndexedDB remains enabled for the bookshelf catalog and cover thumbnails. The native 302 transport disables URLConnection caching and forcibly returns `Cache-Control: private, no-store`; its 206 Range bodies are streamed to WebView for ZIP entry or PDF page reads. The Reader application does not create a book temp file or persist complete EPUB／CBZ archives. Android's OS memory manager and internal WebView Blob／image handling remain outside application control. Android EPUB／CBZ and PDF use the shared Range-backed source; PDF.js reads 256 KiB ranges and renders a single page canvas.

## Native macOS app

The desktop app is maintained separately in `macos/` and uses Tauri with the shared Reader web assets and native WebDAV / Range transport. See [`macos/README.md`](macos/README.md) for build and data-storage details. Its packaging workflow is `.github/workflows/macos-dmg.yml`.

## Retired Flutter client

The former Flutter Web / Android / macOS client, its dedicated Native CI and its migration / parity checklists were retired from the current `main` branch on 2026-12-15. The historical source and commits remain in Git history; the current production Reader is the `pages/` web/PWA application, with separate Android WebView and macOS Tauri shells.

## VPS Alist endpoint

The canonical VPS Alist API base URL for this deployment is `https://drive.66888777.xyz`.
Set `ALIST_VPS_API_BASE_URL` to this URL separately in the Cloudflare Pages Preview and Production environments. Keep the existing upstream account credentials in Cloudflare Secrets; do not commit credentials or tokens.

## Production deployment note

Cloudflare Access must protect the complete Production hostname, Preview deployments, and every custom hostname. After changing Access hostname coverage or policies, verify the Access application still covers every Pages route. Keep the existing D1, R2 and KV bindings unchanged.


## Range reading and PDF support (2026-12-13)

- EPUB／CBZ now use Foliate's ZIP reader with a Range-backed slice() source. The reader fetches ZIP directory data and only the entries needed for current reading, rather than downloading the complete archive first.
- PDF books are indexed under the Books library. PDF.js 6.5.438 uses a same-origin allowlisted asset route and a custom PDFDataRangeTransport; it requests 256 KiB byte ranges, disables streaming/auto-fetch, and renders one page at a time. Previous／next, zoom and fit-to-width controls are available. Current PDF page index/percent is saved to D1.
- Android keeps the authenticated Pages 302 flow: native transport follows the actual redirect and forwards each Range request to the signed storage URL, returning upstream 206／Content-Range. A failed native Range request may fall back to the same-origin Pages Range proxy. Access 401 is not masked as a fallback.
- Web／PWA use the same-origin Pages Range proxy; Local OpenList and Mac Tauri WebDAV use their own Range source adapters. All sources implement the same Reader file-slice interface.
- Original EPUB／PDF／CBZ bytes remain on Alist／OpenList. Range responses are no-store and are not stored by the Service Worker or IndexedDB. This is an application-level persistence boundary, not a guarantee about OS swap or browser/WebView internal memory.
- **Validation:** PWA integrity [Run #350](https://github.com/KimKingv2/frame-ebook/actions/runs/49101446220) completed／success for syntax, route integration, static Range checks and cache boundaries. Production deployment, actual browser 206／Content-Range behavior, PDF.js runtime, D1 resume, and Android native 302 Range E2E still require functional verification.


### Range response compatibility fix

- The Reader no longer assumes a storage provider must return exactly the same start/end pair as each requested Range. A valid 206 may return a shorter contiguous segment or an aligned segment that begins before the requested byte; the source adapter now verifies its Content-Range and body length and assembles the exact requested slice from contiguous verified segments.
- Each requested slice is bounded to 64 sub-range requests. A 200 full-file response is still rejected. Gaps, invalid Content-Range, body-length mismatch, and a numeric source total that differs from the D1 indexed size are rejected with specific diagnostics. When the indexed size is stale, the Reader asks for a folder incremental scan.
- Added unit coverage in `.github/scripts/test-reader-range.mjs` for exact／clamped／aligned 206, unknown total, rejected 200, stale index size, uncovered byte gap, body length mismatch and the request bound.
- The source and Service Worker were subsequently advanced to cache version `20261213-pdf-range-r4`; validation [PWA Run #363](https://github.com/KimKingv2/frame-ebook/actions/runs/49105654094) completed／success, including Local OpenList CORS-hidden header coverage.
- Functional browser／PWA／Android upstream 206 verification is still required. CI verifies the assembler with simulated responses, not every real Alist／OpenList provider.


### Local OpenList CORS Range response headers

- Local OpenList is fetched directly from the browser as a cross-origin request. Browsers do not expose `Content-Range` to JavaScript unless the final response includes `Access-Control-Expose-Headers: Content-Range`; a visible HTTP 206 can therefore arrive while `response.headers.get("Content-Range")` returns null.
- The Local OpenList adapter has a narrow compatibility fallback: only a cross-origin `Response.type === "cors"` with HTTP 206 and a response body whose byte length exactly equals the requested byte count may be accepted using the requested offsets. Short／clamped bodies without a visible Content-Range are rejected because their true offsets cannot be verified.
- Pages same-origin proxy and Android native 302 paths do not use this fallback; they continue to require the actual Content-Range. HTTP 200 full-file responses remain rejected everywhere.
- Where the final file host or reverse proxy can be configured, expose `Content-Range` explicitly. The relevant CORS header must be present on the final response after redirects, not only on the OpenList API response.
- Source and Service Worker cache version: `20261213-pdf-range-r4`. PWA integrity [Run #363](https://github.com/KimKingv2/frame-ebook/actions/runs/49105654094) completed／success. This verifies the simulated fallback and static integration; actual Local OpenList／provider runtime still needs the user's EPUB retest.
