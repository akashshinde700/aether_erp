import { NextResponse, type NextRequest } from "next/server";

/**
 * True when the browser reached us over HTTPS (directly, via a TLS-terminating proxy,
 * or as declared by an https APP_ORIGIN). Production builds are often served over plain
 * HTTP on a factory LAN (e.g. http://192.168.1.10:3000); there a `Secure` cookie is never
 * stored and `upgrade-insecure-requests` rewrites every request to https, so both login
 * and navigation break. Edge-runtime safe (used by src/proxy.ts).
 */
export function isHttpsRequest(req: NextRequest): boolean {
  const configured = process.env.APP_ORIGIN?.trim();
  if (configured) {
    try {
      return new URL(configured).protocol === "https:";
    } catch {
      /* ignore malformed APP_ORIGIN */
    }
  }
  if (req.nextUrl.protocol === "https:") return true;
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return forwarded === "https";
}

/**
 * Redirect to a same-site path; off-site targets ("//x", "https://x") fall back to /login.
 * Without `requestOrigin` the Location stays relative (or uses APP_ORIGIN) so a forged Host
 * header cannot send users off-site; it is set after construction because NextResponse
 * validates a constructor Location as an absolute URL and throws "Invalid URL".
 * Proxy (middleware) responses must pass `requestOrigin`: Next.js itself parses a proxy
 * Location as an absolute URL. Those responses are `no-store`, so a forged Host only
 * affects the forger's own request.
 */
export function sameSiteRedirect(pathname: string, status: 303 | 307, requestOrigin?: string): NextResponse {
  const safePath = pathname.startsWith("/") && !pathname.startsWith("//") ? pathname : "/login";
  let location = safePath;
  for (const base of [process.env.APP_ORIGIN?.trim(), requestOrigin]) {
    if (!base) continue;
    try {
      location = new URL(safePath, new URL(base).origin).toString();
      break;
    } catch {
      /* ignore malformed origin */
    }
  }
  const res = new NextResponse(null, { status });
  res.headers.set("location", location);
  res.headers.set("Cache-Control", "private, no-store, max-age=0");
  return res;
}

/**
 * Canonical host: when APP_ORIGIN (its first entry) is a www origin such as
 * https://www.erp.example.com, a request for the bare host (erp.example.com, any port, also
 * with the DNS root dot: "erp.example.com.") gets a 308 to the same path and query on
 * APP_ORIGIN. Every other host (www, 127.0.0.1:3333, localhost, a LAN address) is left alone.
 * The Location is concatenated, never `new URL(path, base)`, so a path like
 * "//evil.example/x" stays on our host.
 */
export function canonicalHostRedirect(req: NextRequest): NextResponse | null {
  const configured = process.env.APP_ORIGIN?.split(",")[0]?.trim();
  if (!configured) return null;
  let canonical: URL;
  try {
    canonical = new URL(configured);
  } catch {
    return null; // malformed APP_ORIGIN: no redirect
  }
  if (!canonical.hostname.startsWith("www.")) return null;
  const bare = canonical.hostname.slice("www.".length);
  const host = (req.headers.get("host") ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!bare || host !== bare) return null;
  const res = new NextResponse(null, { status: 308 });
  res.headers.set("location", canonical.origin + req.nextUrl.pathname + req.nextUrl.search);
  res.headers.set("Cache-Control", "private, no-store, max-age=0");
  return res;
}
