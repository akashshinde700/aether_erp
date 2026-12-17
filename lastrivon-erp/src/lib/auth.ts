import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import bcrypt from "bcryptjs";

export const SESSION_COOKIE = "lastrivon_session";
const jwtSecret = process.env.JWT_SECRET || (process.env.NODE_ENV === "production" ? "" : "local-only-development-secret-not-for-deployment");
if (!jwtSecret || (process.env.NODE_ENV === "production" && new TextEncoder().encode(jwtSecret).length < 32)) {
  throw new Error("JWT_SECRET must be configured with at least 32 bytes in production.");
}
const secret = new TextEncoder().encode(jwtSecret);

export type RoleName =
  | "ADMIN"
  | "MANAGER"
  | "STAFF"
  | "PROJECT_ENGINEER"
  | "DEPARTMENT_HEAD"
  | "OPERATOR";

export type SessionUser = {
  id: number;
  email: string;
  name: string;
  role: RoleName;
  /** Per-user HSN approval grant — stale in old tokens, so API gates re-read the DB row. */
  canApproveHsn?: boolean;
};

export async function signSession(user: SessionUser): Promise<string> {
  return await new SignJWT({ ...user })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(secret);
}

export async function verifySessionToken(token: string): Promise<SessionUser | null> {
  try {
    const { payload } = await jwtVerify(token, secret);
    return {
      id: Number(payload.id),
      email: String(payload.email),
      name: String(payload.name),
      role: payload.role as SessionUser["role"],
      canApproveHsn: payload.canApproveHsn === true,
    };
  } catch {
    return null;
  }
}

/** Read the session user from the request cookie (server components + route handlers). */
export async function getSessionUser(): Promise<SessionUser | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return verifySessionToken(token);
}

export async function login(email: string, password: string) {
  const { prisma } = await import("./db");
  const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!user || !user.isActive) return null;
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return null;
  return { id: user.id, email: user.email, name: user.name, role: user.role, canApproveHsn: user.canApproveHsn } as SessionUser;
}

/** Helper for route handlers: throws a Response when unauthorised. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) {
    throw new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }
  return user;
}

export function isManager(user: SessionUser) {
  return user.role === "ADMIN" || user.role === "MANAGER";
}

/** HSN approval right: the Admin role always holds it; any other user only
 *  when the admin has granted the access on the Users screen. */
export function isHsnApprover(user: { role: string; canApproveHsn?: boolean | null }) {
  return user.role === "ADMIN" || user.canApproveHsn === true;
}
