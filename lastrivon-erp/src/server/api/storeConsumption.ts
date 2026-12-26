/**
 * Round 6 · masters: store issue for CONSUMPTION — material issued from a store to a department
 * (maintenance, tool room, housekeeping …) and expensed, as opposed to a PRODUCTION issue slip that
 * moves material to a shop-floor bay for a work order.
 *
 *   POST /issue-slips {purpose: "CONSUMPTION", departmentId, warehouseId, lines, bay?, ...}
 *        (issueSlipFlow.createIssueSlipGated delegates here)
 *   POST /issue-slips/:id/consume {qty: {lineId: used}} closes the slip: what the department did not use
 *        goes back to the store and its expense is reversed (issueSlipFlow.consumeIssueSlip)
 *   GET  /issue-slips/consumption?from&to&departmentId[&format=csv]  department-wise consumption
 *
 * Postings (perpetual inventory, same transaction as the slip):
 *   Issue:   ISSUE_SLIP_OUT from the store at the valuation rate (journal.ts itemValuationRate);
 *            Dr Stores & Consumables (5350) / Cr Stock (1300) for the issued value.
 *   Return:  ISSUE_SLIP_RETURN into the store; Dr Stock (1300) / Cr Stores & Consumables (5350) at the
 *            unit costs of the issue (kept on the slip's VALUE audit row), so the return reverses
 *            exactly what the issue expensed.
 * Both check the books lock (postMovement / postJournal). Account 5350 is created on first use under
 * the Expenses group (5000) for charts of accounts that predate it (5300 is the seeded Rent account).
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, isRecord, ok, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { postMovement } from "@/lib/stock";
import { ACC, itemValuationRate, postJournal } from "@/lib/journal";
import { parseAuditDetails } from "@/lib/auditTrail";
import { effectiveKind } from "@/lib/warehouseKind";
import { isJobcardScopedRole } from "@/lib/scoping";
import { assertAvailable } from "@/lib/reservations";
import { csvCell } from "@/lib/csv";
import { fmtDate, todayISO } from "@/lib/format";
import { optText, parseOr422, r3 } from "./issueGates";

export const ISSUE_PURPOSES = ["PRODUCTION", "CONSUMPTION"] as const;
export type IssuePurpose = (typeof ISSUE_PURPOSES)[number];
export const ISSUE_PURPOSE_LABELS: Record<IssuePurpose, string> = {
  PRODUCTION: "Production (to a bay)",
  CONSUMPTION: "Consumption (to a department)",
};

/** Expense account of store consumption (5300 is Rent in the seeded chart of accounts). */
export const CONSUMABLES_ACCOUNT = { code: "5350", name: "Stores & Consumables", parentCode: "5000" } as const;
/** Audit action of the row that keeps a consumption slip's unit costs (read back by returns and reports). */
export const VALUE_AUDIT_ACTION = "VALUE";

const TX_OPTS = { timeout: 30_000, maxWait: 10_000 };
const r2 = (n: number) => Math.round(n * 100) / 100;

export const issueNarration = (number: string, department: string) => `Store issue ${number} to ${department} (consumption)`;
export const returnNarration = (number: string) => `Store issue ${number} return (consumption)`;

/** Purpose of a request: PRODUCTION when absent (round-1..5 callers), 422 for anything else. */
export function purposeOf(raw: unknown): IssuePurpose {
  if (raw === undefined || raw === null || raw === "") return "PRODUCTION";
  const v = String(raw).trim().toUpperCase();
  if ((ISSUE_PURPOSES as readonly string[]).includes(v)) return v as IssuePurpose;
  throw new HttpError(`Issue purpose must be one of ${ISSUE_PURPOSES.join(", ")}`, 422);
}

/** The Stores & Consumables expense account, created under Expenses (5000) when the chart predates it. */
export async function ensureConsumablesAccount(db: DbClient): Promise<void> {
  if (await db.account.findUnique({ where: { code: CONSUMABLES_ACCOUNT.code }, select: { id: true } })) return;
  const parent = await db.account.findUnique({ where: { code: CONSUMABLES_ACCOUNT.parentCode }, select: { id: true } });
  await db.account.upsert({
    where: { code: CONSUMABLES_ACCOUNT.code },
    update: {},
    create: { code: CONSUMABLES_ACCOUNT.code, name: CONSUMABLES_ACCOUNT.name, type: "EXPENSE", parentId: parent?.id ?? null },
  });
}

