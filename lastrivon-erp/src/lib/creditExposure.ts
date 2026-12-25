/**
 * Round 3 · B5 salesGates: customer credit exposure and the credit-limit gate.
 *
 * Exposure of a customer = max(0, the ledger receivable from computePartyBalances) + the open value of
 * the customer's CONFIRMED / PROCESSING / DISPATCHED sales orders (order total − the value of its
 * posted invoices, never below 0 per order). Posted invoices are already in the receivable, so an
 * order counts only for what is still to be billed; DRAFT invoices do not reduce it yet.
 *
 * The gate (always on, no Company flag): when a sales order is confirmed (DRAFT → CONFIRMED) or a
 * quotation is converted into one, exposure + the order total must stay within Party.creditLimit.
 * A creditLimit of null or 0 means unlimited (no queries at all). Above the limit the action is
 * refused with 409 `{ code: "CREDIT_LIMIT", … }` unless the caller gives a creditOverrideReason and
 * holds the CREDIT_OVERRIDE grant (DB-fresh; ADMIN / MANAGER implicitly); the override is stored on
 * the sales order (creditOverrideReason / ById / At) and audited by the caller.
 */
import type { SalesOrderStatus } from "@prisma/client";
import { prisma, type DbClient } from "./db";
import { HttpError } from "./api";
import { fmtMoney } from "./format";
import { POSTED_INVOICE_STATUSES } from "./invoice";
import { computePartyBalances } from "./partyLedger";
import { checkGrant } from "./grants";

/** Sales-order statuses whose un-invoiced value counts towards the exposure. */
export const CREDIT_OPEN_SO_STATUSES: readonly SalesOrderStatus[] = ["CONFIRMED", "PROCESSING", "DISPATCHED"];

/** Shortest override reason accepted (characters, trimmed). */
export const CREDIT_OVERRIDE_MIN_REASON = 3;

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const EPS = 0.005;

export type OpenOrderExposure = { id: number; number: string; status: SalesOrderStatus; total: number; invoiced: number; open: number };

export type CreditExposureBreakdown = {
  partyId: number;
  /** Ledger receivable (computePartyBalances), floored at 0: an advance never adds headroom. */
  receivable: number;
  /** Σ open (un-invoiced) value of the open sales orders. */
  openOrderValue: number;
  /** receivable + openOrderValue. */
  exposure: number;
  openOrders: OpenOrderExposure[];
};

type ExposureOpts = { excludeSoId?: number | null; asOf?: Date };

/** Exposure with its parts (see the module comment). An unknown party has no exposure. */
export async function creditExposureBreakdown(
  partyId: number,
  db: DbClient = prisma,
  opts: ExposureOpts = {},
): Promise<CreditExposureBreakdown> {
  const party = await db.party.findUnique({
    where: { id: partyId },
    select: { id: true, type: true, openingBalance: true, openingBalanceType: true },
  });
  if (!party) return { partyId, receivable: 0, openOrderValue: 0, exposure: 0, openOrders: [] };
  const balances = await computePartyBalances(db, [party], opts.asOf ?? new Date());
  const receivable = r2(Math.max(0, balances.get(partyId)?.receivable ?? 0));
  const excludeSoId = opts.excludeSoId ?? null;
  const orders = await db.salesOrder.findMany({
    where: {
      partyId,
      status: { in: [...CREDIT_OPEN_SO_STATUSES] },
      ...(excludeSoId ? { id: { not: excludeSoId } } : {}),
    },
    orderBy: { id: "asc" },
    select: {
      id: true,
      number: true,
      status: true,
      total: true,
      invoices: { where: { status: { in: POSTED_INVOICE_STATUSES } }, select: { total: true } },
    },
  });
  const openOrders: OpenOrderExposure[] = [];
  for (const o of orders) {
    const total = r2(Number(o.total));
    const invoiced = r2(o.invoices.reduce((s, i) => s + Number(i.total), 0));
    const open = r2(Math.max(0, total - invoiced));
    if (open > 0) openOrders.push({ id: o.id, number: o.number, status: o.status, total, invoiced, open });
  }
  const openOrderValue = r2(openOrders.reduce((s, o) => s + o.open, 0));
  return { partyId, receivable, openOrderValue, exposure: r2(receivable + openOrderValue), openOrders };
}

/**
 * The plan's contract: max(0, receivable) + the confirmed-but-uninvoiced value of the party's open
 * sales orders, leaving out `excludeSoId` (the order being checked).
 */
export async function creditExposure(partyId: number, db: DbClient = prisma, opts: ExposureOpts = {}): Promise<number> {
  return (await creditExposureBreakdown(partyId, db, opts)).exposure;
}

export type CreditCheck = {
  partyId: number;
  partyName: string;
  /** Party.creditLimit, or null when unlimited (null or 0). */
  limit: number | null;
  unlimited: boolean;
  receivable: number;
  openOrderValue: number;
  exposure: number;
  orderTotal: number;
  /** exposure + orderTotal. */
  projected: number;
  /** limit − exposure (may be negative); null when unlimited. */
  available: number | null;
  over: boolean;
  /** projected − limit when over, else 0. */
  excess: number;
};

type CreditParty = { id: number; name?: string | null; creditLimit?: unknown };

function limitOf(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? r2(n) : null;
}

/**
 * Would an order of `orderTotal` keep the party within its credit limit? `party` may be a row (the
 * limit and name are read from it when present) or an id. A limit of null / 0 is unlimited and
 * skips the exposure queries.
 */
