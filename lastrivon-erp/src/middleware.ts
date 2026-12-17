import { NextRequest, NextResponse } from "next/server";
import { jwtVerify } from "jose";
import { MODULES } from "@/lib/permissions";

const jwtSecret = process.env.JWT_SECRET || (process.env.NODE_ENV === "production" ? "" : "local-only-development-secret-not-for-deployment");
if (!jwtSecret || (process.env.NODE_ENV === "production" && new TextEncoder().encode(jwtSecret).length < 32)) {
  throw new Error("JWT_SECRET must be configured with at least 32 bytes in production.");
}
const secret = new TextEncoder().encode(jwtSecret);

function continueWithSecurityPolicy(req: NextRequest) {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  const nonce = btoa(String.fromCharCode(...bytes));
  const scriptSrc = `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'"}`;
  const policy = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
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
  return response;
}

// path prefix -> permission-matrix module key (longest prefixes first)
const PAGE_MODULES: [RegExp, string][] = [
  [/^\/my-work/, "my-work"],
  [/^\/my-projects/, "my-projects"],
  [/^\/departments/, "departments"],
  [/^\/department(\/|$)/, "department"],
  [/^\/approvals/, "approvals"],
  [/^\/home/, "dashboard"],
  [/^\/parties/, "parties"],
  [/^\/quotations/, "quotations"],
  [/^\/sales-orders/, "sales-orders"],
  [/^\/invoices/, "invoices"],
  [/^\/dispatch/, "dispatch"],
  [/^\/sales-returns/, "sales-returns"],
  [/^\/purchase-orders/, "purchase-orders"],
  [/^\/purchase-returns/, "purchase-returns"],
  [/^\/grn/, "grn"],
  [/^\/items/, "items"],
  [/^\/warehouses/, "warehouses"],
  [/^\/stock-entries/, "stock-entries"],
  [/^\/stock(\/|$)/, "stock"],
  [/^\/accounts/, "accounts"],
  [/^\/journals/, "journals"],
  [/^\/payments/, "payments"],
  [/^\/expenses/, "expenses"],
  [/^\/reports/, "reports"],
  [/^\/boms/, "boms"],
  [/^\/jobcards/, "jobcards"],
  [/^\/production/, "production"],
  [/^\/quality/, "quality"],
  [/^\/jobwork/, "jobwork"],
  [/^\/scheduling/, "scheduling"],
  [/^\/employees/, "employees"],
  [/^\/leaves/, "leaves"],
  [/^\/leads/, "leads"],
  [/^\/users/, "users"],
  [/^\/tools/, "tools"],
  [/^\/settings\/numbering/, "numbering"],
  [/^\/settings/, "settings"],
  [/^\/notifications/, "notifications"],
  [/^\/customer-material/, "customer-material"],
  [/^\/vendor-bills/, "vendor-bills"],
  [/^\/back-orders/, "back-orders"],
  [/^\/machines/, "machines"],
  [/^\/processes/, "processes"],
  [/^\/analytics/, "analytics"],
  [/^\/projects/, "projects"],
];

export async function middleware(req: NextRequest) {
  const token = req.cookies.get("lastrivon_session")?.value;
  let ok = false;
  let role: string | null = null;
  if (token) {
    try {
      const { payload } = await jwtVerify(token, secret);
      ok = true;
      role = (payload.role as string) ?? null;
    } catch {
      ok = false;
    }
  }
  const { pathname } = req.nextUrl;
  // Public assets required before authentication and the non-sensitive offline fallback.
  if (pathname === "/offline" || pathname === "/sw.js" || pathname === "/manifest.webmanifest") {
    return continueWithSecurityPolicy(req);
  }
  if (pathname === "/" || pathname === "/login") {
    // authenticated users go straight to the dashboard — never back to "/",
    // which would loop forever
    if (ok) return Response.redirect(new URL("/home", req.url));
    return continueWithSecurityPolicy(req);
  }
  if (!ok) {
    return Response.redirect(new URL("/login", req.url));
  }
  // Page-level RBAC: the permission matrix that gates the sidebar and the API
  // must also gate server-rendered list/detail pages — otherwise a restricted
  // role can read data just by typing the URL (prisma RSC reads bypass API gates).
  if (role) {
    const mod = PAGE_MODULES.find(([re]) => re.test(pathname))?.[1];
    if (mod) {
      const access = MODULES[mod]?.[role as keyof (typeof MODULES)[typeof mod]];
      if (!access || access === "none") {
        return Response.redirect(new URL("/home", req.url));
      }
    }
  }
  return continueWithSecurityPolicy(req);
}

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|svg|ico|webp)).*)"],
};
