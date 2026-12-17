import { NextRequest, NextResponse } from "next/server";
import { jwtVerify } from "jose";
import { MODULES } from "@/lib/permissions";

const secret = new TextEncoder().encode(
  process.env.JWT_SECRET || "lastrivon-erp-dev-secret-change-in-production"
);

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
  if (pathname === "/" || pathname === "/login") {
    // authenticated users go straight to the dashboard — never back to "/",
    // which would loop forever
    if (ok) return Response.redirect(new URL("/home", req.url));
    return NextResponse.next();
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
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|svg|ico|webp)).*)"],
};
