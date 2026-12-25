/**
 * Round 3 · A1 controlsAdmin: workflow controls (Company flags and values), bank details, approval
 * grants (UserGrant) and the warehouse master (kind, address, GSTIN, in-charge, deactivation).
 *
 * Routes (declared in ext/controls.ts):
 *   GET    /controls                 every signed-in user; the bank account number only for ADMIN
 *   PUT    /controls                 ADMIN: flags, control values and bank fields (never the books lock)
 *   GET    /user-grants              ADMIN, MANAGER: users, grant rows, company PO limit, personas
 *   POST   /user-grants              ADMIN: {userId, grant, limitAmount?} upsert on (userId, grant)
 *   POST   /user-grants/persona      ADMIN: {userId, persona, limitAmount?} upserts the persona's grants
 *   DELETE /user-grants/:id          ADMIN
 *   POST   /warehouses               warehouses write: {code, name, kind?, address?, gstin?, inChargeId?}
 *   PUT    /warehouses/:id           warehouses write: {name, kind, address, gstin, inChargeId, isActive}
 *
 * Every mutation runs in one transaction and is audited with a diffFields() diff or the grant details.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, HttpError, ok } from "@/lib/api";
import { can } from "@/lib/permissions";
import { CONTROL_FLAGS, getControls, type ControlFlag, type Controls } from "@/lib/controls";
import { GRANTS, GRANT_HINTS, GRANT_LABELS, GRANTABLE_ROLES, IMPLICIT_GRANT_ROLES, isGrant, type GrantKey } from "@/lib/grants";
import { KIND_BY_CODE, WAREHOUSE_KIND_LABELS, effectiveKind, isNettable, isWarehouseKind, type WarehouseKindKey } from "@/lib/warehouseKind";
import { diffFields, hasChanges, type FieldDiff } from "@/lib/auditTrail";
import { checkGstin, fieldError } from "@/lib/partyMaster";
import { notifyUsers } from "@/lib/notify";
import { PERSONAS, maskAccountNo, personaOf } from "@/components/controls/meta";
import { r2 } from "./helpers";

/* ───────── input helpers (every validation failure is a 422 with "field: message") ───────── */

function parse422<T>(schema: z.ZodType<T>, input: unknown): T {
  const res = schema.safeParse(input);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(first ? `${where}${first.message}` : "Invalid request", 422);
  }
  return res.data;
}

const blank = (v: unknown) => v === null || (typeof v === "string" && v.trim() === "");

/** true / false (also "true" / "false" from forms); undefined leaves the value untouched. */
const flagField = z
  .union([z.boolean(), z.literal("true"), z.literal("false")], { error: "must be true or false" })
  .optional()
  .transform((v) => (v === undefined ? undefined : v === true || v === "true"));

/** A number in [min, max]; "" / null clears it only when `nullable`. */
function numField(min: number, max: number, message: string, opts: { nullable?: boolean; int?: boolean; exclusiveMin?: boolean } = {}) {
  return z
    .union([z.number(), z.string(), z.null()], { error: message })
    .optional()
    .transform((v) => (v === undefined ? undefined : blank(v) ? null : Number(v)))
    .refine(
      (v) =>
        v === undefined ||
        (v === null
          ? !!opts.nullable
          : Number.isFinite(v) && (opts.exclusiveMin ? v > min : v >= min) && v <= max && (!opts.int || Number.isInteger(v))),
      message,
    );
}

/** Trimmed text; "" / null → null (clears); undefined leaves the value untouched. */
function textField(max: number) {
  return z
    .union([z.string(), z.null()], { error: "must be text" })
    .optional()
    .transform((v) => (v === undefined ? undefined : v === null || v.trim() === "" ? null : v.trim()))
    .refine((v) => v === undefined || v === null || v.length <= max, `must be at most ${max} characters`);
}

/** A record id; "" / null → null (clears). */
const idField = z
  .union([z.number(), z.string(), z.null()], { error: "is not a valid selection" })
  .optional()
  .transform((v) => (v === undefined ? undefined : blank(v) ? null : Number(v)))
  .refine((v) => v === undefined || v === null || (Number.isSafeInteger(v) && v > 0), "is not a valid selection");

function fieldCheck(key: string, label: string, value: string | null | undefined): void {
  if (value === undefined || value === null) return;
  const err = fieldError(key, value);
  if (err) throw new HttpError(`${label}: ${err}`, 422);
}

