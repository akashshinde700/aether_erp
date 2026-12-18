import type { NextRequest } from "next/server";
import { checkSameOrigin } from "@/lib/api";
import { SESSION_COOKIE } from "@/lib/auth";
import { isHttpsRequest, sameSiteRedirect } from "@/lib/http-security";

export async function POST(req: NextRequest) {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  // Relative Location (or explicit APP_ORIGIN) so forged Host headers cannot redirect off-site.
  const res = sameSiteRedirect("/login", 303);
  res.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure: isHttpsRequest(req),
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return res;
}