export async function checkCredit(
  tx: DbClient,
  party: CreditParty | number,
  orderTotal: number,
  opts: { excludeSoId?: number | null } = {},
): Promise<CreditCheck> {
  const given: CreditParty = typeof party === "number" ? { id: party } : party;
  const row = given.creditLimit !== undefined && given.name
    ? { id: given.id, name: String(given.name), creditLimit: given.creditLimit }
    : await tx.party.findUnique({ where: { id: given.id }, select: { id: true, name: true, creditLimit: true } });
  if (!row) throw new HttpError("Customer not found", 404);
  const total = r2(Math.max(0, Number(orderTotal) || 0));
  const limit = limitOf(row.creditLimit);
  if (limit === null) {
    return {
      partyId: row.id, partyName: row.name, limit: null, unlimited: true,
      receivable: 0, openOrderValue: 0, exposure: 0, orderTotal: total, projected: total, available: null, over: false, excess: 0,
    };
  }
  const b = await creditExposureBreakdown(row.id, tx, { excludeSoId: opts.excludeSoId ?? null });
  const projected = r2(b.exposure + total);
  const over = projected > limit + EPS;
  return {
    partyId: row.id, partyName: row.name, limit, unlimited: false,
    receivable: b.receivable, openOrderValue: b.openOrderValue, exposure: b.exposure,
    orderTotal: total, projected, available: r2(limit - b.exposure), over, excess: over ? r2(projected - limit) : 0,
  };
}

export type CreditLimitPayload = {
  error: string;
  code: "CREDIT_LIMIT";
  partyId: number;
  partyName: string;
  limit: number;
  receivable: number;
  openOrderValue: number;
  exposure: number;
  orderTotal: number;
  projected: number;
  excess: number;
  /** Whether the acting user holds CREDIT_OVERRIDE (the UI then offers the override reason). */
  canOverride: boolean;
};

/** 409 refusal with the CREDIT_LIMIT payload; handlers turn it into `ok(payload, 409)`. */
export class CreditLimitError extends HttpError {
  readonly payload: CreditLimitPayload;
  constructor(payload: CreditLimitPayload) {
    super(payload.error, 409);
    this.name = "CreditLimitError";
    this.payload = payload;
  }
}

export function creditLimitMessage(c: CreditCheck, docLabel: string, canOverride: boolean): string {
  const limit = c.limit ?? 0;
  return (
    `Credit limit exceeded for ${c.partyName}: limit ${fmtMoney(limit)}, already outstanding ${fmtMoney(c.receivable)}` +
    (c.openOrderValue > 0 ? ` + open orders ${fmtMoney(c.openOrderValue)}` : "") +
    `, ${docLabel} ${fmtMoney(c.orderTotal)} — ${fmtMoney(c.excess)} over the limit. ` +
    (canOverride
      ? "Give a credit override reason to go ahead anyway, or collect payment first."
      : "Collect payment first, or ask a user with the Credit override right to approve it.")
  );
}

export type CreditOverride = { reason: string; byId: number; at: Date };

export type CreditGateResult = { check: CreditCheck; override: CreditOverride | null };

/**
 * The credit gate for confirm / convert, inside the caller's transaction:
 * - within the limit (or unlimited): `{ override: null }` (a reason given anyway is ignored);
 * - over the limit without a reason: throws CreditLimitError (409 CREDIT_LIMIT payload);
 * - over the limit with a reason shorter than CREDIT_OVERRIDE_MIN_REASON: 422;
 * - over the limit with a reason: 403 unless the user holds CREDIT_OVERRIDE (DB-fresh), else the
 *   override to store on the sales order.
 */
export async function enforceCreditLimit(
  tx: DbClient,
  input: {
    party: CreditParty | number;
    orderTotal: number;
    excludeSoId?: number | null;
    overrideReason?: string | null;
    user: { id: number };
    /** "this order" / "this quotation" — used in the message. */
    docLabel?: string;
  },
): Promise<CreditGateResult> {
  const check = await checkCredit(tx, input.party, input.orderTotal, { excludeSoId: input.excludeSoId ?? null });
  if (!check.over) return { check, override: null };
  const reason = (input.overrideReason ?? "").trim();
  if (!reason) {
    const canOverride = (await checkGrant(input.user, "CREDIT_OVERRIDE", tx)).ok;
    throw new CreditLimitError({
      error: creditLimitMessage(check, input.docLabel ?? "this order", canOverride),
      code: "CREDIT_LIMIT",
      partyId: check.partyId,
      partyName: check.partyName,
      limit: check.limit ?? 0,
      receivable: check.receivable,
      openOrderValue: check.openOrderValue,
      exposure: check.exposure,
      orderTotal: check.orderTotal,
      projected: check.projected,
      excess: check.excess,
      canOverride,
    });
  }
  if (reason.length < CREDIT_OVERRIDE_MIN_REASON) {
    throw new HttpError(`Give a credit override reason of at least ${CREDIT_OVERRIDE_MIN_REASON} characters`, 422);
  }
  if (reason.length > 500) throw new HttpError("The credit override reason can be at most 500 characters", 422);
  const grant = await checkGrant(input.user, "CREDIT_OVERRIDE", tx);
  if (!grant.ok) {
    throw new HttpError(
      `You need the Credit override right to confirm beyond ${check.partyName}'s credit limit (${fmtMoney(check.excess)} over)`,
      403,
    );
  }
  return { check, override: { reason, byId: input.user.id, at: new Date() } };
}
