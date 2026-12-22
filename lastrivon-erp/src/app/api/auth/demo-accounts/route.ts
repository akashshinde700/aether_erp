import { NextRequest, NextResponse } from "next/server";
import { checkSameOrigin } from "@/lib/api";
import { prisma } from "@/lib/db";
import { isRoleName } from "@/lib/permissions";
import { demoAccountsIpLimiter } from "@/lib/rate-limit";
import { clientIpFromHeaders } from "@/lib/client-ip";

/** Emails seeded by `npm run db:seed` (prisma/seed.ts). Passwords are never
 *  exposed here — the one-click demo sign-in goes through /api/auth/demo-login,
 *  which creates the session server-side. */
export const DEMO_EMAILS: { email: string; role: string }[] = [
  { email: "admin@shreeforge.example.com", role: "Admin" },
  { email: "manager@shreeforge.example.com", role: "Manager" },
  { email: "staff@shreeforge.example.com", role: "Staff" },
  { email: "pe.rahul@shreeforge.example.com", role: "Project Engineer" },
  { email: "dh.suresh@shreeforge.example.com", role: "Department Head" },
  { email: "op.ganesh@shreeforge.example.com", role: "Operator" },
  { email: "vendor.s0001@shreeforge.example.com", role: "Vendor" },
];

export function demoLoginEnabled(): boolean {
  if (process.env.NEXT_PUBLIC_DEMO_LOGIN !== "true") return false;
  // In a production build, require a second explicit opt-in so a stray env var
  // can never open passwordless logins on a real deployment.
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_DEMO_LOGIN !== "true") return false;
  return true;
}

export async function GET(req: NextRequest) {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  if (!demoLoginEnabled()) {
    return NextResponse.json({ error: "Demo login is not enabled on this server" }, { status: 404 });
  }
  const ip = clientIpFromHeaders(req.headers);
  const ipCheck = demoAccountsIpLimiter.check(ip);
  if (!ipCheck.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please wait and try again." },
      { status: 429, headers: { "retry-after": String(ipCheck.retryAfterSec) } },
    );
  }
  const users = await prisma.user.findMany({
    where: { email: { in: DEMO_EMAILS.map((d) => d.email) }, isActive: true },
    select: { email: true, name: true, role: true },
  });
  const byEmail = new Map(users.map((u) => [u.email, u]));
  const accounts = DEMO_EMAILS
    .filter((d) => byEmail.has(d.email) && isRoleName(byEmail.get(d.email)!.role))
    .map((d) => {
      const u = byEmail.get(d.email)!;
      return { email: u.email, name: u.name, role: d.role };
    });
  return NextResponse.json({ accounts });
}