async function actorId(db: DbClient, user: SessionUser): Promise<number | null> {
  const id = Number(user.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const row = await db.user.findUnique({ where: { id }, select: { id: true } });
  return row ? row.id : null;
}

/* ───────── workflow controls ───────── */

/** Controls as an API response: the full bank account number only for ADMIN. */
export type ControlsView = Controls & { bankAccountNoMasked: string | null };

export async function controlsView(user: { role: string }, db: DbClient = prisma): Promise<ControlsView> {
  const c = await getControls(db);
  return {
    ...c,
    bankAccountNo: user.role === "ADMIN" ? c.bankAccountNo : null,
    bankAccountNoMasked: maskAccountNo(c.bankAccountNo),
  };
}

const flagShape = Object.fromEntries(CONTROL_FLAGS.map((f) => [f, flagField])) as Record<ControlFlag, typeof flagField>;

/**
 * PUT /controls body. Every field is optional (a partial update). Unknown keys (companyId, the
 * books-lock fields, bankAccountNoMasked …) are dropped: the books lock is changed only through
 * /books/lock | reopen | close-fy.
 */
export const controlsUpdateSchema = z.object({
  ...flagShape,
  poApprovalLimit: numField(0, 1e12, "must be ₹0 or more (leave it empty for no company limit)", { nullable: true }),
  matchRateTolerancePct: numField(0, 25, "must be between 0 and 25 (%)"),
  productionTolerancePct: numField(0, 50, "must be between 0 and 50 (%)"),
  overheadPct: numField(0, 500, "must be between 0 and 500 (%)"),
  fyStartMonth: numField(1, 12, "must be a month number from 1 to 12", { int: true }),
  bankName: textField(100),
  bankAccountNo: textField(30),
  bankIfsc: textField(20),
  bankBranch: textField(120),
  upiId: textField(100),
});

/** Company columns PUT /controls may write, in audit-diff order. */
export const CONTROL_EDITABLE_KEYS = [
  ...CONTROL_FLAGS,
  "poApprovalLimit",
  "matchRateTolerancePct",
  "productionTolerancePct",
  "overheadPct",
  "fyStartMonth",
  "bankName",
  "bankAccountNo",
  "bankIfsc",
  "bankBranch",
  "upiId",
] as const;

export async function updateControls(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (user.role !== "ADMIN") throw new HttpError("Only Admin can change the workflow controls", 403);
  const input = parse422(controlsUpdateSchema, body);

  const data: Prisma.CompanyUpdateInput = {};
  for (const f of CONTROL_FLAGS) {
    const v = input[f];
    if (v !== undefined) data[f] = v;
  }
  if (input.poApprovalLimit !== undefined) data.poApprovalLimit = input.poApprovalLimit === null ? null : r2(input.poApprovalLimit);
  for (const key of ["matchRateTolerancePct", "productionTolerancePct", "overheadPct"] as const) {
    const v = input[key];
    if (v === null) throw new HttpError(`${key}: is required`, 422);
    if (v !== undefined) data[key] = r2(v);
  }
  if (input.fyStartMonth === null) throw new HttpError("fyStartMonth: is required", 422);
  if (input.fyStartMonth !== undefined) data.fyStartMonth = input.fyStartMonth;

  if (input.bankName !== undefined) data.bankName = input.bankName;
  if (input.bankBranch !== undefined) data.bankBranch = input.bankBranch;
  if (input.bankAccountNo !== undefined) {
    const acc = input.bankAccountNo === null ? null : input.bankAccountNo.replace(/\s/g, "");
    fieldCheck("bankAccountNo", "bankAccountNo", acc);
    data.bankAccountNo = acc;
  }
  if (input.bankIfsc !== undefined) {
    const ifsc = input.bankIfsc === null ? null : input.bankIfsc.toUpperCase();
    fieldCheck("bankIfsc", "bankIfsc", ifsc);
    data.bankIfsc = ifsc;
  }
  if (input.upiId !== undefined) {
    if (input.upiId !== null && !input.upiId.includes("@")) throw new HttpError("upiId: UPI ID must contain @ (name@bank)", 422);
    fieldCheck("upiId", "upiId", input.upiId);
    data.upiId = input.upiId;
  }

  const changed = await prisma.$transaction(async (tx) => {
    const before = await tx.company.findFirst({ orderBy: { id: "asc" } });
    if (!before) throw new HttpError("Set up the company profile first (Settings → Company)", 409);
    if (!Object.keys(data).length) return [] as string[];
    const after = await tx.company.update({ where: { id: before.id }, data });
    const diff: FieldDiff = diffFields(before, after, CONTROL_EDITABLE_KEYS);
    if (diff.bankAccountNo) {
      diff.bankAccountNo = { from: maskAccountNo(before.bankAccountNo), to: maskAccountNo(after.bankAccountNo) };
    }
    if (hasChanges(diff)) {
      await audit(user.email, "UPDATE_CONTROLS", "Company", before.id, tx, { userId: user.id, details: diff });
    }
    return Object.keys(diff);
  });
  return ok({ ...(await controlsView(user)), changed });
}

/* ───────── approval grants ───────── */

type GrantTarget = { id: number; name: string; email: string; role: string; isActive: boolean };

const ROLE_WORDS: Record<string, string> = {
  ADMIN: "an Admin",
  MANAGER: "a Manager",
  STAFF: "Staff",
  PROJECT_ENGINEER: "a Project Engineer",
  DEPARTMENT_HEAD: "a Department Head",
  OPERATOR: "an Operator",
  VENDOR: "a vendor login",
};

/** The user a grant is for: 404 when missing; 422 when inactive, OPERATOR/VENDOR, or ADMIN/MANAGER (implied by role). */
async function grantTarget(db: DbClient, userId: number): Promise<GrantTarget> {
  const u = await db.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, role: true, isActive: true } });
  if (!u) throw new HttpError("User not found", 404);
  if (!u.isActive) throw new HttpError(`${u.name} is inactive — reactivate the user before granting approval rights`, 422);
  if ((IMPLICIT_GRANT_ROLES as readonly string[]).includes(u.role)) {
    throw new HttpError(`${u.name} is ${ROLE_WORDS[u.role]}: every approval right is implied by role`, 422);
  }
  if (!(GRANTABLE_ROLES as readonly string[]).includes(u.role)) {
    throw new HttpError(`${u.name} is ${ROLE_WORDS[u.role] ?? u.role}: operators and vendor logins cannot hold approval rights`, 422);
  }
  return u;
}

