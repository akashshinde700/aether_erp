import { NextRequest, NextResponse } from "next/server";
import { checkSameOrigin } from "@/lib/api";
import { prisma } from "@/lib/db";
import { isRoleName } from "@/lib/permissions";
import { DEMO_EMAILS, demoLoginEnabled } from "../demo-accounts/route";
import { loginIpLimiter } from "@/lib/rate-limit";
import { clientIpFromHeaders } from "@/lib/client-ip";

/** One-click demo sign-in for training setups. Enabled only when
 *  NEXT_PUBLIC_DEMO_LOGIN=true (plus ALLOW_DEMO_LOGIN=true in production
 *  builds). Creates a normal session for a whitelisted seed account without
 *  the browser ever seeing its password. */
export async function POST(req: NextRequest) {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  if (!demoLoginEnabled()) {
    return NextResponse.json({ error: "Demo login is not enabled on this server" }, { status: 404 });
  }
  // Passwordless sign-in: rate-limit per client IP like /api/auth/login so a
  // training deployment cannot be used to mint unlimited sessions.
  const ip = clientIpFromHeaders(req.headers);
  const ipCheck = loginIpLimiter.check(ip);
  if (!ipCheck.allowed) {
    return NextResponse.json(
      { error: "Too many sign-in attempts. Please wait and try again." },
      { status: 429, headers: { "retry-after": String(ipCheck.retryAfterSec) } },
    );
  }
  if (process.env.NODE_ENV === "production") {
    console.warn("[auth/demo-login] passwordless demo login is enabled in a production build");
  }
  try {
    const raw: unknown = await req.json().catch(() => null);
    const email = typeof (raw as { email?: unknown })?.email === "string"
      ? ((raw as { email: string }).email).trim().toLowerCase()
      : "";
    if (!DEMO_EMAILS.some((d) => d.email === email)) {
      return NextResponse.json({ error: "Unknown demo account" }, { status: 400 });
    }
    const user = await prisma.user.findUnique({
      where: { email },
      // explicit select: never fetch passwordHash for a passwordless demo login
      select: {
        id: true, email: true, name: true, role: true, isActive: true,
        canApproveHsn: true, departmentId: true, partyId: true, sessionVersion: true,
      },
    });
    if (!user || !user.isActive || !isRoleName(user.role)) {
      return NextResponse.json({ error: "Demo account unavailable" }, { status: 401 });
    }
    const { signSession, SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } = await import("@/lib/auth");
    const { isHttpsRequest } = await import("@/lib/http-security");
    const token = await signSession({
      id: user.id, email: user.email, name: user.name, role: user.role,
      canApproveHsn: user.canApproveHsn, departmentId: user.departmentId, partyId: user.partyId,
      sessionVersion: user.sessionVersion,
    });
    await prisma.auditLog.create({
      data: { userEmail: user.email, action: "DEMO_LOGIN", entity: "User", entityId: user.id },
    });
    // A successful sign-in refunds the shared-IP budget, like /api/auth/login.
    loginIpLimiter.refund(ip);
    const res = NextResponse.json({ user: { email: user.email, name: user.name, role: user.role } });
    res.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: isHttpsRequest(req),
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_MAX_AGE_SECONDS,
    });
    return res;
  } catch (err) {
    console.error("[auth/demo-login] unexpected error:", err);
    return NextResponse.json({ error: "Unable to sign in right now" }, { status: 500 });
  }
}
