import { NextRequest, NextResponse } from "next/server";
import { login, signSession, SESSION_COOKIE } from "@/lib/auth";
import { prisma } from "@/lib/db";

export async function POST(req: NextRequest) {
  try {
    const { email, password } = await req.json();
    if (!email || !password) {
      return NextResponse.json({ error: "Email and password are required" }, { status: 400 });
    }
    const user = await login(email, password);
    if (!user) {
      return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
    }
    const token = await signSession(user);
    await prisma.auditLog.create({
      data: { userEmail: user.email, action: "LOGIN", entity: "User", entityId: user.id },
    });
    const res = NextResponse.json({ user });
    res.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    });
    return res;
  } catch {
    // Keep internal database/runtime errors out of the unauthenticated response.
    return NextResponse.json({ error: "Unable to sign in right now" }, { status: 500 });
  }
}
