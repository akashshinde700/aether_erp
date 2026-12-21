/**
 * Node.js instrumentation hook (auto-loaded by Next.js from src/instrumentation.ts).
 *
 * Runs once at server startup, before any request is handled. In direct
 * (no-proxy) deployments it removes client-supplied `x-forwarded-for` /
 * `x-real-ip` headers from raw Node requests so that Next.js fills
 * `x-forwarded-for` from the real socket address instead. This makes the
 * per-IP login rate limit unspoofable without a reverse proxy.
 *
 * Set TRUST_PROXY=true when a reverse proxy owns those headers.
 * Only `x-forwarded-for` / `x-real-ip` are touched — host/proto/port headers
 * used by redirect and CSRF checks are left intact.
 *
 * The actual patch lives in src/instrumentation.node.ts (node:http is not
 * available to the Edge Runtime compile pass of this file).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { patchForwardingHeaders } = await import("./instrumentation.node");
  patchForwardingHeaders();
}
