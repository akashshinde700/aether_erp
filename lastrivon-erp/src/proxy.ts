import { NextRequest, NextResponse } from "next/server";
import { jwtVerify } from "jose";
import { can, isRoleName, moduleForPath, requiresWriteForPath } from "@/lib/permissions";

const SESSION_COOKIE = "lastrivon_session";

const jwtSecret =
  process.env.JWT_SECRET ||
  (process.env.NODE_ENV === "production" ? "" : "local-only-development-secret-not-for-deployment");

if (!jwtSecret || (process.env.NODE_ENV === "production" && new TextEncoder().encode(jwtSecret).length < 32)) {
  throw new Error("JWT_SECRET must be configured with at least 32 bytes in production.");
}
const secret = new TextEncoder().encode(jwtSecret);

function clearSessionCookie(res: NextResponse): NextResponse {
  res.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return res;
}

function safeRedirect(pathname: string, clearCookie = false): NextResponse {
  const safePath = pathname.startsWith("/") && !pathname.startsWith("//") ? pathname : "/login";
  const configuredOrigin = process.env.APP_ORIGIN?.trim();
  const location = configuredOrigin ? new URL(safePath, configuredOrigin).toString() : safePath;
  const res = new NextResponse(null, { status: 307, headers: { location } });
  return clearCookie ? clearSessionCookie(res) : res;
}

function continueWithSecurityPolicy(req: NextRequest, clearCookie = false): NextResponse {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  const nonce = btoa(String.fromCharCode(...bytes));
  const scriptSrc = `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'"}`;
  const policy = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-src 'self' blob:",
    "frame-ancestors 'none'",
    "form-action 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${process.env.NODE_ENV === "production" ? "" : " ws: wss:"}`,
    "worker-src 'self'",
    "manifest-src 'self'",
    ...(process.env.NODE_ENV === "production" ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", policy);
  if (req.nextUrl.pathname !== "/offline") {
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
  }
  return clearCookie ? clearSessionCookie(response) : response;
}

export async function proxy(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  let valid = false;
  let role: string | null = null;
  if (token) {
    try {
      const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
      const id = Number(payload.id);
      if (Number.isSafeInteger(id) && id > 0 && isRoleName(payload.role)) {
        valid = true;
        role = payload.role;
      }
    } catch {
      valid = false;
    }
  }

  const { pathname, searchParams } = req.nextUrl;
  const expired = searchParams.get("expired") === "1";

  if (pathname === "/offline" || pathname === "/sw.js" || pathname === "/manifest.webmanifest") {
    return continueWithSecurityPolicy(req);
  }
  if (pathname === "/" || pathname === "/login") {
    // Break redirect loops when a server component rejected a still-signed JWT
    // (e.g. account deactivated or deleted) by clearing the cookie and showing /login.
    if (pathname === "/login" && expired) {
      return continueWithSecurityPolicy(req, Boolean(token));
    }
    if (valid) return safeRedirect("/home");
    return continueWithSecurityPolicy(req, Boolean(token));
  }
  if (!valid || !role) {
    return safeRedirect("/login", Boolean(token));
  }

  // Page-level RBAC (fail closed when a module matches or when /new requires write)
  const mod = moduleForPath(pathname);
  if (mod) {
    const action = requiresWriteForPath(pathname) ? "write" : "read";
    if (!can(role, mod, action)) {
      return safeRedirect("/home");
    }
  }

  return continueWithSecurityPolicy(req);
}

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|svg|ico|webp)).*)"],
};
