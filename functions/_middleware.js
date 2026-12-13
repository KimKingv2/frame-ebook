import { json, getAccessCacheScope } from "./_lib/common.js";

const CACHE_SCOPE_COOKIE = "__Host-FRAME_READER_CACHE_SCOPE";

export async function onRequest(context) {
  const { request, env } = context;
  const pathname = new URL(request.url).pathname;

  if (pathname.startsWith("/api/")) {
    // Cloudflare Access authenticates the visitor at the edge and injects this
    // assertion only after successful authentication.
    if (!request.headers.get("Cf-Access-Jwt-Assertion")) {
      return json({ error: "Cloudflare Access 驗證未完成，請重新登入後再試。" }, 403);
    }
    return context.next();
  }

  const response = await context.next();
  const acceptsHtml = String(request.headers.get("Accept") || "").toLowerCase().includes("text/html");
  if (request.method !== "GET" || request.mode !== "navigate" || !acceptsHtml || !response.ok ||
      !response.headers.get("Content-Type")?.toLowerCase().includes("text/html")) {
    return response;
  }

  // Cloudflare Access already validated this request at the edge. Reuse that
  // request identity to issue a host-only, short-lived, one-way cache scope.
  // This hash is not an authentication credential and contains no email.
  try {
    const { identity, cacheScope } = await getAccessCacheScope(request, env);
    const maxAge = Math.min(3600, Math.floor(Number(identity.expiresAt || 0) - Date.now() / 1000));
    if (!/^[a-f0-9]{64}$/i.test(String(cacheScope || "")) || maxAge <= 0) return response;

    const updated = new Response(response.body, response);
    updated.headers.append(
      "Set-Cookie",
      CACHE_SCOPE_COOKIE + "=" + cacheScope + "; Path=/; Secure; SameSite=Strict; Max-Age=" + maxAge
    );
    return updated;
  } catch (error) {
    console.warn("FRAME Reader cache-scope cookie was not issued:", error?.message || error);
    return response;
  }
}