/**
 * Consumption journal: `value` > 0 expenses stock (Dr 5350 / Cr 1300), < 0 reverses it (Dr 1300 /
 * Cr 5350). Nothing below ₹0.01. Runs in the caller's transaction; postJournal applies the books lock.
 */
export async function postConsumptionJournal(date: Date, narration: string, value: number, db: DbClient) {
  const v = r2(value);
  if (!Number.isFinite(v) || Math.abs(v) < 0.01) return null;
  await ensureConsumablesAccount(db);
  const lines = v > 0
    ? [{ accountCode: CONSUMABLES_ACCOUNT.code, debit: v }, { accountCode: ACC.Stock, credit: v }]
    : [{ accountCode: ACC.Stock, debit: -v }, { accountCode: CONSUMABLES_ACCOUNT.code, credit: -v }];
  return postJournal(date, narration, lines, db);
}

/** Unit costs a consumption slip was issued at (its VALUE audit row); items without one use today's rate. */
export async function slipUnitCosts(db: DbClient, slipId: number, itemIds: number[]): Promise<Map<number, number>> {
  const row = await db.auditLog.findFirst({
    where: { entity: "IssueSlip", entityId: slipId, action: VALUE_AUDIT_ACTION },
    orderBy: { id: "desc" },
    select: { details: true },
  });
  const out = unitCostsOf(row?.details ?? null);
  for (const id of itemIds) if (!out.has(id)) out.set(id, await itemValuationRate(id, db));
  return out;
}

function unitCostsOf(details: string | null): Map<number, number> {
  const parsed = parseAuditDetails(details);
  const out = new Map<number, number>();
  const snap = isRecord(parsed) && isRecord(parsed.unitCosts) ? parsed.unitCosts : null;
  if (!snap) return out;
  for (const [k, v] of Object.entries(snap)) {
    const id = Number(k);
    const rate = Number(v);
    if (Number.isSafeInteger(id) && id > 0 && Number.isFinite(rate) && rate >= 0) out.set(id, rate);
  }
  return out;
}

/* ───────────────────────── POST /issue-slips (CONSUMPTION) ───────────────────────── */

const headerSchema = z.object({
  bay: optText(40),
  equipment: optText(120),
  issuedTo: optText(120),
  notes: optText(2000),
});
const lineTextSchema = z.object({ remarks: optText(500) });
const LABELS: Record<string, string> = { bay: "Bay", equipment: "Equipment", issuedTo: "Issued to", notes: "Notes", remarks: "Remarks" };

