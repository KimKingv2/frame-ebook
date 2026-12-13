const PDFJS_VERSION = "6.5.438";
const CDN_ROOT = "https://cdn.jsdelivr.net/npm/pdfjs-dist@" + PDFJS_VERSION + "/";
const EXACT_FILES = new Set([
  "legacy/build/pdf.mjs",
  "legacy/build/pdf.worker.mjs"
]);

function allowedPath(path) {
  if (EXACT_FILES.has(path)) return true;
  if (/^cmaps\/[A-Za-z0-9._-]+\.bcmap$/.test(path)) return true;
  if (/^standard_fonts\/[A-Za-z0-9._-]+\.(?:pfb|ttf|otf|cff)$/.test(path)) return true;
  return false;
}

function contentType(path) {
  if (path.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".bcmap") || path.endsWith(".pfb") || path.endsWith(".cff")) return "application/octet-stream";
  if (path.endsWith(".ttf")) return "font/ttf";
  if (path.endsWith(".otf")) return "font/otf";
  return "application/octet-stream";
}

async function serve(request) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" }
    });
  }

  const url = new URL(request.url);
  const prefix = "/vendor/pdfjs/" + PDFJS_VERSION + "/";
  if (!url.pathname.startsWith(prefix)) {
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  const path = url.pathname.slice(prefix.length);
  if (!path || path.includes("\\") || path.split("/").some(part => !part || part === "." || part === "..") || !allowedPath(path)) {
    return new Response("PDF.js asset not found", {
      status: 404,
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
    });
  }

  let upstream;
  try {
    upstream = await fetch(CDN_ROOT + path, {
      method: request.method,
      headers: { Accept: "*/*" },
      redirect: "error",
      cf: { cacheTtl: 31536000, cacheEverything: true }
    });
  } catch {
    return new Response("PDF.js asset source is temporarily unavailable.", {
      status: 502,
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" }
    });
  }

  if (!upstream.ok) {
    try { await upstream.body?.cancel(); } catch (_) {}
    return new Response("PDF.js asset source returned HTTP " + upstream.status, {
      status: 502,
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" }
    });
  }

  const headers = new Headers({
    "Content-Type": contentType(path),
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin"
  });
  const length = upstream.headers.get("Content-Length");
  if (length) headers.set("Content-Length", length);
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: 200,
    headers
  });
}

export async function onRequestGet(context) {
  return serve(context.request);
}

export async function onRequestHead(context) {
  return serve(context.request);
}