const grantSchema = z.object({
  userId: idField,
  grant: z.string({ error: "pick an approval right" }).refine(isGrant, "is not a known approval right"),
  limitAmount: numField(0, 1e12, "must be more than ₹0 (leave it empty for no personal limit)", { nullable: true, exclusiveMin: true }),
});

const toNumOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/**
 * Create or update one grant row. `limitAmount` (APPROVE_PO only): a number sets the personal cap,
 * null removes it, undefined keeps the cap of an existing row (a new row starts uncapped), so a
 * repeated grant without a limit never silently lifts a cap.
 */
async function upsertGrantTx(
  tx: DbClient,
  target: GrantTarget,
  grant: GrantKey,
  limitAmount: number | null | undefined,
  grantedById: number | null,
  user: SessionUser,
  extraDetails: Record<string, unknown> = {},
) {
  const existing = await tx.userGrant.findUnique({ where: { userId_grant: { userId: target.id, grant } } });
  const requested = grant === "APPROVE_PO" ? limitAmount : null;
  const asLimit = (v: number | null | undefined, keep: number | null) => (v === undefined ? keep : v === null ? null : r2(v));
  if (existing) {
    const prev = toNumOrNull(existing.limitAmount);
    const limit = asLimit(requested, prev);
    if (prev === limit) return { row: existing, created: false, changed: false };
    const row = await tx.userGrant.update({ where: { id: existing.id }, data: { limitAmount: limit, grantedById } });
    await audit(user.email, "UPDATE_GRANT", "UserGrant", row.id, tx, {
      userId: user.id,
      details: { userId: target.id, user: target.email, grant, limitAmount: { from: prev, to: limit }, ...extraDetails },
    });
    return { row, created: false, changed: true };
  }
  const limit = asLimit(requested, null);
  const row = await tx.userGrant.create({ data: { userId: target.id, grant, limitAmount: limit, grantedById } });
  await audit(user.email, "GRANT", "UserGrant", row.id, tx, {
    userId: user.id,
    details: { userId: target.id, user: target.email, grant, limitAmount: limit, ...extraDetails },
  });
  return { row, created: true, changed: true };
}

