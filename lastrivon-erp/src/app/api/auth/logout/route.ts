import { NextRequest, NextResponse } from "next/server";
import { checkSameOrigin } from "@/lib/api";
import { SESSION_COOKIE } from "@/lib/auth";

export async function POST(req: NextRequest) {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  // Use a relative Location (or explicit APP_ORIGIN) so forged Host headers cannot redirect off-site.
  const configuredOrigin = process.env.APP_ORIGIN?.trim();
  const location = configuredOrigin ? new URL("/login", configuredOrigin).toString() : "/login";
  const res = new NextResponse(null, { status: 303, headers: { location } });
  res.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return res;
}
