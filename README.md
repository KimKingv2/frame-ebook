# FRAME Reader

**A private cloud bookshelf for EPUB and comics.**

FRAME Reader adds books through a recursive scan of a configured Alist／OpenList source. It does not offer local filesystem import. Source connections support both server-side providers and an optional browser-direct Local OpenList provider.

## Current architecture

| Data | Authoritative storage |
|---|---|
| Original EPUB / CBZ files | Alist／OpenList |
| Book and comic index, scan cursors | Cloudflare D1 |
| Cover thumbnails | Private Cloudflare R2 |
| Per-user bookshelf preferences and source/root selection | Cloudflare D1 |
| Reading position (EPUB CFI / comic page), per-book metadata and appearance | Cloudflare D1 |
| Bookmarks, highlights and notes | Cloudflare D1 |
| Reading history, statistics and daily goal | Cloudflare D1 |

The browser uses in-memory objects only for the active page and reading session. It does not create an IndexedDB bookshelf or persist personal reading state in localStorage. For server-side providers, file access is fetched through the protected Pages Functions proxy and held in memory while reading. The optional local OpenList provider connects directly from the browser to the configured OpenList address; the original files remain in Alist／OpenList.

All user-owned reading data is partitioned by a SHA-256-derived owner ID from the Cloudflare Access JWT identity accepted at the edge. Raw email addresses and Access tokens are not stored in D1.

## Routes

- `/` — bookshelf assembled directly from the D1 cloud catalog.
- `/epub-lab/` — Reading Room for EPUB and CBZ files that already exist in the scanned D1 index.
- `/reading-stats/` — D1-backed reading history, trends, goals and cloud export.
- `/cloud/` — Alist／OpenList source configuration, path settings, directory browsing, recursive scanning and resumable indexing. The page is labelled “檔案瀏覽”.
- `/health.json` — same-origin connectivity endpoint.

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

The Reading Room uses the pinned Foliate.js reader and JSZip for EPUB / CBZ parsing. EPUB CFI and fixed-layout comic page index are saved to D1. Appearance options are validated against an allow-list before being written to D1. Reading duration is sent directly to the per-user D1 event table with idempotent event IDs.

See [Architecture](docs/ARCHITECTURE.md), [Cloudflare setup](docs/CLOUDFLARE-SETUP.md) and [third-party notices](docs/THIRD-PARTY.md).


## 共用書庫

VPS Alist、OpenList Worker 與 Mobile Device Alist 僅作為伺服器端檔案連線來源。本地 OpenList 則由瀏覽器直接連線，不經 Pages Functions。D1 書目索引、掃描進度、封面與 EPUB metadata 由所有來源共用，目錄根路徑亦使用全域共用設定。首次升級時執行 `migrations/0008_shared_provider_catalog.sql`，將先前各來源的目錄索引合併至共用命名空間；原來源資料列不刪除。

## Android app

The Android app prototype is in `android/`. It reuses the production FRAME Ebook site in an embedded WebView and intercepts only comic-library `delivery=redirect` file requests. Android follows the authenticated Pages 302 to the signed storage URL and streams the upstream response back to the same-origin reader request. The native transport forwards byte-range headers when present.

The first milestone still uses the website's current full-archive EPUB loading path. It avoids relaying comic bytes through Cloudflare Pages, but lazy ZIP range loading is a separate follow-up.

## VPS Alist endpoint

The canonical VPS Alist API base URL for this deployment is `https://drive.66888777.xyz`.
Set `ALIST_VPS_API_BASE_URL` to this URL separately in the Cloudflare Pages Preview and Production environments. Keep the existing upstream account credentials in Cloudflare Secrets; do not commit credentials or tokens.

## Production deployment note

Cloudflare Access must protect the complete Production hostname, Preview deployments, and every custom hostname. After changing Access hostname coverage or policies, verify the Access application still covers every Pages route. Keep the existing D1, R2 and KV bindings unchanged.