function grantJson(row: { id: number; userId: number; grant: string; limitAmount: unknown; grantedById: number | null; createdAt: Date }) {
  return { id: row.id, userId: row.userId, grant: row.grant, limitAmount: toNumOrNull(row.limitAmount), grantedById: row.grantedById, createdAt: row.createdAt };
}

/** GET /user-grants: the matrix data for settings/approvers. */
export async function listUserGrants(user: SessionUser, db: DbClient = prisma): Promise<Response> {
  if (user.role !== "ADMIN" && user.role !== "MANAGER") throw new HttpError("Only Admin and Manager users can view approval rights", 403);
  const [users, rows, company] = await Promise.all([
    db.user.findMany({
      where: { role: { not: "VENDOR" } },
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
      select: { id: true, name: true, email: true, role: true, isActive: true },
    }),
    db.userGrant.findMany({ orderBy: [{ userId: "asc" }, { grant: "asc" }], include: { grantedBy: { select: { id: true, name: true } } } }),
    db.company.findFirst({ orderBy: { id: "asc" }, select: { poApprovalLimit: true } }),
  ]);
  return ok({
    companyPoLimit: toNumOrNull(company?.poApprovalLimit ?? null),
    grants: GRANTS.map((g) => ({ key: g, label: GRANT_LABELS[g], hint: GRANT_HINTS[g] })),
    users: users.map((u) => ({
      ...u,
      implicit: (IMPLICIT_GRANT_ROLES as readonly string[]).includes(u.role),
      eligible: u.isActive && (GRANTABLE_ROLES as readonly string[]).includes(u.role),
    })),
    rows: rows.map((r) => ({ ...grantJson(r), grantedByName: r.grantedBy?.name ?? null })),
    personas: PERSONAS,
  });
}

/**
 * POST /user-grants {userId, grant, limitAmount?}: upsert on (userId, grant). For APPROVE_PO a number
 * sets the personal cap, null (or "") removes it, and an omitted limitAmount keeps the current cap.
 */
export async function upsertUserGrant(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (user.role !== "ADMIN") throw new HttpError("Only Admin can grant approval rights", 403);
  const input = parse422(grantSchema, body);
  if (!input.userId) throw new HttpError("userId: select a user", 422);
  const grant = input.grant as GrantKey;
  const limitAmount = input.limitAmount;
  if (limitAmount !== undefined && limitAmount !== null && grant !== "APPROVE_PO") {
    throw new HttpError(`limitAmount: a limit applies only to the ${GRANT_LABELS.APPROVE_PO} right`, 422);
  }
  const result = await prisma.$transaction(async (tx) => {
    const target = await grantTarget(tx, input.userId as number);
    const r = await upsertGrantTx(tx, target, grant, limitAmount, await actorId(tx, user), user);
    return { ...r, target };
  });
  if (result.created) {
    const cap = toNumOrNull(result.row.limitAmount);
    await notifyUsers([result.target.id], {
      type: "INFO",
      title: `You now hold the ${GRANT_LABELS[grant]} right`,
      body: `${user.name} granted it: ${GRANT_HINTS[grant]}${grant === "APPROVE_PO" && cap !== null ? ` (limit ₹${cap.toLocaleString("en-IN")})` : ""}.`,
      link: "/approvals",
    });
  }
  return ok({ ...grantJson(result.row), created: result.created });
}

const personaSchema = z.object({
  userId: idField,
  persona: z.string({ error: "pick a persona" }),
  limitAmount: numField(0, 1e12, "must be more than ₹0 (leave it empty for no personal limit)", { nullable: true, exclusiveMin: true }),
});

/**
 * POST /user-grants/persona {userId, persona, limitAmount?}: adds every grant of the persona (keeps
 * other grants). PO cap of a persona with APPROVE_PO: limitAmount when given, null (or "") for no
 * personal cap, omitted for the persona default (₹5,00,000 for the Purchase Manager).
 */
