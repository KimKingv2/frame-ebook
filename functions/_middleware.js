import { json } from "./_lib/common.js";

export async function onRequest(context) {
  const pathname = new URL(context.request.url).pathname;
  if (!pathname.startsWith("/api/")) return context.next();

  // Match FRAME Audio: Cloudflare Access authenticates the visitor at the edge
  // and injects this assertion only after successful authentication.
  if (!context.request.headers.get("Cf-Access-Jwt-Assertion")) {
    return json({ error: "Cloudflare Access 驗證未完成，請重新登入後再試。" }, 403);
  }

  return context.next();
}