export async function createConsumptionSlip(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (isJobcardScopedRole(user.role)) return bad("Store consumption issues are made by the stores team — ask them to issue it", 403);
  const warehouseId = posInt(body.warehouseId);
  if (!warehouseId) return bad("Select the issuing warehouse", 422);
  const departmentId = posInt(body.departmentId);
  if (!departmentId) return bad("Select the department the material is issued to", 422);
  if (posInt(body.jobcardId) || posInt(body.bomId)) {
    return bad("A consumption issue is not booked to a work order — use a production issue for jobcard material", 422);
  }
  const header = parseOr422(headerSchema, body, LABELS);
  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  const ls: { itemId: number; qty: number; remarks: string | null }[] = [];
  for (const [i, raw] of rawLines.entries()) {
    if (!isRecord(raw)) continue;
    const itemId = posInt(raw.itemId);
    const qty = r3(Number(raw.qty ?? 0) || 0);
    if (qty < 0) return bad(`Line ${i + 1}: the quantity cannot be negative`, 422);
    if (!itemId || qty <= 0) continue;
    ls.push({ itemId, qty, remarks: parseOr422(lineTextSchema, raw, LABELS).remarks });
  }
  if (!ls.length) return bad("An issue slip needs at least one line", 422);
  const date = dateOf(body.date);

  const result = await prisma.$transaction(async (tx) => {
    const wh = await tx.warehouse.findUnique({ where: { id: warehouseId } });
    if (!wh || !wh.isActive) throw new HttpError("Issuing warehouse not found or inactive", 422);
    if (wh.code === "WH-BAY") throw new HttpError("Issue consumption from a store warehouse, not from the bay", 422);
    const kind = effectiveKind(wh);
    if (kind === "QC_HOLD" || kind === "REJECTED") {
      throw new HttpError(`${wh.code} holds stock on QC hold or rejected — it cannot be issued; choose a store warehouse`, 422);
    }
    const dept = await tx.department.findUnique({ where: { id: departmentId }, select: { id: true, code: true, name: true, isActive: true } });
    if (!dept || !dept.isActive) throw new HttpError("Department not found or inactive", 422);

    const byItem = new Map<number, number>();
    for (const l of ls) byItem.set(l.itemId, r3((byItem.get(l.itemId) ?? 0) + l.qty));
    const items = new Map((await tx.item.findMany({
      where: { id: { in: [...byItem.keys()] } }, select: { id: true, code: true, type: true, isActive: true },
    })).map((i) => [i.id, i]));
    const unitCosts: Record<number, number> = {};
    for (const [itemId, qty] of byItem) {
      const item = items.get(itemId);
      if (!item) throw new HttpError(`Item #${itemId} not found`, 422);
      if (item.type === "SERVICE") throw new HttpError(`${item.code} is a service item — there is no stock to issue`, 422);
      if (!item.isActive) throw new HttpError(`${item.code} is inactive — reactivate it before issuing it`, 422);
      await assertAvailable(tx, { itemId, warehouseId: wh.id, qty, label: item.code });
      unitCosts[itemId] = await itemValuationRate(itemId, tx);
    }

    const number = await nextNumber("IS", tx);
    const created = await tx.issueSlip.create({
      data: {
        number, date, warehouseId, bay: header.bay, equipment: header.equipment, issuedTo: header.issuedTo,
        status: "ISSUED", notes: header.notes, purpose: "CONSUMPTION", departmentId: dept.id,
        lines: { create: ls.map((l) => ({ itemId: l.itemId, qty: l.qty, remarks: l.remarks })) },
      },
    });
    let value = 0;
    for (const l of ls) {
      await postMovement(
        { itemId: l.itemId, warehouseId: wh.id, date, refType: "ISSUE_SLIP_OUT", refId: created.id, refNo: number, qtyOut: l.qty, notes: `Consumption by ${dept.name}` },
        tx,
      );
      value = r2(value + l.qty * (unitCosts[l.itemId] ?? 0));
    }
    const journal = await postConsumptionJournal(date, issueNarration(number, dept.name), value, tx);
    await audit(user.email, "CREATE", "IssueSlip", created.id, tx, {
      userId: user.id,
      details: { number, purpose: "CONSUMPTION", warehouse: wh.code, department: dept.code, value, journal: journal?.number ?? null, lines: ls.length },
    });
    await audit(user.email, VALUE_AUDIT_ACTION, "IssueSlip", created.id, tx, { userId: user.id, details: { unitCosts, value } });
    return { id: created.id, number, value, journal: journal?.number ?? null };
  }, TX_OPTS);
  return ok(result);
}

/* ───────────────────────── department-wise consumption ───────────────────────── */