export async function applyPersona(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (user.role !== "ADMIN") throw new HttpError("Only Admin can apply approval personas", 403);
  const input = parse422(personaSchema, body);
  if (!input.userId) throw new HttpError("userId: select a user", 422);
  const persona = personaOf(input.persona);
  if (!persona) throw new HttpError("persona: is not a known persona", 422);
  if (!persona.grants.length) {
    throw new HttpError(`${persona.label} is the Manager role, not a set of approval rights — change the user's role on the Users page`, 422);
  }
  if (input.limitAmount !== undefined && input.limitAmount !== null && !persona.grants.includes("APPROVE_PO")) {
    throw new HttpError(`limitAmount: ${persona.label} has no ${GRANT_LABELS.APPROVE_PO} right, so a limit does not apply`, 422);
  }
  const wanted = input.limitAmount === undefined ? (persona.poLimit ?? null) : input.limitAmount;
  const limit = persona.grants.includes("APPROVE_PO") && wanted !== null ? r2(wanted) : null;
  const result = await prisma.$transaction(async (tx) => {
    const target = await grantTarget(tx, input.userId as number);
    const by = await actorId(tx, user);
    const applied: { grant: GrantKey; created: boolean }[] = [];
    for (const g of persona.grants) {
      const r = await upsertGrantTx(tx, target, g, g === "APPROVE_PO" ? limit : null, by, user, { persona: persona.key });
      applied.push({ grant: g, created: r.created });
    }
    await audit(user.email, "APPLY_PERSONA", "User", target.id, tx, {
      userId: user.id,
      details: { persona: persona.key, grants: persona.grants, limitAmount: limit, user: target.email },
    });
    return { target, applied };
  });
  const added = result.applied.filter((a) => a.created).map((a) => a.grant);
  if (added.length) {
    await notifyUsers([result.target.id], {
      type: "INFO",
      title: `You were set up as ${persona.label}`,
      body: `${user.name} granted: ${added.map((g) => GRANT_LABELS[g]).join(", ")}.`,
      link: "/approvals",
    });
  }
  const warning = result.target.role !== persona.role
    ? `${persona.label} is meant for ${ROLE_WORDS[persona.role]} user; ${result.target.name} is ${ROLE_WORDS[result.target.role] ?? result.target.role}, so some screens of the persona may stay hidden.`
    : null;
  return ok({ userId: result.target.id, persona: persona.key, applied: result.applied, limitAmount: limit, warning });
}

/** DELETE /user-grants/:id */
export async function deleteUserGrant(id: number, user: SessionUser): Promise<Response> {
  if (user.role !== "ADMIN") throw new HttpError("Only Admin can revoke approval rights", 403);
  const removed = await prisma.$transaction(async (tx) => {
    const row = await tx.userGrant.findUnique({ where: { id }, include: { user: { select: { id: true, email: true, name: true } } } });
    if (!row) throw new HttpError("Approval right not found", 404);
    const res = await tx.userGrant.deleteMany({ where: { id } });
    if (res.count !== 1) throw new HttpError("Approval right was already revoked", 409);
    await audit(user.email, "REVOKE_GRANT", "UserGrant", id, tx, {
      userId: user.id,
      details: { userId: row.userId, user: row.user.email, grant: row.grant, limitAmount: toNumOrNull(row.limitAmount) },
    });
    return row;
  });
  await notifyUsers([removed.userId], {
    type: "INFO",
    title: `Your ${GRANT_LABELS[removed.grant as GrantKey] ?? removed.grant} right was removed`,
    body: `${user.name} revoked it.`,
    link: null,
  });
  return ok({ id, revoked: true });
}

/* ───────── warehouse master ───────── */

/** Warehouses the app posts to by code (helpers.requireWarehouse / dispatch / production defaults). */
export const SYSTEM_WAREHOUSE_CODES = ["WH-MAIN", "WH-RM", "WH-FG", "WH-BAY"] as const;

const isSystemCode = (code: string) => (SYSTEM_WAREHOUSE_CODES as readonly string[]).includes(code.trim().toUpperCase());
/** System stores that hold available stock (WH-BAY is the shop floor and stays WIP instead). */
const isNettableSystemCode = (code: string) => isSystemCode(code) && code.trim().toUpperCase() !== "WH-BAY";

export const WAREHOUSE_CODE_REGEX = /^[A-Z0-9][A-Z0-9._/-]{1,23}$/;

const warehouseSchema = z.object({
  code: textField(24),
  name: textField(100),
  kind: z
    .union([z.string(), z.null()], { error: "is not a warehouse kind" })
    .optional()
    .refine((v) => v === undefined || (v !== null && isWarehouseKind(v)), "is not a warehouse kind"),
  address: textField(300),
  gstin: textField(15),
  inChargeId: idField,
  isActive: flagField,
});

