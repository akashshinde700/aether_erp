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
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { stripUntrustedForwardingHeaders } = await import("./lib/client-ip");
  const http = await import("node:http");
  const originalEmit = http.Server.prototype.emit;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (http.Server.prototype as any).emit = function (this: unknown, event: string, ...args: unknown[]) {
    if (event === "request" && args.length >= 1 && args[0] && typeof args[0] === "object") {
      const req = args[0] as { headers?: Record<string, unknown> };
      if (req.headers) stripUntrustedForwardingHeaders(req.headers);
    }
    return originalEmit.apply(this, [event, ...args] as never);
  };
}