export type ConsumptionItemRow = {
  departmentId: number | null; department: string; itemId: number; itemCode: string; itemName: string; uom: string | null;
  issued: number; returned: number; net: number; value: number;
};
export type ConsumptionDeptRow = { departmentId: number | null; department: string; slips: number; issuedValue: number; returnedValue: number; value: number };
export type ConsumptionReport = { from: string; to: string; departments: ConsumptionDeptRow[]; items: ConsumptionItemRow[]; total: number; slips: number };

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** CONSUMPTION slips dated from…to (IST days, inclusive), not cancelled: issued − returned at the issue unit costs. */
export async function consumptionReport(opts: { from: string; to: string; departmentId?: number | null }, db: DbClient = prisma): Promise<ConsumptionReport> {
  if (!ISO_DAY.test(opts.from) || !ISO_DAY.test(opts.to)) throw new HttpError("Dates must be YYYY-MM-DD", 422);
  if (opts.from > opts.to) throw new HttpError("The from date is after the to date", 422);
  const where: Prisma.IssueSlipWhereInput = {
    purpose: "CONSUMPTION",
    status: { not: "CANCELLED" },
    date: { gte: new Date(`${opts.from}T00:00:00.000+05:30`), lt: new Date(new Date(`${opts.to}T00:00:00.000+05:30`).getTime() + 86_400_000) },
    ...(opts.departmentId ? { departmentId: opts.departmentId } : {}),
  };
  const slips = await db.issueSlip.findMany({
    where,
    orderBy: { id: "asc" },
    select: {
      id: true, departmentId: true, department: { select: { name: true } },
      lines: { select: { itemId: true, qty: true, qtyReturned: true, item: { select: { code: true, name: true, uom: { select: { code: true } } } } } },
    },
  });
  const audits = slips.length
    ? await db.auditLog.findMany({
      where: { entity: "IssueSlip", action: VALUE_AUDIT_ACTION, entityId: { in: slips.map((s) => s.id) } },
      orderBy: { id: "asc" }, select: { entityId: true, details: true },
    })
    : [];
  const costs = new Map<number, Map<number, number>>();
  for (const a of audits) if (a.entityId) costs.set(a.entityId, unitCostsOf(a.details));
  const depts = new Map<string, ConsumptionDeptRow>();
  const items = new Map<string, ConsumptionItemRow>();
  for (const s of slips) {
    const key = String(s.departmentId ?? "none");
    const dname = s.department?.name ?? "No department";
    const d = depts.get(key) ?? { departmentId: s.departmentId, department: dname, slips: 0, issuedValue: 0, returnedValue: 0, value: 0 };
    d.slips += 1;
    const unit = costs.get(s.id) ?? new Map<number, number>();
    for (const l of s.lines) {
      const rate = unit.get(l.itemId) ?? 0;
      const issued = r3(Number(l.qty));
      const returned = r3(Number(l.qtyReturned));
      d.issuedValue = r2(d.issuedValue + issued * rate);
      d.returnedValue = r2(d.returnedValue + returned * rate);
      const ik = `${key}:${l.itemId}`;
      const it = items.get(ik) ?? {
        departmentId: s.departmentId, department: dname, itemId: l.itemId, itemCode: l.item.code, itemName: l.item.name,
        uom: l.item.uom?.code ?? null, issued: 0, returned: 0, net: 0, value: 0,
      };
      it.issued = r3(it.issued + issued);
      it.returned = r3(it.returned + returned);
      it.net = r3(it.issued - it.returned);
      it.value = r2(it.value + (issued - returned) * rate);
      items.set(ik, it);
    }
    d.value = r2(d.issuedValue - d.returnedValue);
    depts.set(key, d);
  }
  const departments = [...depts.values()].sort((a, b) => b.value - a.value || a.department.localeCompare(b.department));
  const itemRows = [...items.values()].sort((a, b) => a.department.localeCompare(b.department) || b.value - a.value || a.itemCode.localeCompare(b.itemCode));
  return {
    from: opts.from, to: opts.to, departments, items: itemRows,
    total: r2(departments.reduce((s, d) => s + d.value, 0)), slips: slips.length,
  };
}

/** CSV of the department × item rows (opened by the report's Export button). */
export function consumptionCsv(rep: ConsumptionReport): string {
  const head = ["Department", "Item", "Name", "Unit", "Issued", "Returned", "Net consumed", "Value"];
  const lines = [head.map(csvCell).join(",")];
  for (const r of rep.items) {
    lines.push([r.department, r.itemCode, r.itemName, r.uom ?? "", r.issued, r.returned, r.net, r.value.toFixed(2)].map(csvCell).join(","));
  }
  lines.push(["Total", "", "", "", "", "", "", rep.total.toFixed(2)].map(csvCell).join(","));
  return "\uFEFF" + lines.join("\r\n");
}

export async function consumptionReportResponse(params: URLSearchParams): Promise<Response> {
  const today = todayISO();
  const to = params.get("to") || today;
  const from = params.get("from") || `${to.slice(0, 8)}01`;
  const rep = await consumptionReport({ from, to, departmentId: posInt(params.get("departmentId")) });
  if (params.get("format") === "csv") {
    return new Response(consumptionCsv(rep), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="store-consumption-${from}-to-${to}.csv"`,
        "cache-control": "no-store",
      },
    });
  }
  return ok({ ...rep, label: `${fmtDate(from)} to ${fmtDate(to)}` });
}
