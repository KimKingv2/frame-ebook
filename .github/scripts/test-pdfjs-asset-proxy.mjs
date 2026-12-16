import assert from "node:assert/strict";
import test from "node:test";
import { onRequestGet } from "../../functions/vendor/pdfjs/[[path]].js";

const origin = "https://frame-ebook.pages.dev";
const path = "/vendor/pdfjs/6.5.438/legacy/build/pdf.mjs";
const expectedUpstreamPath = "/npm/pdfjs-dist@6.5.438/legacy/build/pdf.mjs";

async function withMockFetch(mockFetch, callback) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("follows a bounded HTTPS redirect within jsdelivr.net", async () => {
  const calls = [];
  await withMockFetch(async (url, options) => {
    calls.push({ url: String(url), options });
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://fastly.jsdelivr.net" + expectedUpstreamPath }
      });
    }
    return new Response("export const pdfjsVersion = '6.5.438';", {
      status: 200,
      headers: {
        "Content-Type": "text/javascript",
        "Content-Length": "999"
      }
    });
  }, async () => {
    const response = await onRequestGet({
      request: new Request(origin + path)
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "text/javascript; charset=utf-8");
    assert.equal(response.headers.get("X-PDFJS-Proxy-Redirects"), "1");
    assert.equal(response.headers.get("Content-Length"), null);
    assert.match(await response.text(), /pdfjsVersion/);
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://cdn.jsdelivr.net" + expectedUpstreamPath);
  assert.equal(calls[1].url, "https://fastly.jsdelivr.net" + expectedUpstreamPath);
  assert.equal(calls[0].options.redirect, "manual");
  assert.equal(calls[1].options.redirect, "manual");
});

test("rejects redirects outside the jsdelivr.net domain", async () => {
  let calls = 0;
  await withMockFetch(async () => {
    calls += 1;
    return new Response(null, {
      status: 302,
      headers: { Location: "https://attacker.example" + expectedUpstreamPath }
    });
  }, async () => {
    const response = await onRequestGet({ request: new Request(origin + path) });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("X-PDFJS-Proxy-Error"), "redirect-rejected");
  });
  assert.equal(calls, 1);
});

test("rejects redirects that change the pinned package path", async () => {
  let calls = 0;
  await withMockFetch(async () => {
    calls += 1;
    return new Response(null, {
      status: 302,
      headers: { Location: "https://fastly.jsdelivr.net/npm/pdfjs-dist@6.5.437/legacy/build/pdf.mjs" }
    });
  }, async () => {
    const response = await onRequestGet({ request: new Request(origin + path) });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("X-PDFJS-Proxy-Error"), "redirect-rejected");
  });
  assert.equal(calls, 1);
});

test("stops after the configured redirect limit", async () => {
  let calls = 0;
  await withMockFetch(async () => {
    calls += 1;
    return new Response(null, {
      status: 302,
      headers: {
        Location: "https://edge" + calls + ".jsdelivr.net" + expectedUpstreamPath
      }
    });
  }, async () => {
    const response = await onRequestGet({ request: new Request(origin + path) });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("X-PDFJS-Proxy-Error"), "redirect-limit");
  });
  assert.equal(calls, 5);
});

test("reports upstream fetch and HTTP failures distinctly", async () => {
  await withMockFetch(async () => {
    throw new TypeError("simulated network failure");
  }, async () => {
    const response = await onRequestGet({ request: new Request(origin + path) });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("X-PDFJS-Proxy-Error"), "upstream-fetch-failed");
  });

  await withMockFetch(async () => new Response("not found", { status: 404 }), async () => {
    const response = await onRequestGet({ request: new Request(origin + path) });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("X-PDFJS-Proxy-Error"), "upstream-http-404");
  });
});

test("rejects unknown asset paths before contacting the CDN", async () => {
  let calls = 0;
  await withMockFetch(async () => {
    calls += 1;
    return new Response("unexpected");
  }, async () => {
    const response = await onRequestGet({
      request: new Request(origin + "/vendor/pdfjs/6.5.438/legacy/build/other.mjs")
    });
    assert.equal(response.status, 404);
  });
  assert.equal(calls, 0);
});


test("serves the pinned PDF.js image decoders, no-WASM fallbacks, and ICC profile", async () => {
  const assets = [
    ["wasm/openjpeg.wasm", "application/wasm"],
    ["wasm/openjpeg_nowasm_fallback.js", "text/javascript; charset=utf-8"],
    ["wasm/jbig2.wasm", "application/wasm"],
    ["wasm/jbig2_nowasm_fallback.js", "text/javascript; charset=utf-8"],
    ["wasm/qcms_bg.wasm", "application/wasm"],
    ["iccs/CGATS001Compat-v2-micro.icc", "application/octet-stream"]
  ];
  const calls = [];
  await withMockFetch(async (url, options) => {
    calls.push({url: String(url), options});
    return new Response(new Uint8Array([1, 2, 3]), {status: 200});
  }, async () => {
    for (const [asset, expectedType] of assets) {
      const response = await onRequestGet({
        request: new Request(origin + "/vendor/pdfjs/6.5.438/" + asset)
      });
      assert.equal(response.status, 200, asset + " is available through the pinned proxy");
      assert.equal(response.headers.get("Content-Type"), expectedType, asset + " has the correct MIME type");
    }
  });
  assert.equal(calls.length, assets.length);
  assert.ok(calls.every(call => call.url.startsWith("https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/")),
    "every decoder/profile request remains pinned to the exact PDF.js release");
});

test("does not expose unrelated WASM or ICC files", async () => {
  let calls = 0;
  await withMockFetch(async () => {
    calls += 1;
    return new Response("unexpected");
  }, async () => {
    for (const asset of [
      "wasm/quickjs-eval.wasm",
      "wasm/unlisted.wasm",
      "iccs/other-profile.icc"
    ]) {
      const response = await onRequestGet({
        request: new Request(origin + "/vendor/pdfjs/6.5.438/" + asset)
      });
      assert.equal(response.status, 404, asset + " stays outside the allowlist");
    }
  });
  assert.equal(calls, 0);
});
