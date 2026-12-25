/**
 * Round-3 approval grants ("personas" without new roles).
 *
 * Rules (always read fresh from the database, like the HSN approver gate — never trust the session):
 * - a missing or inactive user holds nothing (fails closed);
 * - ADMIN implicitly holds every grant, uncapped;
 * - MANAGER implicitly holds every grant; APPROVE_PO is capped by Company.poApprovalLimit when set;
 * - STAFF, PROJECT_ENGINEER and DEPARTMENT_HEAD hold a grant only through a UserGrant row; their
 *   APPROVE_PO cap is min(UserGrant.limitAmount, Company.poApprovalLimit), null meaning "no cap";
 * - OPERATOR and VENDOR never hold grants.
 *
 * Route rule for approval endpoints: `{kind:"module", module:<doc module>, action:"read"}` in the ext
 * permission(), then `await assertGrant(user, "APPROVE_X", tx)` inside the handler.
 */
import { prisma, type DbClient } from "./db";
import { HttpError } from "./api";
import { fmtMoney } from "./format";
import { GRANT_LABELS, GRANTABLE_ROLES, IMPLICIT_GRANT_ROLES, type GrantKey } from "./grantsMeta";

// The keys, labels and role lists live in the client-safe ./grantsMeta ("use client" components import
// them from there: this module pulls in the database client). Re-exported so server code has one import.
export { GRANTS, GRANT_LABELS, GRANT_HINTS, GRANTABLE_ROLES, IMPLICIT_GRANT_ROLES, isGrant } from "./grantsMeta";
export type { GrantKey } from "./grantsMeta";

export type GrantCheck =
  | { ok: true; limit: number | null }
  | { ok: false; reason: "NO_USER" | "NO_GRANT" | "OVER_LIMIT"; limit: number | null };

type GrantUser = { id: number };
type GrantOpts = { amount?: number | null };

const EPS = 0.005;

function minCap(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

async function companyPoLimit(db: DbClient): Promise<number | null> {
  const c = await db.company.findFirst({ orderBy: { id: "asc" }, select: { poApprovalLimit: true } });
  if (!c || c.poApprovalLimit === null || c.poApprovalLimit === undefined) return null;
  const n = Number(c.poApprovalLimit);
  return Number.isFinite(n) ? n : null;
}

/**
 * Full grant check with the reason and the effective limit (APPROVE_PO only; null = uncapped).
 * `amount` matters only for APPROVE_PO; omit it to ask "holds the grant at all".
 */
export async function checkGrant(user: GrantUser, grant: GrantKey, db: DbClient = prisma, opts: GrantOpts = {}): Promise<GrantCheck> {
  const id = Number(user?.id);
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, reason: "NO_USER", limit: null };
  const u = await db.user.findUnique({ where: { id }, select: { id: true, role: true, isActive: true } });
  if (!u || !u.isActive) return { ok: false, reason: "NO_USER", limit: null };
  if (u.role === "ADMIN") return { ok: true, limit: null };
  let personal: number | null = null;
  if (u.role === "MANAGER") {
    personal = null;
  } else if ((GRANTABLE_ROLES as readonly string[]).includes(u.role)) {
    const g = await db.userGrant.findUnique({ where: { userId_grant: { userId: u.id, grant } }, select: { limitAmount: true } });
    if (!g) return { ok: false, reason: "NO_GRANT", limit: null };
    personal = g.limitAmount === null ? null : Number(g.limitAmount);
    if (personal !== null && !Number.isFinite(personal)) personal = null;
  } else {
    return { ok: false, reason: "NO_GRANT", limit: null };
  }
  if (grant !== "APPROVE_PO") return { ok: true, limit: null };
  const limit = minCap(personal, await companyPoLimit(db));
  const amount = opts.amount;
  if (amount === undefined || amount === null || limit === null) return { ok: true, limit };
  return Number(amount) <= limit + EPS ? { ok: true, limit } : { ok: false, reason: "OVER_LIMIT", limit };
}

/** DB-fresh: does the user hold `grant` (and, for APPROVE_PO with `amount`, within the limit)? */
export async function hasGrant(user: GrantUser, grant: GrantKey, db: DbClient = prisma, opts: GrantOpts = {}): Promise<boolean> {
  return (await checkGrant(user, grant, db, opts)).ok;
}

/**
 * Throw unless the user holds the grant: 403 "You need the <label> right", or for APPROVE_PO over the
 * limit 403 "₹X exceeds your approval limit ₹Y".
 */
export async function assertGrant(user: GrantUser, grant: GrantKey, db: DbClient = prisma, opts: GrantOpts = {}): Promise<void> {
  const r = await checkGrant(user, grant, db, opts);
  if (r.ok) return;
  if (r.reason === "OVER_LIMIT") {
    throw new HttpError(`${fmtMoney(Number(opts.amount))} exceeds your approval limit ${fmtMoney(r.limit)}`, 403);
  }
  throw new HttpError(`You need the ${GRANT_LABELS[grant]} right`, 403);
}

/**
 * Ids of every active user who holds `grant` (for notifications), ascending. With `amount`, only
 * APPROVE_PO holders whose limit covers it.
 */
export async function grantHolders(grant: GrantKey, db: DbClient = prisma, opts: GrantOpts = {}): Promise<number[]> {
  const [implicit, granted] = await Promise.all([
    db.user.findMany({ where: { isActive: true, role: { in: [...IMPLICIT_GRANT_ROLES] } }, select: { id: true, role: true } }),
    db.userGrant.findMany({
      where: { grant, user: { isActive: true, role: { in: [...GRANTABLE_ROLES] } } },
      select: { userId: true, limitAmount: true },
    }),
  ]);
  const amount = opts.amount;
  const checkLimit = grant === "APPROVE_PO" && amount !== undefined && amount !== null;
  const company = checkLimit ? await companyPoLimit(db) : null;
  const fits = (cap: number | null) => !checkLimit || cap === null || Number(amount) <= cap + EPS;
  const ids = new Set<number>();
  for (const u of implicit) {
    if (u.role === "ADMIN" || fits(company)) ids.add(u.id);
  }
  for (const g of granted) {
    const personal = g.limitAmount === null ? null : Number(g.limitAmount);
    if (fits(minCap(personal !== null && Number.isFinite(personal) ? personal : null, company))) ids.add(g.userId);
  }
  return [...ids].sort((a, b) => a - b);
}