/** What still references a warehouse (deactivation guard; also shown on the warehouse page). */
export type WarehouseUsage = {
  /** Items with a non-zero balance in the warehouse. */
  stockItems: number;
  /** Net quantity on hand over every item (mixed units: indicative only). */
  stockQty: number;
  openStockEntries: number;
  draftTransfers: number;
  pendingGrnLines: number;
  draftDispatches: number;
  draftDeliveryChallans: number;
  activeReservations: number;
  /** PLANNED / IN_PROGRESS batches finishing into the warehouse or drawing material from it. */
  openProductionBatches: number;
  /** Sales / purchase returns still to be processed (DRAFT or APPROVED) with a line on the warehouse. */
  openReturns: number;
};

const QTY_EPS = 0.0005;
const OPEN_RETURN = { in: ["DRAFT", "APPROVED"] as ("DRAFT" | "APPROVED")[] };

export async function warehouseUsage(warehouseId: number, db: DbClient = prisma): Promise<WarehouseUsage> {
  const [
    balances, openStockEntries, draftTransfers, pendingGrnLines, draftDispatches, draftDeliveryChallans, activeReservations,
    openProductionBatches, openSalesReturns, openPurchaseReturns,
  ] =
    await Promise.all([
      db.stockLedger.groupBy({ by: ["itemId"], where: { warehouseId }, _sum: { qtyIn: true, qtyOut: true } }),
      db.stockEntry.count({ where: { warehouseId, status: { in: ["DRAFT", "PENDING_APPROVAL"] } } }),
      db.stockTransfer.count({ where: { status: "DRAFT", OR: [{ fromWarehouseId: warehouseId }, { toWarehouseId: warehouseId }] } }),
      db.grnLine.count({ where: { warehouseId, grn: { status: "PENDING" } } }),
      db.dispatchChallan.count({ where: { status: "DRAFT", OR: [{ warehouseId }, { lines: { some: { warehouseId } } }] } }),
      db.deliveryChallan.count({ where: { warehouseId, status: "DRAFT" } }),
      db.stockReservation.count({ where: { warehouseId, status: "ACTIVE" } }),
      db.productionBatch.count({
        where: { status: { in: ["PLANNED", "IN_PROGRESS"] }, OR: [{ finishedWarehouseId: warehouseId }, { materials: { some: { warehouseId } } }] },
      }),
      db.salesReturn.count({ where: { status: OPEN_RETURN, lines: { some: { warehouseId } } } }),
      db.purchaseReturn.count({ where: { status: OPEN_RETURN, lines: { some: { warehouseId } } } }),
    ]);
  let stockItems = 0;
  let stockQty = 0;
  for (const b of balances) {
    const net = Number(b._sum.qtyIn ?? 0) - Number(b._sum.qtyOut ?? 0);
    if (Math.abs(net) > QTY_EPS) {
      stockItems += 1;
      stockQty += net;
    }
  }
  return {
    stockItems,
    stockQty: Math.round(stockQty * 1000) / 1000,
    openStockEntries,
    draftTransfers,
    pendingGrnLines,
    draftDispatches,
    draftDeliveryChallans,
    activeReservations,
    openProductionBatches,
    openReturns: openSalesReturns + openPurchaseReturns,
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Human-readable reasons a warehouse cannot be deactivated; [] when it can. */
export function usageBlockers(u: WarehouseUsage): string[] {
  const out: string[] = [];
  if (u.stockItems) out.push(`stock of ${plural(u.stockItems, "item")} on hand (transfer or adjust it to zero first)`);
  if (u.openStockEntries) out.push(`${plural(u.openStockEntries, "draft or pending stock entry", "draft or pending stock entries")}`);
  if (u.draftTransfers) out.push(`${plural(u.draftTransfers, "draft stock transfer")}`);
  if (u.pendingGrnLines) out.push(`${plural(u.pendingGrnLines, "line")} on pending GRNs`);
  if (u.draftDispatches) out.push(`${plural(u.draftDispatches, "draft dispatch challan")}`);
  if (u.draftDeliveryChallans) out.push(`${plural(u.draftDeliveryChallans, "draft delivery challan")}`);
  if (u.activeReservations) out.push(`${plural(u.activeReservations, "active stock reservation")}`);
  if (u.openProductionBatches) out.push(`${plural(u.openProductionBatches, "open production batch", "open production batches")} finishing into it or drawing material from it`);
  if (u.openReturns) out.push(`${plural(u.openReturns, "sales / purchase return")} not processed yet`);
  return out;
}

async function assertInCharge(db: DbClient, id: number | null | undefined): Promise<void> {
  if (!id) return;
  const u = await db.user.findFirst({ where: { id, isActive: true, role: { not: "VENDOR" } }, select: { id: true } });
  if (!u) throw new HttpError("inChargeId: the in-charge must be an active internal user", 422);
}

function checkWarehouseGstin(gstin: string | null | undefined): string | null | undefined {
  if (gstin === undefined || gstin === null) return gstin;
  const up = gstin.toUpperCase();
  const r = checkGstin(up, true);
  if (!r.ok) throw new HttpError(`gstin: ${r.error}`, 422);
  return up;
}

/** Kind rules shared by create and update. `requested` is the kind in the body (undefined = unchanged). */
function assertKindRules(code: string, requested: string | undefined, next: WarehouseKindKey): void {
  const c = code.trim().toUpperCase();
  if (c === "WH-BAY" && requested !== undefined && requested !== "WIP") {
    throw new HttpError("kind: WH-BAY is the shop floor and must stay Shop floor (WIP)", 422);
  }
  // effectiveKind() reads a STORE kind as "use the code's kind", so General store on a well-known code
  // (WH-RM, WH-FG, WH-DISP, WH-QC, WH-REJ) would be saved but never take effect.
  const byCode = KIND_BY_CODE[c];
  if (requested === "STORE" && byCode && byCode !== "STORE") {
    throw new HttpError(`kind: ${c} is always treated as ${WAREHOUSE_KIND_LABELS[byCode]} by its code — keep that kind or pick another specific kind`, 422);
  }
  if (isNettableSystemCode(c) && !isNettable(next)) {
    throw new HttpError(`kind: ${c} is a system store the app posts available stock to — it cannot become ${WAREHOUSE_KIND_LABELS[next]}`, 422);
  }
}

const QC_STORE_KINDS: readonly WarehouseKindKey[] = ["QC_HOLD", "REJECTED"];

/**
 * Under the quality gate (Company.enforceQcGate) the last active QC hold / rejection store must stay
 * active and keep its kind: QC-held and rejected stock is posted there. Returns the reason the
 * warehouse cannot leave its kind / be deactivated, or null.
 */
export async function qcStoreBlocker(w: { id: number; code: string; kind: string; isActive: boolean }, db: DbClient = prisma): Promise<string | null> {
  const kind = effectiveKind(w);
  if (!w.isActive || !QC_STORE_KINDS.includes(kind)) return null;
  if (!(await getControls(db)).enforceQcGate) return null;
  const others = await db.warehouse.findMany({ where: { isActive: true, id: { not: w.id } }, select: { code: true, kind: true } });
  if (others.some((o) => effectiveKind(o) === kind)) return null;
  const label = WAREHOUSE_KIND_LABELS[kind];
  return `${w.code} is the only active ${label} store and the quality gate is on — set another active warehouse's kind to ${label} first (or turn the quality gate off in Workflow controls)`;
}

/** POST /warehouses */
export async function createWarehouse(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "warehouses", "write")) throw new HttpError("Your role cannot create warehouses", 403);
  const input = parse422(warehouseSchema, body);
  if (!input.name) throw new HttpError("name: Warehouse name is required", 422);
  const code = (input.code ?? `WH-${Date.now().toString().slice(-5)}`).toUpperCase();
  if (!WAREHOUSE_CODE_REGEX.test(code)) {
    throw new HttpError("code: use 2-24 letters, digits, '-', '_', '.' or '/', starting with a letter or digit (e.g. WH-QC)", 422);
  }
  const kind = (input.kind ?? KIND_BY_CODE[code] ?? "STORE") as WarehouseKindKey;
  assertKindRules(code, input.kind ?? undefined, effectiveKind({ code, kind }));
  const gstin = checkWarehouseGstin(input.gstin);
  const row = await prisma.$transaction(async (tx) => {
    // Codes are compared case-insensitively: legacy rows (round-1 create) may hold lower-case codes.
    const clash = (await tx.warehouse.findMany({ select: { code: true } })).find((w) => w.code.trim().toUpperCase() === code);
    if (clash) throw new HttpError(`Warehouse code ${clash.code} already exists`, 409);
    await assertInCharge(tx, input.inChargeId);
    const created = await tx.warehouse.create({
      data: {
        code,
        name: input.name as string,
        kind,
        address: input.address ?? null,
        gstin: gstin ?? null,
        inChargeId: input.inChargeId ?? null,
        isActive: input.isActive ?? true,
      },
    });
    await audit(user.email, "CREATE", "Warehouse", created.id, tx, {
      userId: user.id,
      details: { code, name: created.name, kind, address: created.address, gstin: created.gstin, inChargeId: created.inChargeId },
    });
    return created;
  }).catch((e: unknown) => {
    // A concurrent create of the same code loses on the unique index.
    if ((e as { code?: unknown })?.code === "P2002") throw new HttpError(`Warehouse code ${code} already exists`, 409);
    throw e;
  });
  return ok({ id: row.id, code: row.code });
}

