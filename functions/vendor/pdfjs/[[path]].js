const PDFJS_VERSION = "6.5.438";
const CDN_ROOT = "https://cdn.jsdelivr.net";
const MAX_REDIRECTS = 4;
const EXACT_FILES = new Set([
  "legacy/build/pdf.mjs",
  "legacy/build/pdf.worker.mjs"
]);
const IMAGE_DECODER_FILES = new Set([
  "wasm/openjpeg.wasm",
  "wasm/openjpeg_nowasm_fallback.js",
  "wasm/jbig2.wasm",
  "wasm/jbig2_nowasm_fallback.js",
  "wasm/qcms_bg.wasm"
]);
const ICC_FILES = new Set([
  "iccs/CGATS001Compat-v2-micro.icc"
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function allowedPath(path) {
  if (EXACT_FILES.has(path) || IMAGE_DECODER_FILES.has(path) || ICC_FILES.has(path)) return true;
  if (/^cmaps\/[A-Za-z0-9._-]+\.bcmap$/.test(path)) return true;
  if (/^standard_fonts\/[A-Za-z0-9._-]+\.(?:pfb|ttf|otf|cff)$/.test(path)) return true;
  return false;
}

function contentType(path) {
  if (path.endsWith(".mjs") || path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".wasm")) return "application/wasm";
  if (path.endsWith(".bcmap") || path.endsWith(".pfb") || path.endsWith(".cff") || path.endsWith(".icc")) return "application/octet-stream";
  if (path.endsWith(".ttf")) return "font/ttf";
  if (path.endsWith(".otf")) return "font/otf";
  return "application/octet-stream";
}

function proxyError(message, code) {
  return new Response(message, {
    status: 502,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "X-PDFJS-Proxy-Error": code
    }
  });
}

function trustedRedirect(location, currentUrl, expectedPath) {
  let target;
  try {
    target = new URL(location, currentUrl);
  } catch {
    return null;
  }

  const trustedHost = target.hostname === "jsdelivr.net" ||
    target.hostname.endsWith(".jsdelivr.net");
  if (
    target.protocol !== "https:" ||
    !trustedHost ||
    target.username ||
    target.password ||
    target.port ||
    target.pathname !== expectedPath ||
    target.search !== currentUrl.search ||
    target.hash
  ) {
    return null;
  }
  return target;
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
    return new Response("Not found", {
      status: 404,
      headers: { "Cache-Control": "no-store" }
    });
  }

  const path = url.pathname.slice(prefix.length);
  if (
    !path ||
    path.includes("\\") ||
    path.split("/").some(part => !part || part === "." || part === "..") ||
    !allowedPath(path)
  ) {
    return new Response("PDF.js asset not found", {
      status: 404,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      }
    });
  }

  const expectedPath = "/npm/pdfjs-dist@" + PDFJS_VERSION + "/" + path;
  let upstreamUrl = new URL(expectedPath, CDN_ROOT);
  let upstream;
  let redirects = 0;

  while (true) {
    try {
      upstream = await fetch(upstreamUrl.toString(), {
        method: request.method,
        headers: { Accept: "*/*" },
        // jsDelivr can move traffic between its CDN providers with redirects.
        // Follow only bounded HTTPS redirects that stay on jsdelivr.net and
        // preserve the exact pinned package path.
        redirect: "manual",
        cf: { cacheTtl: 31536000, cacheEverything: true }
      });
    } catch {
      return proxyError(
        "PDF.js asset source is temporarily unavailable.",
        "upstream-fetch-failed"
      );
    }

    if (!REDIRECT_STATUSES.has(upstream.status)) break;
    if (redirects >= MAX_REDIRECTS) {
      try { await upstream.body?.cancel(); } catch (_) {}
      return proxyError("PDF.js asset source exceeded the redirect limit.", "redirect-limit");
    }

    const location = upstream.headers.get("Location");
    const target = location && trustedRedirect(location, upstreamUrl, expectedPath);
    try { await upstream.body?.cancel(); } catch (_) {}
    if (!target) {
      return proxyError("PDF.js asset source returned an untrusted redirect.", "redirect-rejected");
    }

    upstreamUrl = target;
    redirects += 1;
  }

  if (!upstream.ok) {
    const status = upstream.status;
    try { await upstream.body?.cancel(); } catch (_) {}
    return proxyError(
      "PDF.js asset source returned HTTP " + status + ".",
      "upstream-http-" + status
    );
  }

  const headers = new Headers({
    "Content-Type": contentType(path),
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-PDFJS-Proxy-Redirects": String(redirects)
  });
  // Do not forward Content-Length: the edge runtime may decode an upstream
  // response before streaming it, making the original length inaccurate.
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
