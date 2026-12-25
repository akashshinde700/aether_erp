import { NextRequest, NextResponse } from "next/server";
import { checkSameOrigin } from "@/lib/api";
import { login, signSession, SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { loginAccountLimiter, loginAttemptKey, loginEmailLimiter, loginIpLimiter } from "@/lib/rate-limit";
import { isHttpsRequest } from "@/lib/http-security";
import { loginSchema } from "@/lib/validation";
import { clientIpFromHeaders } from "@/lib/client-ip";

export async function POST(req: NextRequest) {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  try {
    const ip = clientIpFromHeaders(req.headers);
    const ipCheck = loginIpLimiter.check(ip);
    if (!ipCheck.allowed) {
      return NextResponse.json(
        { error: "Too many sign-in attempts. Please wait and try again." },
        { status: 429, headers: { "retry-after": String(ipCheck.retryAfterSec) } },
      );
    }

    const raw: unknown = await req.json().catch(() => null);
    const parsed = loginSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Valid email and password are required" }, { status: 400 });
    }
    const { email, password } = parsed.data;
    const normalizedEmail = email.toLowerCase();

    const attemptKey = loginAttemptKey(ip, normalizedEmail);
    const emailCheck = loginEmailLimiter.check(attemptKey);
    if (!emailCheck.allowed) {
      return NextResponse.json(
        { error: "Too many sign-in attempts for this account. Please wait and try again." },
        { status: 429, headers: { "retry-after": String(emailCheck.retryAfterSec) } },
      );
    }
    const accountCheck = loginAccountLimiter.check(normalizedEmail);
    if (!accountCheck.allowed) {
      loginEmailLimiter.refund(attemptKey);
      return NextResponse.json(
        { error: "Too many sign-in attempts for this account. Please wait and try again." },
        { status: 429, headers: { "retry-after": String(accountCheck.retryAfterSec) } },
      );
    }

    const user = await login(normalizedEmail, password);
    if (!user) {
      return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
    }

    loginEmailLimiter.reset(attemptKey);
    loginAccountLimiter.reset(normalizedEmail);
    // Only failed attempts count against the IP: a whole factory often shares one NAT address,
    // and 20 successful logins at shift start must not lock everyone else out.
    loginIpLimiter.refund(ip);
    const token = await signSession(user);
    await prisma.auditLog.create({
      data: { userEmail: user.email, action: "LOGIN", entity: "User", entityId: user.id },
    });
    const res = NextResponse.json({ user });
    res.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: isHttpsRequest(req),
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_MAX_AGE_SECONDS,
    });
    return res;
  } catch (err) {
    console.error("[auth/login] unexpected error:", err);
    return NextResponse.json({ error: "Unable to sign in right now" }, { status: 500 });
  }
}
