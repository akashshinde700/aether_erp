import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import bcrypt from "bcryptjs";
import { isRoleName, type RoleName } from "./permissions";

export type { RoleName } from "./permissions";

export const SESSION_COOKIE = "lastrivon_session";
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

const jwtSecret =
  process.env.JWT_SECRET ||
  (process.env.NODE_ENV === "production" ? "" : "local-only-development-secret-not-for-deployment");

if (!jwtSecret || (process.env.NODE_ENV === "production" && new TextEncoder().encode(jwtSecret).length < 32)) {
  throw new Error("JWT_SECRET must be configured with at least 32 bytes in production.");
}
const secret = new TextEncoder().encode(jwtSecret);

export type SessionUser = {
  id: number;
  email: string;
  name: string;
  role: RoleName;
  /** Per-user HSN approval grant — always re-read from DB by getFreshSessionUser/requireUser. */
  canApproveHsn?: boolean;
  departmentId?: number | null;
  /** Supplier portal scope. Always refreshed from User.partyId on authenticated requests. */
  partyId?: number | null;
  /** User.sessionVersion at sign-in; a mismatch with the DB revokes the session. */
  sessionVersion?: number;
};

/** Tokens issued before session versioning carry no claim and are treated as version 0. */
function tokenSessionVersion(raw: unknown): number {
  const value = Number(raw ?? 0);
  return Number.isSafeInteger(value) && value >= 0 ? value : -1;
}

export async function signSession(user: SessionUser): Promise<string> {
  return await new SignJWT({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    canApproveHsn: user.canApproveHsn === true,
    partyId: user.partyId ?? null,
    sv: user.sessionVersion ?? 0,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_MAX_AGE_SECONDS}s`)
    .sign(secret);
}

export async function verifySessionToken(token: string): Promise<SessionUser | null> {
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    const id = Number(payload.id);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (!isRoleName(payload.role)) return null;
    if (typeof payload.email !== "string" || typeof payload.name !== "string") return null;
    return {
      id,
      email: payload.email,
      name: payload.name,
      role: payload.role,
      canApproveHsn: payload.canApproveHsn === true,
      partyId: Number.isSafeInteger(Number(payload.partyId)) && Number(payload.partyId) > 0 ? Number(payload.partyId) : null,
      sessionVersion: tokenSessionVersion(payload.sv),
    };
  } catch {
    return null;
  }
}

/**
 * Read the signed session cookie (stateless check).
 * Prefer `getFreshSessionUser()` in server components and API routes so
 * deactivated accounts and role changes take effect immediately.
 */
export async function getSessionUser(): Promise<SessionUser | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return verifySessionToken(token);
}

/**
 * Read the session cookie and validate the user is still active in SQLite,
 * returning the live role, HSN grant, and department.
 */
export async function getFreshSessionUser(): Promise<SessionUser | null> {
  const tokenUser = await getSessionUser();
  if (!tokenUser) return null;
  return resolveFreshSessionUser(tokenUser);
}

/**
 * Re-validate a verified token's user against SQLite: active account, live
 * role/grants/department/party, and a matching session version.
 */
export async function resolveFreshSessionUser(tokenUser: SessionUser): Promise<SessionUser | null> {
  const { prisma } = await import("./db");
  const row = await prisma.user.findUnique({
    where: { id: tokenUser.id },
    select: {
      id: true, email: true, name: true, role: true, isActive: true, canApproveHsn: true, departmentId: true, partyId: true,
      sessionVersion: true,
    },
  });
  if (!row || !row.isActive || !isRoleName(row.role)) return null;
  // Password change/reset and deactivation bump the version, revoking older sessions.
  if ((tokenUser.sessionVersion ?? 0) !== row.sessionVersion) return null;
  if (row.role === "VENDOR") {
    if (!row.partyId) return null;
    const party = await prisma.party.findUnique({ where: { id: row.partyId }, select: { type: true, isActive: true } });
    if (!party?.isActive || party.type === "CUSTOMER") return null;
  }
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    canApproveHsn: row.canApproveHsn,
    departmentId: row.departmentId,
    partyId: row.partyId,
    sessionVersion: row.sessionVersion,
  };
}

/**
 * Valid bcrypt hash of a random throwaway secret. Compared against when the
 * account is missing/inactive so a failed login costs the same time either way
 * (no account-enumeration timing oracle).
 */
const DUMMY_PASSWORD_HASH = "$2b$10$KgkGdQaJxmWmZwTquE8w8OWBNZ1Lh.twA6iJ5ipGCxQgcGs4T2Aue";

export async function login(email: string, password: string): Promise<SessionUser | null> {
  const { prisma } = await import("./db");
  const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!user || !user.isActive || !isRoleName(user.role)) {
    await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
    return null;
  }
  // Verify the password before any further account-state lookups so every
  // rejected attempt pays the same bcrypt cost.
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return null;
  if (user.role === "VENDOR") {
    if (!user.partyId) return null;
    const party = await prisma.party.findUnique({ where: { id: user.partyId }, select: { type: true, isActive: true } });
    if (!party?.isActive || party.type === "CUSTOMER") return null;
  }
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    canApproveHsn: user.canApproveHsn,
    departmentId: user.departmentId,
    partyId: user.partyId,
    sessionVersion: user.sessionVersion,
  };
}

/** Helper for route handlers: throws a 401 Response when unauthenticated or deactivated. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getFreshSessionUser();
  if (!user) {
    throw new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }
  return user;
}

export function isAdmin(user: { role: string }): boolean {
  return user.role === "ADMIN";
}

export function isManager(user: { role: string }): boolean {
  return user.role === "ADMIN" || user.role === "MANAGER";
}

/**
 * HSN approval right: requires an active account (when provided) and either
 * the ADMIN role or an explicit `canApproveHsn` grant.
 */
export function isHsnApprover(user: { role: string; canApproveHsn?: boolean | null; isActive?: boolean | null }): boolean {
  if (user.isActive === false) return false;
  return user.role === "ADMIN" || user.canApproveHsn === true;
}

/**
 * Build a safe relative-path redirect without trusting forwarded Host headers
 * on `request.url`. Honors `APP_ORIGIN` when explicitly configured.
 */
export function relativeRedirect(pathname: string, status: 302 | 303 | 307 = 307): Response {
  const safePath = pathname.startsWith("/") && !pathname.startsWith("//") ? pathname : "/login";
  const configuredOrigin = process.env.APP_ORIGIN?.trim();
  const location = configuredOrigin ? new URL(safePath, configuredOrigin).toString() : safePath;
  return new Response(null, { status, headers: { location } });
}
