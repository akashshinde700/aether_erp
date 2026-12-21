/**
 * Client IP resolution for rate limiting.
 *
 * Two deployment modes:
 *
 * - **Direct (default, e.g. plain-HTTP factory LAN):** `src/instrumentation.ts`
 *   strips inbound `x-forwarded-for` / `x-real-ip` at the Node socket boundary,
 *   so Next.js fills `x-forwarded-for` from the real socket address
 *   (`base-server.js` does `req.headers['x-forwarded-for'] ??= socket.remoteAddress`).
 *   A client can no longer spoof its way past the per-IP login rate limit.
 *
 * - **Behind a reverse proxy (`TRUST_PROXY=true`):** forwarding headers are kept.
 *   A single appending proxy yields `x-forwarded-for: <possibly-spoofed-prefix>, <real-client>`,
 *   so we take the **last** entry — the address the trusted proxy actually observed.
 *
 * The per-account (`email`) limiter is independent of this and never trusts headers.
 */

const TRUST_PROXY = process.env.TRUST_PROXY === "true";

/** Headers stripped when no trusted proxy is configured (see instrumentation.ts). */
export const UNTRUSTED_FORWARDING_HEADERS = ["x-forwarded-for", "x-real-ip"] as const;

function lastEntry(value: string | null | undefined): string | null {
  if (!value) return null;
  // Last entry is the one appended by our immediate (trusted) proxy.
  const parts = value.split(",").map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

/** Resolve the client IP used for rate limiting from request headers. */
export function clientIpFromHeaders(headers: Headers, trustProxy = TRUST_PROXY): string {
  if (trustProxy) {
    return lastEntry(headers.get("x-forwarded-for")) ?? lastEntry(headers.get("x-real-ip")) ?? "unknown";
  }
  // Direct mode: instrumentation.ts removed client-supplied forwarding headers,
  // so whatever Next.js exposes here came from the socket address.
  return lastEntry(headers.get("x-forwarded-for")) ?? "unknown";
}

/**
 * Remove client-controllable forwarding headers from a raw Node request header bag
 * unless a trusted proxy is configured. Runs before Next.js sees the request.
 */
export function stripUntrustedForwardingHeaders(
  rawHeaders: Record<string, unknown>,
  trustProxy = TRUST_PROXY,
): void {
  if (trustProxy) return;
  for (const name of UNTRUSTED_FORWARDING_HEADERS) {
    delete rawHeaders[name];
  }
}