const WAREHOUSE_DIFF_KEYS = ["name", "kind", "address", "gstin", "inChargeId", "isActive"] as const;

/** PUT /warehouses/:id {name, kind, address, gstin, inChargeId, isActive} */
export async function updateWarehouse(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "warehouses", "write")) throw new HttpError("Your role cannot edit warehouses", 403);
  const input = parse422(warehouseSchema, body);
  const gstin = checkWarehouseGstin(input.gstin);

  const result = await prisma.$transaction(async (tx) => {
    const before = await tx.warehouse.findUnique({ where: { id } });
    if (!before) throw new HttpError("Warehouse not found", 404);
    if (input.code !== undefined && (input.code ?? "").toUpperCase() !== before.code.toUpperCase()) {
      throw new HttpError("code: the warehouse code cannot be changed (documents refer to it)", 422);
    }
    const data: Prisma.WarehouseUncheckedUpdateInput = {};
    if (input.name !== undefined) {
      if (input.name === null) throw new HttpError("name: Warehouse name is required", 422);
      data.name = input.name;
    }
    const requestedKind = (input.kind ?? undefined) as WarehouseKindKey | undefined;
    if (requestedKind !== undefined) data.kind = requestedKind;
    if (input.address !== undefined) data.address = input.address;
    if (gstin !== undefined) data.gstin = gstin;
    if (input.inChargeId !== undefined) {
      // Only a new in-charge is validated: an edit that keeps a since-deactivated in-charge still saves.
      if (input.inChargeId !== before.inChargeId) await assertInCharge(tx, input.inChargeId);
      data.inChargeId = input.inChargeId;
    }
    if (input.isActive !== undefined) data.isActive = input.isActive;

    const prevKind = effectiveKind(before);
    const nextKind = effectiveKind({ code: before.code, kind: requestedKind ?? before.kind });
    assertKindRules(before.code, requestedKind, nextKind);

    const deactivating = before.isActive && data.isActive === false;
    const flipsNettable = isNettable(prevKind) !== isNettable(nextKind);
    if (deactivating || flipsNettable) {
      if (deactivating && isSystemCode(before.code)) {
        throw new HttpError(`${before.code} is a system warehouse the app posts to — it cannot be deactivated`, 409);
      }
      const usage = await warehouseUsage(id, tx);
      if (deactivating) {
        const blockers = usageBlockers(usage);
        if (blockers.length) throw new HttpError(`${before.code} cannot be deactivated: ${blockers.join("; ")}`, 409);
      }
      if (flipsNettable && usage.stockItems) {
        throw new HttpError(
          `${before.code} holds stock of ${plural(usage.stockItems, "item")} — move it out before changing the kind from ${WAREHOUSE_KIND_LABELS[prevKind]} to ${WAREHOUSE_KIND_LABELS[nextKind]} (available stock would change)`,
          409,
        );
      }
    }
    if (deactivating || nextKind !== prevKind) {
      const qcBlock = await qcStoreBlocker(before, tx);
      if (qcBlock) throw new HttpError(qcBlock, 409);
    }

    if (!Object.keys(data).length) return { row: before, changed: [] as string[] };
    const after = await tx.warehouse.update({ where: { id }, data });
    const diff = diffFields(before, after, WAREHOUSE_DIFF_KEYS);
    if (hasChanges(diff)) {
      const action = diff.isActive ? (after.isActive ? "REACTIVATE" : "DEACTIVATE") : "UPDATE";
      await audit(user.email, action, "Warehouse", id, tx, { userId: user.id, details: diff });
    }
    return { row: after, changed: Object.keys(diff) };
  });
  return ok({ id: result.row.id, code: result.row.code, kind: result.row.kind, isActive: result.row.isActive, changed: result.changed });
}
