import type { Prisma, TdsDeducteeType, TdsDeductionStatus, TdsSection } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, posInt } from "@/lib/api";
import { parseBody } from "@/lib/validation";
import { nextNumber } from "@/lib/numbering";
import { ACC, ensureAccounts, postJournal } from "@/lib/journal";
import { businessDay, todayISO } from "@/lib/format";
import { OPEN_VENDOR_BILL_STATUSES, POSTED_VENDOR_BILL_STATUSES, vendorBillOutstanding } from "@/lib/vendorBill";
import { OPEN_INVOICE_STATUSES, invoiceOutstanding } from "@/lib/invoice";
import { buildCsv } from "@/lib/csv";
import { assertBooksOpen } from "@/lib/controls";
import { advanceCashAmount, advanceJournalKey } from "@/lib/advances";
import { r2, recalcInvoiceStatus, recalcVendorBillStatus } from "./helpers";
import { applyAdvanceTdsTx, removeAdvanceTdsTx } from "./advances";
import * as T from "@/lib/tds";

/**
 * TDS (module "tds").
 *
 *  Sections        editable master (rates by deductee type, no-PAN rate, single / annual thresholds)
 *  Deduction       on a posted vendor bill: Dr Sundry Creditors 2100 / Cr TDS Payable 2240. The bill is
 *                  settled for the TDS exactly like a payment: a Payment document (mode "TDS") linked to
 *                  the bill, amountPaid += amount (VendorBill.tdsAmount records the TDS part), status via
 *                  recalcVendorBillStatus. Reversible (journal reversal + Payment removed) until deposited.
 *                  On a supplier advance (s.194C / 194J TDS withheld when the advance is paid):
 *                  Dr Advances to Suppliers 1150 / Cr TDS Payable 2240; the advance grows to the gross
 *                  amount (applyAdvanceTdsTx) and a Payment (mode "TDS", no bill) credits the supplier.
 *  Challan         ITNS-281 deposit of PENDING_DEPOSIT deductions of one section, one quarter and one
 *                  major head (0020 company / 0021 non-company deductees); the tax equals their total:
 *                  Dr TDS Payable (tax) + Dr Interest & Late Fee on TDS 5910 / Cr bank or cash.
 *  Receivable      TDS a customer deducted on our invoice: Dr TDS Receivable 1310 / Cr Sundry Debtors 1100,
 *                  the invoice settled like a receipt (Payment RECEIPT mode "TDS" + identical InvoicePayment).
 *  Reports         register, section summary, pending deposits, 26Q quarter data, Form 16A tracking, CSV.
 */

const n = (v: unknown): number => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
const inr = (v: number) => `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
/** Date-only documents are stored as UTC midnight of the IST calendar day. */
const dayDate = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const DAY_MS = 86_400_000;

const TDS_MODE = "TDS";
const SECTION_CODE_REGEX = /^[0-9]{3}[0-9A-Za-z()./-]{0,17}$/;
const DEDUCTEE_TYPE_VALUES = ["COMPANY", "INDIVIDUAL", "HUF", "FIRM", "AOP", "TRUST", "OTHER"] as const;
const DEDUCTION_STATUS_VALUES = ["PENDING_DEPOSIT", "DEPOSITED", "CANCELLED"] as const;

/* ───────────────────────── input helpers ───────────────────────── */

const optText = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? null : String(v).trim() || null))
  .refine((v) => v === null || v.length <= max, `must be at most ${max} characters`);
/** Like optText, but undefined stays undefined (field left untouched on update). */
const patchText = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null ? null : String(v).trim() || null))
  .refine((v) => v === undefined || v === null || v.length <= max, `must be at most ${max} characters`);
const reqText = (max: number, label: string) => z.union([z.string(), z.number()], { error: `${label} is required` })
  .transform((v) => String(v).trim())
  .refine((v) => v.length > 0, `${label} is required`)
  .refine((v) => v.length <= max, `${label} must be at most ${max} characters`);
const idSchema = z.union([z.number(), z.string()])
  .transform((v) => posInt(v) ?? -1)
  .refine((v) => v > 0, "invalid id");
const optId = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, "invalid id");
const toNum = (v: unknown) => (v === null || v === undefined || v === "" ? undefined : Number(v));
const amount = (label: string) => z.union([z.number(), z.string()], { error: `${label} is required` })
  .transform((v) => Number(v === "" ? NaN : v))
  .refine((v) => Number.isFinite(v) && v > 0 && v < 1e12, `${label} must be a positive amount`)
  .transform((v) => r2(v));
const optMoney = (label: string) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform(toNum)
  .refine((v) => v === undefined || (Number.isFinite(v) && v >= 0 && v < 1e12), `${label} must be zero or a positive amount`)
  .transform((v) => (v === undefined ? undefined : r2(v)));
const optPositive = (label: string) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform(toNum)
  .refine((v) => v === undefined || (Number.isFinite(v) && v > 0 && v < 1e12), `${label} must be a positive amount`)
  .transform((v) => (v === undefined ? null : r2(v)));
const rate = (label: string) => z.union([z.number(), z.string()], { error: `${label} is required` })
  .transform((v) => Number(v === "" ? NaN : v))
  .refine((v) => Number.isFinite(v) && v >= 0 && v <= 100, `${label} must be a percentage from 0 to 100`)
  .transform((v) => Math.round(v * 1000) / 1000);
const optRate = (label: string) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform(toNum)
  .refine((v) => v === undefined || (Number.isFinite(v) && v >= 0 && v <= 100), `${label} must be a percentage from 0 to 100`)
  .transform((v) => (v === undefined ? null : Math.round(v * 1000) / 1000));
/** null / "" = no threshold, undefined = not given. */
const threshold = (label: string) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : Number(v)))
  .refine((v) => v === undefined || v === null || (Number.isFinite(v) && v >= 0 && v < 1e12), `${label} must be zero or a positive amount`)
  .transform((v) => (v === undefined || v === null ? v : r2(v)));
const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(dayDate(v).getTime()) && dayDate(v).toISOString().slice(0, 10) === v;
const day = (label: string) => z.string({ error: `${label} is required` }).trim()
  .refine(isDay, `${label} must be a date in the YYYY-MM-DD format`);
const optDay = (label: string) => z.union([z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v.trim() === "" ? null : v.trim()))
  .refine((v) => v === null || isDay(v), `${label} must be a date in the YYYY-MM-DD format`);
const patchDay = (label: string) => z.union([z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v.trim() === "" ? null : v.trim()))
  .refine((v) => v === undefined || v === null || isDay(v), `${label} must be a date in the YYYY-MM-DD format`);
const flag = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => v === true || v === 1 || v === "1" || v === "true" || v === "on" || v === "yes");
const optFlag = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v === "" ? undefined : v === true || v === 1 || v === "1" || v === "true" || v === "on" || v === "yes"));
const reasonSchema = z.object({ reason: reqText(500, "Reason") });

function noteWith(existing: string | null | undefined, line: string): string {
  return [existing?.trim(), line].filter(Boolean).join("\n").slice(0, 2000);
}

/** "194 j (B)" → "194J(b)": the section number upper case, a clause in brackets lower case. */
export function normalizeSectionCode(raw: string): string {
  const s = raw.replace(/\s+/g, "");
  const i = s.indexOf("(");
  return i < 0 ? s.toUpperCase() : s.slice(0, i).toUpperCase() + s.slice(i).toLowerCase();
}

/* ───────────────────────── shapes ───────────────────────── */

export type TdsSectionRow = {
  id: number;
  code: string;
  name: string;
  natureOfPayment: string | null;
  rateIndividual: number;
  rateOthers: number;
  rateNoPan: number;
  thresholdSingle: number | null;
  thresholdAnnual: number | null;
  isActive: boolean;
  notes: string | null;
  method: T.ThresholdMethod;
  deductionCount: number;
  challanCount: number;
  receivableCount: number;
};

function sectionRates(s: TdsSection): T.TdsSectionRates {
  return {
    code: s.code,
    natureOfPayment: s.natureOfPayment,
    rateIndividual: n(s.rateIndividual),
    rateOthers: n(s.rateOthers),
    rateNoPan: n(s.rateNoPan),
    thresholdSingle: s.thresholdSingle == null ? null : n(s.thresholdSingle),
    thresholdAnnual: s.thresholdAnnual == null ? null : n(s.thresholdAnnual),
  };
}

function sectionBrief(s: TdsSection) {
  const r = sectionRates(s);
  return {
    id: s.id, code: s.code, name: s.name, natureOfPayment: s.natureOfPayment, isActive: s.isActive,
    rateIndividual: r.rateIndividual, rateOthers: r.rateOthers, rateNoPan: r.rateNoPan,
    thresholdSingle: r.thresholdSingle, thresholdAnnual: r.thresholdAnnual, method: T.thresholdMethod(r),
  };
}
export type TdsSectionBrief = ReturnType<typeof sectionBrief>;

/* ───────────────────────── section master ───────────────────────── */

export async function listSections(db: DbClient = prisma): Promise<TdsSectionRow[]> {
  const [sections, receivables] = await Promise.all([
    db.tdsSection.findMany({ orderBy: { code: "asc" }, include: { _count: { select: { deductions: true, challans: true } } } }),
    db.tdsReceivable.groupBy({ by: ["sectionCode"], _count: { _all: true } }),
  ]);
  const recBy = new Map<string, number>();
  for (const r of receivables) recBy.set(T.sectionKey(r.sectionCode), (recBy.get(T.sectionKey(r.sectionCode)) ?? 0) + r._count._all);
  return sections.map((s) => ({
    ...sectionBrief(s),
    notes: s.notes,
    deductionCount: s._count.deductions,
    challanCount: s._count.challans,
    receivableCount: recBy.get(T.sectionKey(s.code)) ?? 0,
  }));
}

const sectionCodeSchema = reqText(20, "Section code")
  .transform(normalizeSectionCode)
  .refine((c) => SECTION_CODE_REGEX.test(c), "Section code must start with the 3-digit section number, e.g. 194C or 194J(b)");

const sectionCreateSchema = z.object({
  code: sectionCodeSchema,
  name: reqText(120, "Name"),
  natureOfPayment: optText(300),
  rateIndividual: rate("Rate for individuals / HUF"),
  rateOthers: rate("Rate for others"),
  rateNoPan: optRate("Rate without PAN"),
  thresholdSingle: threshold("Single-bill threshold"),
  thresholdAnnual: threshold("Annual threshold"),
  isActive: optFlag,
  notes: optText(1000),
});

const sectionUpdateSchema = z.object({
  code: sectionCodeSchema.optional(),
  name: reqText(120, "Name").optional(),
  natureOfPayment: patchText(300),
  rateIndividual: rate("Rate for individuals / HUF").optional(),
  rateOthers: rate("Rate for others").optional(),
  rateNoPan: rate("Rate without PAN").optional(),
  thresholdSingle: threshold("Single-bill threshold"),
  thresholdAnnual: threshold("Annual threshold"),
  isActive: optFlag,
  notes: patchText(1000),
});

async function assertCodeFree(db: DbClient, code: string, exceptId?: number) {
  const all = await db.tdsSection.findMany({ select: { id: true, code: true } });
  const clash = all.find((s) => s.id !== exceptId && T.sectionKey(s.code) === T.sectionKey(code));
  if (clash) throw new HttpError(`Section ${clash.code} already exists`, 409);
}

async function sectionUsage(db: DbClient, s: { id: number; code: string }) {
  const [deductions, challans, receivables] = await Promise.all([
    db.tdsDeduction.count({ where: { sectionId: s.id } }),
    db.tdsChallan.count({ where: { sectionId: s.id } }),
    db.tdsReceivable.findMany({ select: { sectionCode: true } }),
  ]);
  return deductions + challans + receivables.filter((r) => T.sectionKey(r.sectionCode) === T.sectionKey(s.code)).length;
}

export async function createSection(body: unknown, user: SessionUser) {
  const v = parseBody(sectionCreateSchema, body);
  return prisma.$transaction(async (tx) => {
    await assertCodeFree(tx, v.code);
    const created = await tx.tdsSection.create({
      data: {
        code: v.code, name: v.name, natureOfPayment: v.natureOfPayment,
        rateIndividual: v.rateIndividual, rateOthers: v.rateOthers, rateNoPan: v.rateNoPan ?? 20,
        thresholdSingle: v.thresholdSingle ?? null, thresholdAnnual: v.thresholdAnnual ?? null,
        isActive: v.isActive ?? true, notes: v.notes,
      },
    });
    await audit(user.email, "CREATE", "TdsSection", created.id, tx);
    return { id: created.id, code: created.code };
  });
}

export async function updateSection(id: number, body: unknown, user: SessionUser) {
  const v = parseBody(sectionUpdateSchema, body);
  return prisma.$transaction(async (tx) => {
    const s = await tx.tdsSection.findUnique({ where: { id } });
    if (!s) throw new HttpError("TDS section not found", 404);
    const data: Prisma.TdsSectionUpdateInput = {};
    if (v.code !== undefined && v.code !== s.code) {
      await assertCodeFree(tx, v.code, id);
      if (await sectionUsage(tx, s)) {
        throw new HttpError(`Section ${s.code} is already used by deductions, challans or TDS receivable entries: its code cannot change`, 409);
      }
      data.code = v.code;
    }
    if (v.name !== undefined) data.name = v.name;
    if (v.natureOfPayment !== undefined) data.natureOfPayment = v.natureOfPayment;
    if (v.rateIndividual !== undefined) data.rateIndividual = v.rateIndividual;
    if (v.rateOthers !== undefined) data.rateOthers = v.rateOthers;
    if (v.rateNoPan !== undefined) data.rateNoPan = v.rateNoPan;
    if (v.thresholdSingle !== undefined) data.thresholdSingle = v.thresholdSingle;
    if (v.thresholdAnnual !== undefined) data.thresholdAnnual = v.thresholdAnnual;
    if (v.isActive !== undefined) data.isActive = v.isActive;
    if (v.notes !== undefined) data.notes = v.notes;
    await tx.tdsSection.update({ where: { id }, data });
    await audit(user.email, "UPDATE", "TdsSection", id, tx);
    return { id };
  });
}

export async function deleteSection(id: number, user: SessionUser) {
  return prisma.$transaction(async (tx) => {
    const s = await tx.tdsSection.findUnique({ where: { id } });
    if (!s) throw new HttpError("TDS section not found", 404);
    if (await sectionUsage(tx, s)) {
      throw new HttpError(`Section ${s.code} is used by deductions, challans or TDS receivable entries; deactivate it instead`, 409);
    }
    await tx.tdsSection.delete({ where: { id } });
    await audit(user.email, "DELETE", "TdsSection", id, tx);
    return { id };
  });
}

/* ───────────────────────── vendor bill quote ───────────────────────── */

export const tdsQuoteSchema = z.object({
  sectionId: optId,
  /** Base to deduct on, when lower than the computed base (e.g. the material part of a works contract). */
  baseAmount: optPositive("Base amount"),
  /** Date of deduction (default: the bill date). */
  date: optDay("Deduction date"),
  panInoperative: flag,
  /** Deductee type when the party has no PAN (with a PAN it comes from the 4th PAN character). */
  deducteeType: z.union([z.enum(DEDUCTEE_TYPE_VALUES), z.literal(""), z.null()]).optional().transform((v) => v || null),
  lowerDeductionCertNo: optText(40),
  lowerRate: optRate("Certificate rate"),
  ignoreThreshold: flag,
}).superRefine((v, ctx) => {
  if ((v.lowerDeductionCertNo === null) !== (v.lowerRate === null)) {
    ctx.addIssue({ code: "custom", path: ["lowerRate"], message: "Enter both the lower-deduction certificate number and its rate" });
  }
});
export type TdsQuoteInput = z.infer<typeof tdsQuoteSchema>;

const deductSchema = z.object({
  input: tdsQuoteSchema,
  notes: optText(500),
  /** The amount the user confirmed; a different recomputed amount is a 409. */
  expectedAmount: z.union([z.number(), z.string(), z.null()]).optional().transform(toNum)
    .refine((v) => v === undefined || Number.isFinite(v), "expectedAmount must be a number"),
});

export const EMPTY_QUOTE_INPUT: TdsQuoteInput = {
  sectionId: null, baseAmount: null, date: null, panInoperative: false, deducteeType: null,
  lowerDeductionCertNo: null, lowerRate: null, ignoreThreshold: false,
};

export function parseQuoteInput(raw: unknown): TdsQuoteInput {
  return parseBody(tdsQuoteSchema, raw ?? {});
}

type Blocker = { message: string; status: number };

type CreditRow = { id: number; number: string; day: string; taxable: number; base: number | null; dedId: number | null; self: boolean };

export type TdsPriorCredit = { id: number; number: string; date: string; taxable: number; taxed: number; deducted: boolean };

type ThresholdContext = {
  financialYear: string;
  priorCredits: number;
  alreadyTaxed: number;
  /** Credits of the year dated after this bill (bills entered out of date order, later deductions). */
  laterCredits: number;
  /** EXCESS: excess over the limit at later deducted credits that their deductions missed. */
  laterShortfall: number;
  coveredByLater: number;
  priorBills: TdsPriorCredit[];
  laterBills: TdsPriorCredit[];
  otherDeductions: { number: string; refType: string; date: string; base: number }[];
};

function billTaxable(b: { subtotal: unknown; purchaseReturns: { subtotal: unknown }[] }): number {
  return r2(Math.max(0, n(b.subtotal) - b.purchaseReturns.reduce((s, r) => s + n(r.subtotal), 0)));
}

/**
 * Credits of the party under one section in the financial year of the bill date: those dated
 * before this bill (prior credits, and how much of them TDS already covered) and those dated after
 * it (they count towards the annual limit: bills are not always entered in date order).
 *
 * A bill counts under the section when its active deduction is in that section, or (no deduction)
 * when the party-master section matches the section or the party has no master section. Bills with
 * a deduction in another section belong to that section.
 *
 * AGGREGATE sections: the deductions are replayed in the order they were made. A deducted bill is
 * fully covered; a base above its bill's taxable value (catch-up) covers uncovered bills dated
 * before it, in the order they were entered: those are the bills the catch-up was worked out on,
 * so a bill entered later is not taken as covered by an earlier catch-up.
 * EXCESS (194Q): the taxed part is the sum of the deduction bases; a bill entered after later-dated
 * bills were deducted carries the excess those deductions missed. Deductions not on bills
 * (advances, payments) count as taxed credits on their date.
 */
async function thresholdContext(
  db: DbClient,
  bill: { id: number; partyId: number; number: string; date: Date },
  taxable: number,
  section: TdsSection,
  sections: TdsSection[],
  party: { tdsApplicable: boolean; tdsSection: string | null },
): Promise<ThresholdContext> {
  const method = T.thresholdMethod(section);
  const fy = T.financialYearOf(bill.date);
  const { start, end } = T.fyBounds(fy);
  const others = await db.vendorBill.findMany({
    where: {
      partyId: bill.partyId, id: { not: bill.id }, status: { in: POSTED_VENDOR_BILL_STATUSES },
      date: { gte: new Date(start.getTime() - DAY_MS), lt: new Date(end.getTime() + DAY_MS) },
    },
    select: {
      id: true, number: true, date: true, subtotal: true,
      purchaseReturns: { where: { status: "PROCESSED", billedNet: false }, select: { subtotal: true } },
    },
  });
  const fyBills = others.filter((b) => T.financialYearOf(b.date) === fy);
  const deductions = await db.tdsDeduction.findMany({
    where: {
      partyId: bill.partyId, status: { not: "CANCELLED" },
      OR: [
        { refType: "VENDOR_BILL", refId: { in: fyBills.map((b) => b.id) } },
        { refType: { not: "VENDOR_BILL" }, financialYear: fy, sectionId: section.id },
      ],
    },
    select: { id: true, number: true, refType: true, refId: true, sectionId: true, baseAmount: true, date: true },
    orderBy: { id: "asc" },
  });
  const byBill = new Map<number, { sectionId: number; base: number; dedId: number }>();
  const nonBill: typeof deductions = [];
  for (const d of deductions) {
    if (d.refType === "VENDOR_BILL" && d.refId) byBill.set(d.refId, { sectionId: d.sectionId, base: n(d.baseAmount), dedId: d.id });
    else nonBill.push(d);
  }
  const masterMatches = !party.tdsApplicable || !party.tdsSection
    || T.matchSections(party.tdsSection, sections).some((s) => s.id === section.id);

  const credits: CreditRow[] = [];
  for (const b of fyBills) {
    const d = byBill.get(b.id);
    if (d && d.sectionId !== section.id) continue;
    if (!d && !masterMatches) continue;
    credits.push({ id: b.id, number: b.number, day: T.istDay(b.date), taxable: billTaxable(b), base: d ? d.base : null, dedId: d ? d.dedId : null, self: false });
  }
  const selfDay = T.istDay(bill.date);
  credits.push({ id: bill.id, number: bill.number, day: selfDay, taxable, base: null, dedId: null, self: true });
  credits.sort((a, b) => a.day.localeCompare(b.day) || a.id - b.id);
  const pos = credits.findIndex((c) => c.self);

  const cov = new Map<number, number>();
  const got = (id: number) => cov.get(id) ?? 0;
  if (method === "AGGREGATE") {
    const replay = credits
      .map((c, i) => ({ c, i }))
      .filter((x) => x.c.dedId != null)
      .sort((a, b) => (a.c.dedId ?? 0) - (b.c.dedId ?? 0));
    for (const { c, i } of replay) {
      cov.set(c.id, Math.max(got(c.id), c.taxable));
      let rem = r2((c.base ?? 0) - c.taxable);
      if (rem <= 0.005) continue;
      const before = credits.slice(0, i).sort((a, b) => a.id - b.id);
      for (const e of before) {
        if (rem <= 0.005) break;
        const free = r2(e.taxable - got(e.id));
        if (free <= 0) continue;
        const add = Math.min(free, rem);
        cov.set(e.id, r2(got(e.id) + add));
        rem = r2(rem - add);
      }
      if (rem > 0.005) cov.set(c.id, r2(got(c.id) + rem));
    }
  }
  const window = credits.slice(0, pos);
  const after = credits.slice(pos + 1);
  const priorOther = nonBill.filter((d) => T.istDay(d.date) <= selfDay);
  const laterOther = nonBill.filter((d) => T.istDay(d.date) > selfDay);
  const otherBase = r2(priorOther.reduce((s, d) => s + n(d.baseAmount), 0));
  const taxedOf = (c: CreditRow) => (method === "AGGREGATE" ? got(c.id) : c.base ?? 0);
  const priorCredits = r2(window.reduce((s, c) => s + c.taxable, 0) + otherBase);
  const alreadyTaxed = r2(window.reduce((s, c) => s + taxedOf(c), 0) + otherBase);
  const laterCredits = r2(after.reduce((s, c) => s + c.taxable, 0) + laterOther.reduce((s, d) => s + n(d.baseAmount), 0));

  // EXCESS: walk the later credits in date order with this bill included. Where TDS was deducted,
  // the excess over the limit minus what was taxed up to there is what those deductions missed.
  let laterShortfall = 0;
  const annual = section.thresholdAnnual == null ? 0 : n(section.thresholdAnnual);
  if (method === "EXCESS" && annual > 0) {
    const points = [
      ...after.map((c) => ({ day: c.day, credit: c.taxable, taxed: c.base ?? 0, deducted: c.base != null })),
      ...laterOther.map((d) => ({ day: T.istDay(d.date), credit: n(d.baseAmount), taxed: n(d.baseAmount), deducted: true })),
    ].sort((a, b) => a.day.localeCompare(b.day));
    let cum = r2(priorCredits + taxable);
    let tax = alreadyTaxed;
    for (const p of points) {
      cum = r2(cum + p.credit);
      tax = r2(tax + p.taxed);
      if (p.deducted) laterShortfall = Math.max(laterShortfall, r2(Math.max(0, cum - annual) - tax));
    }
  }
  const brief = (c: CreditRow): TdsPriorCredit => ({ id: c.id, number: c.number, date: c.day, taxable: c.taxable, taxed: r2(taxedOf(c)), deducted: c.base != null });
  return {
    financialYear: fy,
    priorCredits,
    alreadyTaxed,
    laterCredits,
    laterShortfall: r2(laterShortfall),
    coveredByLater: method === "AGGREGATE" ? r2(got(bill.id)) : 0,
    priorBills: window.map(brief),
    laterBills: after.map(brief),
    otherDeductions: priorOther.map((d) => ({ number: d.number, refType: d.refType, date: T.istDay(d.date), base: n(d.baseAmount) })),
  };
}

async function computeQuote(db: DbClient, billId: number, input: TdsQuoteInput, now: Date = new Date()) {
  const bill = await db.vendorBill.findUnique({
    where: { id: billId },
    include: {
      party: { select: { id: true, code: true, name: true, type: true, panNo: true, gstin: true, tdsApplicable: true, tdsSection: true } },
      purchaseReturns: { where: { status: "PROCESSED", billedNet: false }, select: { subtotal: true } },
    },
  });
  if (!bill) throw new HttpError("Vendor bill not found", 404);
  const sections = await db.tdsSection.findMany({ orderBy: { code: "asc" } });
  const blockers: Blocker[] = [];
  const warnings: string[] = [];
  const block = (message: string, status = 422) => { blockers.push({ message, status }); };
  const party = bill.party;

  const returnsSubtotal = r2(bill.purchaseReturns.reduce((s, r) => s + n(r.subtotal), 0));
  const taxable = billTaxable(bill);
  const outstanding = vendorBillOutstanding(bill);
  const billDay = T.istDay(bill.date);
  const today = todayISO(now);

  if (bill.status === "DRAFT") block("Post the vendor bill to the ledger before deducting TDS", 409);
  else if (bill.status === "CANCELLED") block("The vendor bill is cancelled", 409);
  else if (bill.status === "RETURNED") block("The vendor bill is fully returned: there is nothing to deduct TDS on", 409);
  else if (bill.status === "PAID") block("The vendor bill is fully paid: TDS has to be deducted before the bill is paid in full", 409);

  const existing = await db.tdsDeduction.findFirst({
    where: { refType: "VENDOR_BILL", refId: bill.id, status: { not: "CANCELLED" } },
    include: { section: { select: { code: true } }, challan: { select: { number: true } } },
    orderBy: { id: "desc" },
  });
  if (existing) block(`TDS ${existing.number} is already deducted on this bill; reverse it first to deduct again`, 409);

  // Section: the one asked for, else the party-master section.
  const masterMatches = party.tdsSection ? T.matchSections(party.tdsSection, sections) : [];
  const activeMatches = masterMatches.filter((s) => s.isActive);
  const picked: TdsSection | null = input.sectionId
    ? sections.find((s) => s.id === input.sectionId) ?? null
    : party.tdsApplicable && activeMatches.length ? activeMatches[0] : null;
  const section = picked;
  if (input.sectionId) {
    if (!picked) block("The chosen TDS section does not exist", 404);
    else if (!picked.isActive) block(`Section ${picked.code} is inactive in the section master`);
  } else if (picked && activeMatches.length > 1) {
    warnings.push(`The party-master section ${party.tdsSection} matches ${activeMatches.map((s) => s.code).join(" and ")}: ${picked.code} is picked, check that it fits the nature of payment.`);
  }
  if (!picked && !blockers.some((b) => b.status === 404)) block("Choose the TDS section");
  if (!party.tdsApplicable) warnings.push("The party is not marked TDS applicable in the party master.");
  else if (party.tdsSection && !activeMatches.length) warnings.push(`The party-master section ${party.tdsSection} has no active section in the TDS section master.`);
  if (picked && party.tdsApplicable && party.tdsSection && !masterMatches.some((s) => s.id === picked.id)) {
    warnings.push(`Section ${picked.code} differs from the party-master section ${party.tdsSection}.`);
  }

  // PAN and deductee type.
  const pan = T.resolvePan(party.panNo, party.gstin);
  if (pan.invalid) warnings.push(`The party-master PAN "${pan.invalid}" is not a valid PAN${pan.pan ? "; the PAN inside the GSTIN is used" : ""}.`);
  if (pan.source === "GSTIN") warnings.push(`No PAN in the party master: ${pan.pan} is taken from the GSTIN. Add it to the party master.`);
  if (!pan.pan) warnings.push("The party has no valid PAN: TDS at the higher no-PAN rate (s.206AA).");
  else if (input.panInoperative) warnings.push("PAN marked inoperative: TDS at the higher no-PAN rate (s.206AA).");
  const hasPan = !!pan.pan && !input.panInoperative;
  const deducteeType: TdsDeducteeType = (pan.pan ? T.deducteeTypeFromPan(pan.pan) : null) ?? input.deducteeType ?? "OTHER";

  // Rate.
  let rateValue = 0;
  let normal = 0;
  let basis: T.RateBasis = deducteeType === "INDIVIDUAL" || deducteeType === "HUF" ? "INDIVIDUAL" : "OTHERS";
  if (section) {
    const rates = sectionRates(section);
    normal = T.normalRate(rates, deducteeType);
    const r = T.rateFor(rates, deducteeType, hasPan);
    rateValue = r.rate;
    basis = r.basis;
    if (input.lowerRate !== null) {
      if (!hasPan) block("A lower-deduction certificate (s.197) needs a valid, operative PAN");
      else if (input.lowerRate > normal) block(`The certificate rate ${input.lowerRate}% cannot be above the normal rate ${normal}%`);
      else { rateValue = input.lowerRate; basis = "LOWER_CERT"; }
    }
  }

  // Date of deduction.
  const date = input.date ?? billDay;
  if (date < billDay) block(`The deduction date cannot be before the bill date (${billDay})`);
  if (date > today) block("The deduction date cannot be in the future");
  if (date > billDay) {
    warnings.push("TDS is due when the bill is credited: deducting after the bill date can attract interest at 1% per month or part of a month (s.201(1A)(i)).");
  }

  // Thresholds.
  let ctx: ThresholdContext | null = null;
  let thr: T.ThresholdResult | null = null;
  let method: T.ThresholdMethod = "AGGREGATE";
  let computedBase = 0;
  let reason = "";
  if (section) {
    const rates = sectionRates(section);
    method = T.thresholdMethod(rates);
    ctx = await thresholdContext(db, bill, taxable, section, sections, party);
    const res = T.applyThresholds({
      thisBase: taxable, priorCredits: ctx.priorCredits, alreadyTaxed: ctx.alreadyTaxed,
      laterCredits: ctx.laterCredits, laterShortfall: ctx.laterShortfall,
      thresholdSingle: rates.thresholdSingle, thresholdAnnual: rates.thresholdAnnual, method,
      ignoreThreshold: input.ignoreThreshold,
    });
    thr = res;
    computedBase = res.base;
    reason = res.reason;
    if (ctx.coveredByLater > 0 && computedBase > 0) {
      const covered = Math.min(ctx.coveredByLater, computedBase);
      computedBase = r2(computedBase - covered);
      reason = `${reason} ${inr(covered)} of it was already taxed as catch-up on a later bill.`;
    }
    // Over the annual limit only because of bills dated after this one (entered out of order).
    const annual = rates.thresholdAnnual;
    const single = rates.thresholdSingle;
    if (method === "AGGREGATE" && computedBase > 0 && annual != null && annual > 0 && res.aggregate <= annual && res.yearTotal > annual
      && !(single != null && single > 0 && taxable > single)) {
      let running = res.aggregate;
      const crossing = ctx.laterBills.find((b) => (running = r2(running + b.taxable)) > annual);
      warnings.push(crossing
        ? `Only the bills dated after this one take the year total over ${inr(annual)}, from ${crossing.number} of ${crossing.date}: TDS on this bill falls due on that date${crossing.deducted ? "" : "; deduct it here or leave it to the catch-up when TDS is deducted on that bill"}.`
        : `Only credits dated after this bill take the year total over ${inr(annual)}: TDS on this bill falls due when the limit is crossed.`);
    }
    if (method === "EXCESS" && ctx.laterShortfall > 0 && computedBase > 0) {
      warnings.push(`This bill was entered after later-dated bills of the year were deducted: ${inr(ctx.laterShortfall)} of the excess over the limit was not taxed on them and is taxed here.`);
    }
  }
  let base = computedBase;
  const baseOverridden = input.baseAmount !== null && section !== null;
  if (baseOverridden && input.baseAmount !== null) {
    if (computedBase <= 0) block("No TDS is due on this bill under the threshold rules; choose to deduct even below the threshold first");
    else if (input.baseAmount > computedBase + 0.005) block(`The base cannot be more than ${inr(computedBase)}`);
    else base = input.baseAmount;
  }
  const tds = T.tdsAmountOf(base, rateValue);
  if (section) {
    if (base <= 0) block(reason || "No TDS is due on this bill");
    else if (tds <= 0) block("The TDS amount rounds to zero");
    else if (tds > outstanding + 0.005 && bill.status !== "PAID") block(`TDS ${inr(tds)} is more than the bill's outstanding ${inr(outstanding)}`);
  }

  // TDS already deducted on advances to this party (cannot be matched to the bill automatically).
  const advances = await db.partyAdvance.findMany({
    where: { partyId: party.id, direction: "PAID", status: { not: "CANCELLED" }, tdsAmount: { gt: 0 } },
    select: { tdsAmount: true },
  });
  const advanceTds = { count: advances.length, amount: r2(advances.reduce((s, a) => s + n(a.tdsAmount), 0)) };
  if (advanceTds.count) {
    warnings.push(`TDS of ${inr(advanceTds.amount)} was deducted on ${advanceTds.count} advance(s) to this party: if this bill is adjusted against them, lower the base by the part already taxed.`);
  }

  const fy = T.financialYearOf(date);
  const quarter = T.quarterOf(date);
  return {
    bill: {
      id: bill.id, number: bill.number, date: billDay, status: bill.status,
      subtotal: n(bill.subtotal), gstTotal: n(bill.gstTotal), total: n(bill.total),
      amountPaid: n(bill.amountPaid), amountReturned: n(bill.amountReturned), tdsAmount: n(bill.tdsAmount),
      outstanding, taxable, returnsSubtotal,
    },
    party: {
      id: party.id, code: party.code, name: party.name, pan: pan.pan, panSource: pan.source, panInvalid: pan.invalid,
      gstin: party.gstin, tdsApplicable: party.tdsApplicable, tdsSection: party.tdsSection,
    },
    sections: sections.filter((s) => s.isActive || s.id === section?.id).map(sectionBrief),
    section: section ? sectionBrief(section) : null,
    candidates: activeMatches.map((s) => s.code),
    deducteeType,
    deducteeTypeLabel: T.DEDUCTEE_TYPE_LABELS[deducteeType],
    hasPan,
    rate: rateValue,
    normalRate: normal,
    rateBasis: basis,
    rateBasisLabel: T.RATE_BASIS_LABELS[basis],
    date,
    financialYear: fy,
    quarter,
    dueDate: T.istDay(T.depositDueDate(date)),
    creditFinancialYear: ctx?.financialYear ?? T.financialYearOf(bill.date),
    method,
    thresholdSingle: section ? sectionRates(section).thresholdSingle : null,
    thresholdAnnual: section ? sectionRates(section).thresholdAnnual : null,
    thisBase: taxable,
    priorCredits: ctx?.priorCredits ?? 0,
    alreadyTaxed: ctx?.alreadyTaxed ?? 0,
    laterCredits: ctx?.laterCredits ?? 0,
    coveredByLater: ctx?.coveredByLater ?? 0,
    aggregate: thr?.aggregate ?? taxable,
    yearTotal: thr?.yearTotal ?? taxable,
    computedBase,
    base,
    baseOverridden,
    catchUp: thr ? r2(Math.max(0, base - taxable)) : 0,
    applies: base > 0 && tds > 0,
    amount: tds,
    reason,
    priorBills: ctx?.priorBills ?? [],
    laterBills: ctx?.laterBills ?? [],
    otherDeductions: ctx?.otherDeductions ?? [],
    advanceTds,
    existing: existing ? {
      id: existing.id, number: existing.number, amount: n(existing.amount), status: existing.status,
      sectionCode: existing.section.code, challanNo: existing.challan?.number ?? null,
    } : null,
    blockers,
    warnings,
    canDeduct: blockers.length === 0,
  };
}
export type TdsQuote = Awaited<ReturnType<typeof computeQuote>>;

export async function vendorBillTdsQuote(billId: number, input: TdsQuoteInput = EMPTY_QUOTE_INPUT, now: Date = new Date()): Promise<TdsQuote> {
  return computeQuote(prisma, billId, input, now);
}

/** Deduct TDS on a posted vendor bill (journal, settlement Payment, register row) in one transaction. */
export async function deductOnVendorBill(billId: number, body: unknown, user: SessionUser) {
  const raw = (body ?? {}) as Record<string, unknown>;
  const v = parseBody(deductSchema, { input: raw.input ?? raw, notes: raw.notes, expectedAmount: raw.expectedAmount });
  return prisma.$transaction(async (tx) => {
    const q = await computeQuote(tx, billId, v.input);
    const first = q.blockers[0];
    if (first) throw new HttpError(first.message, first.status);
    if (v.expectedAmount !== undefined && Math.abs(v.expectedAmount - q.amount) > 0.005) {
      throw new HttpError(`The TDS amount is now ${inr(q.amount)}, not ${inr(v.expectedAmount)}: review the figures and try again`, 409);
    }
    const section = q.section;
    if (!section) throw new HttpError("Choose the TDS section", 422);
    const bill = await tx.vendorBill.findUnique({ where: { id: billId } });
    if (!bill || !OPEN_VENDOR_BILL_STATUSES.includes(bill.status)) throw new HttpError("Only open posted bills can have TDS deducted", 409);

    const amount = q.amount;
    const number = await nextNumber("TDS", tx);
    const lock = await tx.vendorBill.updateMany({
      where: { id: bill.id, status: bill.status, amountPaid: bill.amountPaid, amountReturned: bill.amountReturned, tdsAmount: bill.tdsAmount },
      data: { amountPaid: r2(n(bill.amountPaid) + amount), tdsAmount: r2(n(bill.tdsAmount) + amount) },
    });
    if (lock.count !== 1) throw new HttpError("Vendor bill changed concurrently; refresh and retry", 409);

    const date = dayDate(q.date);
    const payment = await tx.payment.create({
      data: {
        number: await nextNumber("PAY", tx),
        date, direction: "PAYMENT", partyId: bill.partyId, vendorBillId: bill.id, amount, mode: TDS_MODE,
        reference: number,
        notes: `TDS u/s ${section.code} on vendor bill ${bill.number}`,
      },
    });
    await ensureAccounts([ACC.TdsPayable], tx);
    const journal = await postJournal(date, `TDS ${number} u/s ${section.code} on vendor bill ${bill.number} (${q.party.name})`, [
      { accountCode: ACC.Creditors, debit: amount, notes: q.party.name },
      { accountCode: ACC.TdsPayable, credit: amount, notes: `${section.code} ${number}` },
    ], tx);
    await recalcVendorBillStatus(bill.id, tx);
    const created = await tx.tdsDeduction.create({
      data: {
        number, date, partyId: bill.partyId, sectionId: section.id,
        refType: "VENDOR_BILL", refId: bill.id, refNo: bill.number,
        baseAmount: q.base, rate: q.rate, amount,
        panNo: q.party.pan,
        deducteeType: q.deducteeType,
        lowerDeductionCertNo: q.rateBasis === "LOWER_CERT" ? v.input.lowerDeductionCertNo : null,
        financialYear: q.financialYear, quarter: q.quarter,
        status: "PENDING_DEPOSIT", journalEntryId: journal.id, paymentId: payment.id,
        notes: noteWith(v.notes, `${v.input.panInoperative ? "PAN inoperative. " : ""}Rate ${q.rate}% — ${T.RATE_BASIS_LABELS[q.rateBasis]}. ${q.reason}`.trim()),
        createdById: user.id,
      },
    });
    await audit(user.email, "CREATE", "TdsDeduction", created.id, tx);
    await audit(user.email, "TDS", "VendorBill", bill.id, tx);
    return { id: created.id, number, amount, base: q.base, rate: q.rate, paymentId: payment.id, journalEntryId: journal.id, dueDate: q.dueDate };
  });
}

const advanceDeductSchema = z.object({
  sectionId: z.union([z.number(), z.string()], { error: "Choose the TDS section" })
    .transform((v) => posInt(v) ?? -1)
    .refine((v) => v > 0, "Choose the TDS section"),
  /** Default: the section rate for the deductee type, or the no-PAN rate (s.206AA). */
  rate: optRate("Rate"),
  /** Gross amount credited (cash + TDS). Default: the cash paid grossed up, cash / (1 − rate / 100). */
  baseAmount: optPositive("Base amount"),
  /** Date of deduction (default: today; not before the advance date). */
  date: optDay("Deduction date"),
  /** s.197 certificate: needed for a rate below the normal section rate. */
  lowerDeductionCertNo: optText(40),
  notes: optText(500),
});

/** Journal narration of a TDS deduction on an advance: starts with advanceJournalKey, so the advance page lists it. */
const advanceTdsNarration = (advanceNo: string, tdsNo: string, code: string, party: string) =>
  `${advanceJournalKey(advanceNo)}TDS ${tdsNo} u/s ${code} deducted (${party})`;

/**
 * Deduct TDS on a supplier advance (journal, settlement Payment, gross-up of the advance and the
 * register row) in one transaction. The cash already paid stays as it is: the supplier is credited
 * with the tax withheld too, so the advance becomes cash + TDS.
 */
export async function deductOnAdvance(advanceId: number, body: unknown, user: SessionUser) {
  const v = parseBody(advanceDeductSchema, body ?? {});
  return prisma.$transaction(async (tx) => {
    const adv = await tx.partyAdvance.findUnique({
      where: { id: advanceId },
      include: { party: { select: { id: true, name: true, panNo: true, gstin: true } } },
    });
    if (!adv) throw new HttpError("Advance not found", 404);
    if (adv.direction !== "PAID") throw new HttpError(`TDS is deducted on supplier advances only: ${adv.number} is a customer advance`, 409);
    if (adv.status === "CANCELLED") throw new HttpError(`Advance ${adv.number} is cancelled`, 409);
    const live = await tx.tdsDeduction.findFirst({
      where: { refType: "ADVANCE", refId: adv.id, status: { not: "CANCELLED" } },
      select: { number: true },
    });
    if (live) throw new HttpError(`TDS ${live.number} is already deducted on advance ${adv.number}; reverse it first to deduct again`, 409);
    const section = await tx.tdsSection.findUnique({ where: { id: v.sectionId } });
    if (!section) throw new HttpError("The chosen TDS section does not exist", 404);
    if (!section.isActive) throw new HttpError(`Section ${section.code} is inactive in the section master`, 422);

    const party = adv.party;
    const pan = T.resolvePan(party.panNo, party.gstin);
    const hasPan = !!pan.pan;
    const deducteeType: TdsDeducteeType = (pan.pan ? T.deducteeTypeFromPan(pan.pan) : null) ?? "OTHER";
    const rates = sectionRates(section);
    const normal = T.normalRate(rates, deducteeType);
    const standard = T.rateFor(rates, deducteeType, hasPan);
    const rateValue = v.rate ?? standard.rate;
    if (!(rateValue > 0) || rateValue >= 100) throw new HttpError("The TDS rate must be more than 0% and less than 100%", 422);
    let basis: T.RateBasis = standard.basis;
    let certNo: string | null = null;
    if (!hasPan && rateValue + 0.0001 < standard.rate) {
      throw new HttpError(`${party.name} has no valid PAN: TDS is deducted at ${standard.rate}% (s.206AA)`, 422);
    }
    if (hasPan && rateValue + 0.0001 < normal) {
      if (!v.lowerDeductionCertNo) {
        throw new HttpError(`Enter the lower-deduction certificate (s.197) number for a rate below the normal ${normal}%`, 422);
      }
      basis = "LOWER_CERT";
      certNo = v.lowerDeductionCertNo;
    }

    const cash = advanceCashAmount(adv);
    if (!(cash > 0)) throw new HttpError(`Advance ${adv.number} has no cash amount to deduct TDS on`, 409);
    const grossUp = r2(cash / (1 - rateValue / 100));
    const base = v.baseAmount ?? grossUp;
    if (base > grossUp + 0.01) {
      throw new HttpError(`The base cannot be more than ${inr(grossUp)}: the ${inr(cash)} paid grossed up for TDS at ${rateValue}%`, 422);
    }
    const amount = r2((base * rateValue) / 100);
    if (!(amount > 0)) throw new HttpError("The TDS amount rounds to zero", 422);

    const advanceDay = T.istDay(adv.date);
    const day = v.date ?? todayISO();
    if (day < advanceDay) throw new HttpError(`The deduction date cannot be before the advance date (${advanceDay})`, 422);
    if (day > todayISO()) throw new HttpError("The deduction date cannot be in the future", 422);
    const date = dayDate(day);
    await assertBooksOpen(date, tx);

    const number = await nextNumber("TDS", tx);
    const payment = await tx.payment.create({
      data: {
        number: await nextNumber("PAY", tx),
        date, direction: "PAYMENT", partyId: adv.partyId, vendorBillId: null, amount, mode: TDS_MODE,
        reference: number,
        notes: `TDS u/s ${section.code} on advance ${adv.number}`,
      },
    });
    await ensureAccounts([ACC.TdsPayable, ACC.SupplierAdvances], tx);
    const journal = await postJournal(date, advanceTdsNarration(adv.number, number, section.code, party.name), [
      { accountCode: ACC.SupplierAdvances, debit: amount, notes: party.name },
      { accountCode: ACC.TdsPayable, credit: amount, notes: `${section.code} ${number}` },
    ], tx);
    await applyAdvanceTdsTx(tx, adv.id, amount);
    const created = await tx.tdsDeduction.create({
      data: {
        number, date, partyId: adv.partyId, sectionId: section.id,
        refType: "ADVANCE", refId: adv.id, refNo: adv.number,
        baseAmount: base, rate: rateValue, amount,
        panNo: pan.pan,
        deducteeType,
        lowerDeductionCertNo: certNo,
        financialYear: T.financialYearOf(date), quarter: T.quarterOf(date),
        status: "PENDING_DEPOSIT", journalEntryId: journal.id, paymentId: payment.id,
        notes: noteWith(v.notes, `Rate ${rateValue}% — ${v.rate !== null && basis !== "LOWER_CERT" && Math.abs(rateValue - standard.rate) > 0.0001 ? `entered (section rate ${standard.rate}%)` : T.RATE_BASIS_LABELS[basis]}. On advance ${adv.number}: cash ${inr(cash)}, base ${inr(base)}.`),
        createdById: user.id,
      },
    });
    const gross = r2(Number(adv.amount) + amount);
    const details = { advance: adv.number, section: section.code, base, rate: rateValue, amount, cash, gross, payment: payment.number, journal: journal.number };
    await audit(user.email, "CREATE", "TdsDeduction", created.id, tx, { userId: user.id, details });
    await audit(user.email, "TDS", "PartyAdvance", adv.id, tx, { userId: user.id, details });

    const warnings: string[] = [];
    if (day > advanceDay) {
      warnings.push("TDS is due when the advance is paid: deducting it later can attract interest at 1% per month or part of a month (s.201(1A)(i)).");
    }
    if (rates.thresholdSingle != null && rates.thresholdSingle > 0 && base <= rates.thresholdSingle) {
      warnings.push(`The base is within the single-payment limit of ${inr(rates.thresholdSingle)} under ${section.code}: TDS is due only once the year's payments to the party cross the annual limit.`);
    }
    if (!hasPan) warnings.push("The party has no valid PAN: TDS at the higher no-PAN rate (s.206AA).");
    // The mirror of the vendor-bill quote's warning about TDS already deducted on advances.
    const taxedBills = await tx.advanceAdjustment.findMany({
      where: { advanceId: adv.id, reversedAt: null, vendorBill: { tdsAmount: { gt: 0 } } },
      select: { vendorBill: { select: { number: true } } },
    });
    const taxedNos = [...new Set(taxedBills.map((x) => x.vendorBill?.number).filter((x): x is string => !!x))];
    if (taxedNos.length) {
      warnings.push(`Advance ${adv.number} is adjusted against vendor bill${taxedNos.length === 1 ? "" : "s"} ${taxedNos.join(", ")} that already carr${taxedNos.length === 1 ? "ies" : "y"} TDS: make sure the same amount is not taxed twice.`);
    }
    return {
      id: created.id, number, amount, base, rate: rateValue, cash, gross,
      paymentId: payment.id, journalEntryId: journal.id, dueDate: T.istDay(T.depositDueDate(date)), warnings,
    };
  });
}

/** Reverse a deduction that is not deposited yet: reversal journal, settlement Payment removed, bill re-opened. */
export async function cancelDeduction(id: number, body: unknown, user: SessionUser) {
  const { reason } = parseBody(reasonSchema, body);
  return prisma.$transaction(async (tx) => {
    const ded = await tx.tdsDeduction.findUnique({ where: { id }, include: { section: { select: { code: true } }, challan: { select: { number: true } } } });
    if (!ded) throw new HttpError("TDS deduction not found", 404);
    if (ded.status === "CANCELLED") throw new HttpError(`TDS ${ded.number} is already reversed`, 409);
    if (ded.status === "DEPOSITED" || ded.challanId) {
      throw new HttpError(`TDS ${ded.number} is deposited${ded.challan ? ` in challan ${ded.challan.number}` : ""}: reverse the challan first`, 409);
    }
    if (ded.refType === "ADVANCE" && ded.refId) {
      // Supplier advance: the advance goes back to its cash part, the settlement Payment goes, and the
      // 1150 / 2240 journal is reversed.
      const claim = await tx.tdsDeduction.updateMany({
        where: { id, status: "PENDING_DEPOSIT", challanId: null },
        data: { status: "CANCELLED", paymentId: null, notes: noteWith(ded.notes, `Reversed on ${todayISO()} by ${user.email}: ${reason}`) },
      });
      if (claim.count !== 1) throw new HttpError("TDS deduction changed concurrently; refresh and retry", 409);
      const amount = n(ded.amount);
      const today = businessDay();
      await assertBooksOpen(today, tx);
      await removeAdvanceTdsTx(tx, ded.refId, amount);
      if (ded.paymentId) await tx.payment.deleteMany({ where: { id: ded.paymentId } });
      await ensureAccounts([ACC.TdsPayable, ACC.SupplierAdvances], tx);
      const advanceNo = ded.refNo ?? `#${ded.refId}`;
      const journal = await postJournal(today, `${advanceJournalKey(advanceNo)}TDS ${ded.number} u/s ${ded.section.code} reversed: ${reason}`, [
        { accountCode: ACC.TdsPayable, debit: amount, notes: ded.number },
        { accountCode: ACC.SupplierAdvances, credit: amount, notes: advanceNo },
      ], tx);
      const details = { advance: advanceNo, amount, reason, journal: journal.number };
      await audit(user.email, "CANCEL", "TdsDeduction", id, tx, { userId: user.id, details });
      await audit(user.email, "TDS_REVERSE", "PartyAdvance", ded.refId, tx, { userId: user.id, details });
      return { id };
    }
    if (ded.refType !== "VENDOR_BILL" || !ded.refId) {
      throw new HttpError(`TDS ${ded.number} belongs to ${ded.refType.toLowerCase().replace(/_/g, " ")} ${ded.refNo ?? ""}: reverse it from that document`.trim(), 409);
    }
    const claim = await tx.tdsDeduction.updateMany({
      where: { id, status: "PENDING_DEPOSIT", challanId: null },
      data: { status: "CANCELLED", paymentId: null, notes: noteWith(ded.notes, `Reversed on ${todayISO()} by ${user.email}: ${reason}`) },
    });
    if (claim.count !== 1) throw new HttpError("TDS deduction changed concurrently; refresh and retry", 409);

    const bill = await tx.vendorBill.findUnique({ where: { id: ded.refId } });
    if (!bill) throw new HttpError("The vendor bill of this deduction no longer exists", 409);
    const amount = n(ded.amount);
    if (n(bill.amountPaid) + 0.005 < amount || n(bill.tdsAmount) + 0.005 < amount) {
      throw new HttpError(`Vendor bill ${bill.number} no longer carries this TDS in its paid amount; check the bill`, 409);
    }
    const lock = await tx.vendorBill.updateMany({
      where: { id: bill.id, status: bill.status, amountPaid: bill.amountPaid, amountReturned: bill.amountReturned, tdsAmount: bill.tdsAmount },
      data: { amountPaid: r2(Math.max(0, n(bill.amountPaid) - amount)), tdsAmount: r2(Math.max(0, n(bill.tdsAmount) - amount)) },
    });
    if (lock.count !== 1) throw new HttpError("Vendor bill changed concurrently; refresh and retry", 409);
    if (ded.paymentId) await tx.payment.deleteMany({ where: { id: ded.paymentId } });
    await ensureAccounts([ACC.TdsPayable], tx);
    await postJournal(businessDay(), `Reversal of TDS ${ded.number} u/s ${ded.section.code} on vendor bill ${bill.number}: ${reason}`, [
      { accountCode: ACC.TdsPayable, debit: amount, notes: ded.number },
      { accountCode: ACC.Creditors, credit: amount },
    ], tx);
    await recalcVendorBillStatus(bill.id, tx);
    await audit(user.email, "CANCEL", "TdsDeduction", id, tx);
    await audit(user.email, "TDS_REVERSE", "VendorBill", bill.id, tx);
    return { id };
  });
}

const deductionUpdateSchema = z.object({
  certificateNo: patchText(40),
  notes: patchText(1000),
});

/**
 * Form 16A certificate number and notes of a deduction. A Form 16A is generated on TRACES from the
 * filed 26Q, so its number can only be recorded once the tax is deposited.
 */
export async function updateDeduction(id: number, body: unknown, user: SessionUser) {
  const v = parseBody(deductionUpdateSchema, body);
  return prisma.$transaction(async (tx) => {
    const ded = await tx.tdsDeduction.findUnique({ where: { id }, select: { id: true, status: true, number: true } });
    if (!ded) throw new HttpError("TDS deduction not found", 404);
    if (ded.status === "CANCELLED") throw new HttpError(`TDS ${ded.number} is reversed and cannot be edited`, 409);
    if (v.certificateNo && ded.status !== "DEPOSITED") {
      throw new HttpError(`TDS ${ded.number} is not deposited yet: record the challan before the Form 16A number`, 409);
    }
    const data: Prisma.TdsDeductionUpdateInput = {};
    if (v.certificateNo !== undefined) data.certificateNo = v.certificateNo;
    if (v.notes !== undefined) data.notes = v.notes;
    await tx.tdsDeduction.update({ where: { id }, data });
    await audit(user.email, "UPDATE", "TdsDeduction", id, tx);
    return { id };
  });
}

/* ───────────────────────── register and reports ───────────────────────── */

export type TdsFilters = {
  fy: string;
  quarter: number | null;
  sectionId: number | null;
  partyId: number | null;
  /** null = every status except CANCELLED; "ALL" = every status. */
  status: TdsDeductionStatus | "ALL" | null;
};

/** Filters from URL / query parameters: fy (2026-27), quarter (1-4), section (id), party (id), status. */
export function parseTdsFilters(sp: Record<string, string | string[] | undefined> | URLSearchParams, now: Date = new Date()): TdsFilters {
  const get = (k: string): string => {
    if (sp instanceof URLSearchParams) return sp.get(k) ?? "";
    const v = sp[k];
    return (Array.isArray(v) ? v[0] : v) ?? "";
  };
  const fyRaw = get("fy").trim();
  const quarter = Number(get("quarter"));
  const status = get("status").trim().toUpperCase();
  return {
    fy: T.isFinancialYear(fyRaw) ? fyRaw : T.financialYearOf(now),
    quarter: [1, 2, 3, 4].includes(quarter) ? quarter : null,
    sectionId: posInt(get("section")),
    partyId: posInt(get("party")),
    status: status === "ALL" ? "ALL" : (DEDUCTION_STATUS_VALUES as readonly string[]).includes(status) ? (status as TdsDeductionStatus) : null,
  };
}

function deductionWhere(f: TdsFilters): Prisma.TdsDeductionWhereInput {
  return {
    financialYear: f.fy,
    ...(f.quarter ? { quarter: f.quarter } : {}),
    ...(f.sectionId ? { sectionId: f.sectionId } : {}),
    ...(f.partyId ? { partyId: f.partyId } : {}),
    ...(f.status === "ALL" ? {} : f.status ? { status: f.status } : { status: { not: "CANCELLED" } }),
  };
}

const REF_HREF: Partial<Record<string, string>> = { VENDOR_BILL: "/vendor-bills/", ADVANCE: "/advances/" };

const registerInclude = {
  party: { select: { id: true, code: true, name: true, panNo: true, gstin: true } },
  section: { select: { id: true, code: true, name: true, rateIndividual: true, rateOthers: true, rateNoPan: true } },
  challan: { select: { id: true, number: true, depositDate: true, bsrCode: true, challanSerialNo: true, cin: true } },
} satisfies Prisma.TdsDeductionInclude;
type RegisterRecord = Prisma.TdsDeductionGetPayload<{ include: typeof registerInclude }>;

function registerRow(d: RegisterRecord, now: Date) {
  const day = T.istDay(d.date);
  const pending = d.status === "PENDING_DEPOSIT";
  const amount = n(d.amount);
  const rates: T.TdsSectionRates = {
    code: d.section.code, rateIndividual: n(d.section.rateIndividual), rateOthers: n(d.section.rateOthers), rateNoPan: n(d.section.rateNoPan),
    thresholdSingle: null, thresholdAnnual: null,
  };
  const interest = d.status === "CANCELLED" ? 0
    : T.lateDepositInterest(amount, d.date, d.challan ? d.challan.depositDate : now);
  return {
    id: d.id,
    number: d.number,
    date: day,
    partyId: d.party.id,
    partyCode: d.party.code,
    partyName: d.party.name,
    panNo: d.panNo,
    deducteeType: d.deducteeType,
    deducteeTypeLabel: T.DEDUCTEE_TYPE_LABELS[d.deducteeType],
    sectionId: d.section.id,
    sectionCode: d.section.code,
    sectionName: d.section.name,
    refType: d.refType,
    refId: d.refId,
    refNo: d.refNo,
    refHref: d.refId && REF_HREF[d.refType] ? `${REF_HREF[d.refType]}${d.refId}` : null,
    baseAmount: n(d.baseAmount),
    rate: n(d.rate),
    amount,
    financialYear: d.financialYear,
    quarter: d.quarter,
    status: d.status,
    dueDate: T.istDay(T.depositDueDate(d.date)),
    overdue: pending && T.isDepositOverdue(d.date, now),
    interest,
    challanId: d.challan?.id ?? null,
    challanNo: d.challan?.number ?? null,
    challanDate: d.challan ? T.istDay(d.challan.depositDate) : null,
    bsrCode: d.challan?.bsrCode ?? null,
    challanSerialNo: d.challan?.challanSerialNo ?? null,
    lowerDeductionCertNo: d.lowerDeductionCertNo,
    /** Deducted at the higher no-PAN rate: no valid PAN or an inoperative PAN (s.206AA). */
    higherRate: T.isHigherRateDeduction({ rate: n(d.rate), panNo: d.panNo, lowerDeductionCertNo: d.lowerDeductionCertNo, deducteeType: d.deducteeType }, rates),
    /** ITNS 281 tax applicable code the deposit goes under: 0020 company, 0021 non-company deductees. */
    majorHead: T.challanMajorHead(d.deducteeType),
    certificateNo: d.certificateNo,
    notes: d.notes,
  };
}
export type TdsRegisterRow = ReturnType<typeof registerRow>;

export async function registerRows(f: TdsFilters, now: Date = new Date(), db: DbClient = prisma): Promise<TdsRegisterRow[]> {
  const rows = await db.tdsDeduction.findMany({ where: deductionWhere(f), include: registerInclude, orderBy: [{ date: "desc" }, { id: "desc" }] });
  return rows.map((r) => registerRow(r, now));
}

export async function getDeduction(id: number, now: Date = new Date()) {
  const d = await prisma.tdsDeduction.findUnique({ where: { id }, include: registerInclude });
  if (!d) throw new HttpError("TDS deduction not found", 404);
  return registerRow(d, now);
}

/** TDS rows of one vendor bill (newest first) for the bill page. */
export async function vendorBillDeductions(billId: number, now: Date = new Date()): Promise<TdsRegisterRow[]> {
  const rows = await prisma.tdsDeduction.findMany({
    where: { refType: "VENDOR_BILL", refId: billId }, include: registerInclude, orderBy: { id: "desc" },
  });
  return rows.map((r) => registerRow(r, now));
}

export type TdsSectionSummaryRow = {
  sectionId: number; sectionCode: string; sectionName: string; count: number;
  baseAmount: number; amount: number; pending: number; deposited: number; overdue: number; interest: number;
};

export function sectionSummary(rows: TdsRegisterRow[]): TdsSectionSummaryRow[] {
  const by = new Map<number, TdsSectionSummaryRow>();
  for (const r of rows) {
    if (r.status === "CANCELLED") continue;
    const s = by.get(r.sectionId) ?? {
      sectionId: r.sectionId, sectionCode: r.sectionCode, sectionName: r.sectionName, count: 0,
      baseAmount: 0, amount: 0, pending: 0, deposited: 0, overdue: 0, interest: 0,
    };
    s.count += 1;
    s.baseAmount = r2(s.baseAmount + r.baseAmount);
    s.amount = r2(s.amount + r.amount);
    if (r.status === "PENDING_DEPOSIT") s.pending = r2(s.pending + r.amount);
    if (r.status === "DEPOSITED") s.deposited = r2(s.deposited + r.amount);
    if (r.overdue) s.overdue = r2(s.overdue + r.amount);
    s.interest = r2(s.interest + r.interest);
    by.set(r.sectionId, s);
  }
  return [...by.values()].sort((a, b) => a.sectionCode.localeCompare(b.sectionCode));
}

/** Pending deposits (every year), oldest first, with due date and interest accrued to `asOf`. */
export async function pendingDeposits(now: Date = new Date(), db: DbClient = prisma): Promise<TdsRegisterRow[]> {
  const rows = await db.tdsDeduction.findMany({
    where: { status: "PENDING_DEPOSIT", challanId: null }, include: registerInclude, orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  return rows.map((r) => registerRow(r, now));
}

/** Ledger balances of TDS Payable / Receivable against the register. */
export async function glCheck(db: DbClient = prisma) {
  const bal = async (code: string) => {
    const s = await db.journalLine.aggregate({
      where: { account: { code }, journalEntry: { status: "POSTED" } },
      _sum: { debit: true, credit: true },
    });
    return { debit: n(s._sum.debit), credit: n(s._sum.credit) };
  };
  const [payable, receivable, pending, receivables] = await Promise.all([
    bal(ACC.TdsPayable),
    bal(ACC.TdsReceivable),
    db.tdsDeduction.aggregate({ where: { status: "PENDING_DEPOSIT" }, _sum: { amount: true }, _count: { _all: true } }),
    db.tdsReceivable.aggregate({ _sum: { amount: true }, _count: { _all: true } }),
  ]);
  const payableBalance = r2(payable.credit - payable.debit);
  const receivableBalance = r2(receivable.debit - receivable.credit);
  const pendingAmount = r2(n(pending._sum.amount));
  const receivableAmount = r2(n(receivables._sum.amount));
  return {
    payable: { ledger: payableBalance, register: pendingAmount, count: pending._count._all, difference: r2(payableBalance - pendingAmount) },
    receivable: { ledger: receivableBalance, register: receivableAmount, count: receivables._count._all, difference: r2(receivableBalance - receivableAmount) },
  };
}

/** Dashboard figures: this quarter, pending, overdue, receivable. */
export async function tdsKpis(now: Date = new Date(), db: DbClient = prisma) {
  const fy = T.financialYearOf(now);
  const quarter = T.quarterOf(now);
  const [quarterRows, pending, receivables] = await Promise.all([
    db.tdsDeduction.findMany({ where: { financialYear: fy, quarter, status: { not: "CANCELLED" } }, select: { amount: true, status: true } }),
    db.tdsDeduction.findMany({ where: { status: "PENDING_DEPOSIT" }, select: { amount: true, date: true } }),
    db.tdsReceivable.findMany({ where: { financialYear: fy }, select: { amount: true, certificateStatus: true } }),
  ]);
  const overdue = pending.filter((p) => T.isDepositOverdue(p.date, now));
  return {
    financialYear: fy,
    quarter,
    quarterLabel: T.quarterLabel(quarter),
    deductedThisQuarter: r2(quarterRows.reduce((s, r) => s + n(r.amount), 0)),
    deductedThisQuarterCount: quarterRows.length,
    depositedThisQuarter: r2(quarterRows.filter((r) => r.status === "DEPOSITED").reduce((s, r) => s + n(r.amount), 0)),
    pendingDeposit: r2(pending.reduce((s, r) => s + n(r.amount), 0)),
    pendingCount: pending.length,
    overdue: r2(overdue.reduce((s, r) => s + n(r.amount), 0)),
    overdueCount: overdue.length,
    overdueInterest: r2(overdue.reduce((s, r) => s + T.lateDepositInterest(n(r.amount), r.date, now), 0)),
    receivableThisYear: r2(receivables.reduce((s, r) => s + n(r.amount), 0)),
    receivableCount: receivables.length,
    form16aPending: receivables.filter((r) => r.certificateStatus === "PENDING").length,
    form16aPendingAmount: r2(receivables.filter((r) => r.certificateStatus === "PENDING").reduce((s, r) => s + n(r.amount), 0)),
  };
}

/** Filter choices: sections and the parties that have TDS rows or are TDS applicable. */
export async function tdsFilterOptions(db: DbClient = prisma) {
  const [sections, parties] = await Promise.all([
    db.tdsSection.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true, isActive: true } }),
    db.party.findMany({
      where: { OR: [{ tdsApplicable: true }, { tdsDeductions: { some: {} } }, { tdsReceivables: { some: {} } }] },
      orderBy: { name: "asc" },
      select: { id: true, code: true, name: true, type: true },
    }),
  ]);
  return { sections, parties };
}

/* ───────────────────────── challans ───────────────────────── */

const challanCreateSchema = z.object({
  deductionIds: z.array(idSchema, { error: "Pick the deductions to deposit" })
    .min(1, "Pick at least one deduction").max(500, "At most 500 deductions per challan"),
  depositDate: day("Deposit date"),
  bsrCode: reqText(7, "BSR code").refine((v) => T.BSR_REGEX.test(v), "BSR code must be 7 digits"),
  challanSerialNo: reqText(5, "Challan serial number").refine((v) => T.CHALLAN_SERIAL_REGEX.test(v), "Challan serial number must be 5 digits"),
  cin: optText(20).refine((v) => v === null || /^\d{20}$/.test(v), "CIN must be 20 digits"),
  /** Tax paid on the challan: must equal the selected deductions' total. */
  taxAmount: amount("Tax amount"),
  interest: optMoney("Interest"),
  lateFee: optMoney("Late fee"),
  accountCode: optText(20),
  notes: optText(500),
});

const challanUpdateSchema = z.object({
  bsrCode: reqText(7, "BSR code").refine((v) => T.BSR_REGEX.test(v), "BSR code must be 7 digits").optional(),
  challanSerialNo: reqText(5, "Challan serial number").refine((v) => T.CHALLAN_SERIAL_REGEX.test(v), "Challan serial number must be 5 digits").optional(),
  cin: patchText(20).refine((v) => v === undefined || v === null || /^\d{20}$/.test(v), "CIN must be 20 digits"),
  notes: patchText(500),
});

/** Bank and cash ledgers a challan can be paid from. */
export async function depositAccounts(db: DbClient = prisma) {
  const accounts = await db.account.findMany({
    where: { type: "ASSET", isActive: true, isGroup: false },
    orderBy: { code: "asc" },
    select: { code: true, name: true, isBank: true, isCash: true },
  });
  return accounts.filter((a) => a.isBank || a.isCash || a.code === ACC.Bank || a.code === ACC.Cash || /bank|cash/i.test(a.name)).map(({ code, name }) => ({ code, name }));
}

async function assertDepositAccount(db: DbClient, code: string) {
  const a = await db.account.findUnique({ where: { code } });
  if (!a) throw new HttpError(`Account ${code} does not exist`, 422);
  if (a.type !== "ASSET" || a.isGroup || !a.isActive || !(a.isBank || a.isCash || a.code === ACC.Bank || a.code === ACC.Cash || /bank|cash/i.test(a.name))) {
    throw new HttpError(`Account ${a.code} ${a.name} is not an active bank or cash ledger`, 422);
  }
  return a;
}

export async function createChallan(body: unknown, user: SessionUser) {
  const v = parseBody(challanCreateSchema, body);
  const ids = v.deductionIds;
  if (new Set(ids).size !== ids.length) throw new HttpError("A deduction is listed twice", 422);
  if (v.depositDate > todayISO()) throw new HttpError("The deposit date cannot be in the future", 422);
  const depositDate = dayDate(v.depositDate);
  const cin = T.buildCin(v.bsrCode, depositDate, v.challanSerialNo);
  if (v.cin && v.cin !== cin) throw new HttpError(`CIN ${v.cin} does not match the BSR code, deposit date and serial number (${cin})`, 422);
  const interest = v.interest ?? 0;
  const lateFee = v.lateFee ?? 0;
  const accountCode = v.accountCode ?? ACC.Bank;

  return prisma.$transaction(async (tx) => {
    const account = await assertDepositAccount(tx, accountCode);
    const deds = await tx.tdsDeduction.findMany({ where: { id: { in: ids } }, include: { section: true } });
    if (deds.length !== ids.length) throw new HttpError("Some of the deductions were not found", 404);
    for (const d of deds) {
      if (d.status !== "PENDING_DEPOSIT" || d.challanId) {
        throw new HttpError(`TDS ${d.number} is ${d.status === "CANCELLED" ? "reversed" : "already deposited"}`, 409);
      }
      if (T.istDay(d.date) > v.depositDate) throw new HttpError(`The deposit date is before the date of deduction of TDS ${d.number}`, 422);
    }
    const sectionIds = new Set(deds.map((d) => d.sectionId));
    if (sectionIds.size > 1) throw new HttpError("One challan pays one section: pick deductions of a single section", 422);
    const periods = new Set(deds.map((d) => `${d.financialYear}|${d.quarter}`));
    if (periods.size > 1) throw new HttpError("One challan belongs to one quarter: pick deductions of a single quarter", 422);
    const heads = new Set(deds.map((d) => T.challanMajorHead(d.deducteeType)));
    if (heads.size > 1) {
      throw new HttpError("One challan pays either company deductees (major head 0020) or non-company deductees (0021): deposit them on separate challans", 422);
    }
    const section = deds[0].section;
    const majorHead = T.challanMajorHead(deds[0].deducteeType);
    const tax = r2(deds.reduce((s, d) => s + n(d.amount), 0));
    if (Math.abs(v.taxAmount - tax) > 0.01) {
      throw new HttpError(`The tax amount ${inr(v.taxAmount)} must equal the selected deductions' total ${inr(tax)}`, 422);
    }
    const duplicate = await tx.tdsChallan.findFirst({
      where: { bsrCode: v.bsrCode, challanSerialNo: v.challanSerialNo, depositDate },
      select: { number: true },
    });
    if (duplicate) throw new HttpError(`Challan ${duplicate.number} already has this BSR code, date and serial number`, 409);

    const total = r2(tax + interest + lateFee);
    const number = await nextNumber("TDSC", tx);
    const challan = await tx.tdsChallan.create({
      data: {
        number, depositDate, bsrCode: v.bsrCode, challanSerialNo: v.challanSerialNo, cin,
        sectionId: section.id, financialYear: deds[0].financialYear, quarter: deds[0].quarter,
        taxAmount: tax, interest, lateFee, totalAmount: total, accountCode: account.code,
        notes: v.notes, createdById: user.id,
      },
    });
    const claim = await tx.tdsDeduction.updateMany({
      where: { id: { in: ids }, status: "PENDING_DEPOSIT", challanId: null },
      data: { status: "DEPOSITED", challanId: challan.id },
    });
    if (claim.count !== ids.length) throw new HttpError("Some deductions changed concurrently; refresh and retry", 409);
    await ensureAccounts([ACC.TdsPayable, ACC.TdsInterest], tx);
    const journal = await postJournal(depositDate, `TDS challan ${number} u/s ${section.code} ${T.quarterLabel(deds[0].quarter)} ${deds[0].financialYear} (${T.MAJOR_HEAD_LABELS[majorHead]}, BSR ${v.bsrCode}, serial ${v.challanSerialNo})`, [
      { accountCode: ACC.TdsPayable, debit: tax, notes: `${deds.length} deduction(s)` },
      { accountCode: ACC.TdsInterest, debit: r2(interest + lateFee), notes: interest && lateFee ? "Interest and late fee" : interest ? "Interest" : "Late fee" },
      { accountCode: account.code, credit: total, notes: `Challan ${number}` },
    ], tx);
    await tx.tdsChallan.update({ where: { id: challan.id }, data: { journalEntryId: journal.id } });
    await audit(user.email, "CREATE", "TdsChallan", challan.id, tx);
    const suggested = deds.reduce((s, d) => s + T.lateDepositInterest(n(d.amount), d.date, depositDate), 0);
    const warnings = suggested > interest + 0.5
      ? [`Interest for late deposit works out to about ${inr(suggested)} (1.5% per month or part of a month); ${inr(interest)} was entered.`]
      : [];
    return { id: challan.id, number, majorHead, taxAmount: tax, totalAmount: total, journalEntryId: journal.id, warnings };
  });
}

export async function updateChallan(id: number, body: unknown, user: SessionUser) {
  const v = parseBody(challanUpdateSchema, body);
  return prisma.$transaction(async (tx) => {
    const c = await tx.tdsChallan.findUnique({ where: { id } });
    if (!c) throw new HttpError("TDS challan not found", 404);
    const bsr = v.bsrCode ?? c.bsrCode ?? "";
    const serial = v.challanSerialNo ?? c.challanSerialNo ?? "";
    const data: Prisma.TdsChallanUpdateInput = {};
    if (v.bsrCode !== undefined) data.bsrCode = v.bsrCode;
    if (v.challanSerialNo !== undefined) data.challanSerialNo = v.challanSerialNo;
    if (bsr && serial) {
      const cin = T.buildCin(bsr, c.depositDate, serial);
      if (v.cin && v.cin !== cin) throw new HttpError(`CIN ${v.cin} does not match the BSR code, deposit date and serial number (${cin})`, 422);
      data.cin = cin;
      const duplicate = await tx.tdsChallan.findFirst({
        where: { id: { not: id }, bsrCode: bsr, challanSerialNo: serial, depositDate: c.depositDate }, select: { number: true },
      });
      if (duplicate) throw new HttpError(`Challan ${duplicate.number} already has this BSR code, date and serial number`, 409);
    } else if (v.cin !== undefined) {
      data.cin = v.cin;
    }
    if (v.notes !== undefined) data.notes = v.notes;
    await tx.tdsChallan.update({ where: { id }, data });
    await audit(user.email, "UPDATE", "TdsChallan", id, tx);
    return { id };
  });
}

/** Undo a challan entered by mistake: reversal journal, its deductions back to pending deposit. */
export async function reverseChallan(id: number, body: unknown, user: SessionUser) {
  const { reason } = parseBody(reasonSchema, body);
  return prisma.$transaction(async (tx) => {
    const c = await tx.tdsChallan.findUnique({ where: { id }, include: { section: { select: { code: true } } } });
    if (!c) throw new HttpError("TDS challan not found", 404);
    const certified = await tx.tdsDeduction.count({ where: { challanId: id, certificateNo: { not: null } } });
    if (certified) {
      throw new HttpError(`Form 16A numbers are recorded on ${certified} deduction(s) of challan ${c.number}: clear them first if the challan really was entered by mistake`, 409);
    }
    const released = await tx.tdsDeduction.updateMany({
      where: { challanId: id, status: "DEPOSITED" },
      data: { status: "PENDING_DEPOSIT", challanId: null },
    });
    const left = await tx.tdsDeduction.count({ where: { challanId: id } });
    if (left) throw new HttpError("Some deductions of this challan changed concurrently; refresh and retry", 409);
    if (c.journalEntryId) {
      const fees = r2(n(c.interest) + n(c.lateFee));
      await ensureAccounts([ACC.TdsPayable, ACC.TdsInterest], tx);
      await postJournal(businessDay(), `Reversal of TDS challan ${c.number}${c.section ? ` u/s ${c.section.code}` : ""}: ${reason}`, [
        { accountCode: c.accountCode, debit: n(c.totalAmount), notes: `Challan ${c.number}` },
        { accountCode: ACC.TdsPayable, credit: n(c.taxAmount) },
        { accountCode: ACC.TdsInterest, credit: fees },
      ], tx);
    }
    await tx.tdsChallan.delete({ where: { id } });
    await audit(user.email, "REVERSE", "TdsChallan", id, tx);
    return { id, released: released.count };
  });
}

export type TdsChallanRow = {
  id: number; number: string; depositDate: string; bsrCode: string | null; challanSerialNo: string | null; cin: string | null;
  sectionCode: string | null; financialYear: string; quarter: number; taxAmount: number; interest: number; lateFee: number;
  totalAmount: number; accountCode: string; accountName: string | null; deductionCount: number; deductionTotal: number;
  /** 0020 company / 0021 non-company deductees, from the deductions; "0020+0021" for an older mixed challan. */
  majorHead: T.ChallanMajorHead | "0020+0021" | null;
  journalEntryId: number | null; notes: string | null;
};

export async function listChallans(f: { fy?: string | null; quarter?: number | null; sectionId?: number | null } = {}, db: DbClient = prisma): Promise<TdsChallanRow[]> {
  const [rows, accounts] = await Promise.all([
    db.tdsChallan.findMany({
      where: {
        ...(f.fy ? { financialYear: f.fy } : {}),
        ...(f.quarter ? { quarter: f.quarter } : {}),
        ...(f.sectionId ? { sectionId: f.sectionId } : {}),
      },
      include: { section: { select: { code: true } }, deductions: { select: { amount: true, deducteeType: true } } },
      orderBy: [{ depositDate: "desc" }, { id: "desc" }],
    }),
    db.account.findMany({ select: { code: true, name: true } }),
  ]);
  const accName = new Map(accounts.map((a) => [a.code, a.name]));
  return rows.map((c) => {
    const heads = [...new Set(c.deductions.map((d) => T.challanMajorHead(d.deducteeType)))].sort();
    return {
      id: c.id, number: c.number, depositDate: T.istDay(c.depositDate), bsrCode: c.bsrCode, challanSerialNo: c.challanSerialNo, cin: c.cin,
      sectionCode: c.section?.code ?? null, financialYear: c.financialYear, quarter: c.quarter,
      taxAmount: n(c.taxAmount), interest: n(c.interest), lateFee: n(c.lateFee), totalAmount: n(c.totalAmount),
      accountCode: c.accountCode, accountName: accName.get(c.accountCode) ?? null,
      deductionCount: c.deductions.length, deductionTotal: r2(c.deductions.reduce((s, d) => s + n(d.amount), 0)),
      majorHead: heads.length === 1 ? heads[0] : heads.length > 1 ? "0020+0021" : null,
      journalEntryId: c.journalEntryId, notes: c.notes,
    };
  });
}

/* ───────────────────────── quarterly return (26Q) ───────────────────────── */

export async function quarterlyReturn(fy: string, quarter: number, now: Date = new Date(), db: DbClient = prisma) {
  if (!T.isFinancialYear(fy)) throw new HttpError("Financial year must look like 2026-27", 400);
  if (![1, 2, 3, 4].includes(quarter)) throw new HttpError("Quarter must be 1 to 4", 400);
  const f: TdsFilters = { fy, quarter, sectionId: null, partyId: null, status: null };
  const [records, challans, company] = await Promise.all([
    db.tdsDeduction.findMany({ where: deductionWhere(f), include: registerInclude, orderBy: [{ date: "asc" }, { id: "asc" }] }),
    listChallans({ fy, quarter }, db),
    db.company.findFirst({ select: { name: true, gstin: true, addressLine: true, city: true, pincode: true, email: true, phone: true } }),
  ]);
  const billIds = records.filter((r) => r.refType === "VENDOR_BILL" && r.refId).map((r) => r.refId as number);
  const bills = billIds.length
    ? await db.vendorBill.findMany({ where: { id: { in: billIds } }, select: { id: true, date: true } })
    : [];
  const billDate = new Map(bills.map((b) => [b.id, T.istDay(b.date)]));
  // TDS on a supplier advance falls due when the advance is paid: that is the 26Q "paid / credited" date.
  const advanceIds = records.filter((r) => r.refType === "ADVANCE" && r.refId).map((r) => r.refId as number);
  const advances = advanceIds.length
    ? await db.partyAdvance.findMany({ where: { id: { in: advanceIds } }, select: { id: true, date: true } })
    : [];
  const advanceDate = new Map(advances.map((a) => [a.id, T.istDay(a.date)]));
  const creditDateOf = (d: { refType: string; refId: number | null }, fallback: string) => {
    if (!d.refId) return fallback;
    if (d.refType === "VENDOR_BILL") return billDate.get(d.refId) ?? fallback;
    if (d.refType === "ADVANCE") return advanceDate.get(d.refId) ?? fallback;
    return fallback;
  };
  const rows = records.map((d, i) => {
    const r = registerRow(d, now);
    const panOk = T.isValidPan(d.panNo);
    return {
      ...r,
      serial: i + 1,
      deducteeCode: T.deducteeCode26Q(d.deducteeType),
      pan26q: panOk ? (d.panNo as string) : "PANNOTAVBL",
      creditDate: creditDateOf(d, r.date),
      remark: T.returnRemark({ lowerDeductionCertNo: d.lowerDeductionCertNo, panNo: panOk ? d.panNo : null, rateBasis: r.higherRate ? "NO_PAN" : null }),
    };
  });
  const companyPan = company?.gstin ? T.resolvePan(null, company.gstin).pan : null;
  const pending = rows.filter((r) => r.status === "PENDING_DEPOSIT");
  const readiness: { level: "error" | "warning" | "info"; message: string }[] = [];
  if (pending.length) {
    readiness.push({ level: "error", message: `${pending.length} deduction(s) of ${inr(r2(pending.reduce((s, r) => s + r.amount, 0)))} are not deposited yet: record the challan before filing.` });
  }
  const noPan = rows.filter((r) => r.pan26q === "PANNOTAVBL");
  if (noPan.length) readiness.push({ level: "warning", message: `${noPan.length} row(s) have no valid PAN (reported as PANNOTAVBL, remark C).` });
  const challanGaps = challans.filter((c) => !c.bsrCode || !c.challanSerialNo);
  if (challanGaps.length) readiness.push({ level: "error", message: `${challanGaps.length} challan(s) miss the BSR code or serial number.` });
  const mismatch = challans.filter((c) => Math.abs(c.deductionTotal - c.taxAmount) > 0.01);
  if (mismatch.length) readiness.push({ level: "error", message: `${mismatch.length} challan(s) do not match the total of their deductions.` });
  const mixed = challans.filter((c) => c.majorHead === "0020+0021");
  if (mixed.length) {
    readiness.push({ level: "error", message: `${mixed.length} challan(s) carry both company (0020) and non-company (0021) deductees: a challan has one major head, so check them against the bank counterfoil.` });
  }
  readiness.push({ level: "info", message: "TAN is not stored in the company master: enter it in the return utility (RPU)." });
  if (!rows.length) readiness.push({ level: "info", message: "No deductions in this quarter: a nil return may still be required." });
  const deposited = rows.filter((r) => r.status === "DEPOSITED");
  const no16a = deposited.filter((r) => !r.certificateNo);
  if (deposited.length && no16a.length && todayISO(now) > T.istDay(T.form16aDueDate(fy, quarter))) {
    readiness.push({ level: "warning", message: `${no16a.length} deposited deduction(s) have no Form 16A number recorded and the Form 16A due date has passed.` });
  }
  const sectionTotals = sectionSummary(rows);
  return {
    financialYear: fy,
    quarter,
    quarterLabel: T.quarterLabel(quarter),
    returnDueDate: T.istDay(T.returnDueDate(fy, quarter)),
    form16aDueDate: T.istDay(T.form16aDueDate(fy, quarter)),
    deductor: company ? { ...company, pan: companyPan } : null,
    rows,
    challans,
    sectionTotals,
    totals: {
      count: rows.length,
      baseAmount: r2(rows.reduce((s, r) => s + r.baseAmount, 0)),
      amount: r2(rows.reduce((s, r) => s + r.amount, 0)),
      deposited: r2(deposited.reduce((s, r) => s + r.amount, 0)),
      pending: r2(pending.reduce((s, r) => s + r.amount, 0)),
      challanTotal: r2(challans.reduce((s, c) => s + c.totalAmount, 0)),
    },
    readiness,
    ready: !readiness.some((r) => r.level === "error"),
  };
}
export type TdsQuarterlyReturn = Awaited<ReturnType<typeof quarterlyReturn>>;

/* ───────────────────────── TDS receivable (deducted by customers) ───────────────────────── */

const receivableCreateSchema = z.object({
  invoiceId: idSchema,
  sectionCode: reqText(20, "Section"),
  amount: amount("TDS amount"),
  date: optDay("Date"),
  certificateNo: optText(40),
  certificateStatus: z.union([z.enum(["PENDING", "RECEIVED"]), z.literal(""), z.null()]).optional().transform((v) => v || "PENDING"),
  certificateDate: optDay("Certificate date"),
  notes: optText(500),
});

const receivableUpdateSchema = z.object({
  certificateNo: patchText(40),
  certificateStatus: z.enum(["PENDING", "RECEIVED"]).optional(),
  certificateDate: patchDay("Certificate date"),
  notes: patchText(500),
});

export type TdsReceivableRow = {
  id: number; date: string; invoiceId: number | null; invoiceNo: string | null; invoiceDate: string | null;
  partyId: number; partyCode: string; partyName: string; sectionCode: string; amount: number;
  financialYear: string | null; quarter: number | null; certificateNo: string | null; certificateStatus: "PENDING" | "RECEIVED";
  certificateDate: string | null; paymentNo: string | null; journalEntryId: number | null; notes: string | null;
};

export async function listReceivables(
  f: { fy?: string | null; quarter?: number | null; partyId?: number | null; status?: "PENDING" | "RECEIVED" | null; invoiceId?: number | null } = {},
  db: DbClient = prisma,
): Promise<TdsReceivableRow[]> {
  const rows = await db.tdsReceivable.findMany({
    where: {
      ...(f.fy ? { financialYear: f.fy } : {}),
      ...(f.quarter ? { quarter: f.quarter } : {}),
      ...(f.partyId ? { partyId: f.partyId } : {}),
      ...(f.status ? { certificateStatus: f.status } : {}),
      ...(f.invoiceId ? { invoiceId: f.invoiceId } : {}),
    },
    include: {
      party: { select: { id: true, code: true, name: true } },
      invoice: { select: { id: true, number: true, date: true } },
      payment: { select: { number: true } },
    },
    orderBy: [{ date: "desc" }, { id: "desc" }],
  });
  return rows.map((r) => ({
    id: r.id, date: T.istDay(r.date), invoiceId: r.invoice?.id ?? null, invoiceNo: r.invoice?.number ?? null,
    invoiceDate: r.invoice ? T.istDay(r.invoice.date) : null,
    partyId: r.party.id, partyCode: r.party.code, partyName: r.party.name, sectionCode: r.sectionCode, amount: n(r.amount),
    financialYear: r.financialYear, quarter: r.quarter, certificateNo: r.certificateNo, certificateStatus: r.certificateStatus,
    certificateDate: r.certificateDate ? T.istDay(r.certificateDate) : null, paymentNo: r.payment?.number ?? null,
    journalEntryId: r.journalEntryId, notes: r.notes,
  }));
}

/** Open invoices a customer TDS can settle, with their outstanding. */
export async function receivableInvoiceOptions(db: DbClient = prisma) {
  const invoices = await db.salesInvoice.findMany({
    where: { status: { in: OPEN_INVOICE_STATUSES } },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take: 500,
    select: {
      id: true, number: true, date: true, subtotal: true, discount: true, total: true, amountPaid: true, amountReturned: true,
      amountCredited: true, tdsAmount: true, party: { select: { id: true, code: true, name: true, tdsSection: true } },
    },
  });
  return invoices.map((i) => ({
    id: i.id, number: i.number, date: T.istDay(i.date), partyId: i.party.id, partyCode: i.party.code, partyName: i.party.name,
    partyTdsSection: i.party.tdsSection,
    taxable: r2(n(i.subtotal) - n(i.discount)), total: n(i.total), outstanding: invoiceOutstanding(i), tdsAmount: n(i.tdsAmount),
  }));
}

export async function createReceivable(body: unknown, user: SessionUser) {
  const v = parseBody(receivableCreateSchema, body);
  if (v.certificateStatus === "RECEIVED" && !v.certificateNo) throw new HttpError("Enter the Form 16A certificate number to mark it received", 422);
  const date = v.date ?? todayISO();
  if (date > todayISO()) throw new HttpError("The date cannot be in the future", 422);
  if (v.certificateDate && v.certificateDate > todayISO()) throw new HttpError("The certificate date cannot be in the future", 422);
  if (v.certificateDate && v.certificateDate < date) {
    throw new HttpError(`The certificate date cannot be before the date of deduction (${date}): Form 16A is issued after the quarter's return`, 422);
  }
  return prisma.$transaction(async (tx) => {
    const sections = await tx.tdsSection.findMany();
    const section = sections.find((s) => T.sectionKey(s.code) === T.sectionKey(v.sectionCode));
    if (!section) throw new HttpError(`Section ${v.sectionCode} is not in the TDS section master`, 422);
    const inv = await tx.salesInvoice.findUnique({ where: { id: v.invoiceId }, include: { party: { select: { id: true, name: true } } } });
    if (!inv) throw new HttpError("Invoice not found", 404);
    if (!OPEN_INVOICE_STATUSES.includes(inv.status)) {
      throw new HttpError("Only open (issued, partly paid or overdue) invoices can be settled by TDS", 409);
    }
    if (date < T.istDay(inv.date)) throw new HttpError(`The date cannot be before the invoice date (${T.istDay(inv.date)})`, 422);
    const outstanding = invoiceOutstanding(inv);
    if (v.amount > outstanding + 0.01) throw new HttpError(`TDS ${inr(v.amount)} is more than the invoice outstanding ${inr(outstanding)}`, 422);
    const rates = sectionRates(section);
    const maxRate = Math.max(rates.rateIndividual, rates.rateOthers);
    const prior = await tx.tdsReceivable.aggregate({ where: { invoiceId: inv.id }, _sum: { amount: true } });
    const cap = Math.round((n(inv.total) * maxRate) / 100) + 1;
    if (r2(n(prior._sum.amount) + v.amount) > cap) {
      throw new HttpError(`TDS on invoice ${inv.number} cannot be more than ${maxRate}% of the invoice value (${inr(cap)}) under ${section.code}`, 422);
    }
    const lock = await tx.salesInvoice.updateMany({
      where: { id: inv.id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned, tdsAmount: inv.tdsAmount },
      data: { amountPaid: r2(n(inv.amountPaid) + v.amount), tdsAmount: r2(n(inv.tdsAmount) + v.amount) },
    });
    if (lock.count !== 1) throw new HttpError("Invoice changed concurrently; refresh and retry", 409);
    const when = dayDate(date);
    const reference = `TDS u/s ${section.code}`;
    const payment = await tx.payment.create({
      data: {
        number: await nextNumber("PAY", tx), date: when, direction: "RECEIPT", partyId: inv.partyId, invoiceId: inv.id,
        amount: v.amount, mode: TDS_MODE, reference, notes: `TDS deducted by the customer on invoice ${inv.number}`,
      },
    });
    const invoicePayment = await tx.invoicePayment.create({
      data: { invoiceId: inv.id, date: when, amount: v.amount, mode: TDS_MODE, reference, notes: `TDS ${section.code}` },
    });
    await ensureAccounts([ACC.TdsReceivable], tx);
    const journal = await postJournal(when, `TDS u/s ${section.code} deducted by ${inv.party.name} on invoice ${inv.number}`, [
      { accountCode: ACC.TdsReceivable, debit: v.amount, notes: inv.party.name },
      { accountCode: ACC.Debtors, credit: v.amount, notes: inv.number },
    ], tx);
    await recalcInvoiceStatus(inv.id, tx);
    const created = await tx.tdsReceivable.create({
      data: {
        date: when, invoiceId: inv.id, paymentId: payment.id, invoicePaymentId: invoicePayment.id, partyId: inv.partyId,
        sectionCode: section.code, amount: v.amount, financialYear: T.financialYearOf(when), quarter: T.quarterOf(when),
        certificateNo: v.certificateNo, certificateStatus: v.certificateStatus,
        // Received without a date: received today (the certificate cannot date from the deduction itself).
        certificateDate: v.certificateDate ? dayDate(v.certificateDate) : v.certificateStatus === "RECEIVED" ? businessDay() : null,
        journalEntryId: journal.id, notes: v.notes, createdById: user.id,
      },
    });
    await audit(user.email, "CREATE", "TdsReceivable", created.id, tx);
    await audit(user.email, "TDS", "SalesInvoice", inv.id, tx);
    const expected = T.tdsAmountOf(r2(n(inv.subtotal) - n(inv.discount)), maxRate);
    const warnings = v.amount > expected + 1
      ? [`${inr(v.amount)} is more than ${maxRate}% of the taxable value (${inr(expected)}): the customer may have deducted TDS on the GST too.`]
      : [];
    return { id: created.id, paymentId: payment.id, journalEntryId: journal.id, warnings };
  });
}

export async function updateReceivable(id: number, body: unknown, user: SessionUser) {
  const v = parseBody(receivableUpdateSchema, body);
  return prisma.$transaction(async (tx) => {
    const r = await tx.tdsReceivable.findUnique({ where: { id } });
    if (!r) throw new HttpError("TDS receivable entry not found", 404);
    const certificateNo = v.certificateNo !== undefined ? v.certificateNo : r.certificateNo;
    const status = v.certificateStatus ?? r.certificateStatus;
    if (status === "RECEIVED" && !certificateNo) throw new HttpError("Enter the Form 16A certificate number to mark it received", 422);
    if (v.certificateDate && v.certificateDate > todayISO()) throw new HttpError("The certificate date cannot be in the future", 422);
    const deductedOn = T.istDay(r.date);
    if (v.certificateDate && v.certificateDate < deductedOn) {
      throw new HttpError(`The certificate date cannot be before the date of deduction (${deductedOn})`, 422);
    }
    const data: Prisma.TdsReceivableUpdateInput = {};
    if (v.certificateNo !== undefined) data.certificateNo = v.certificateNo;
    if (v.certificateStatus !== undefined) data.certificateStatus = v.certificateStatus;
    if (v.certificateDate !== undefined) data.certificateDate = v.certificateDate ? dayDate(v.certificateDate) : null;
    else if (v.certificateStatus === "RECEIVED" && !r.certificateDate) data.certificateDate = businessDay();
    if (v.notes !== undefined) data.notes = v.notes;
    await tx.tdsReceivable.update({ where: { id }, data });
    await audit(user.email, "UPDATE", "TdsReceivable", id, tx);
    return { id };
  });
}

/** Undo a customer TDS entry while its Form 16A is pending: reversal journal, settlement removed. */
export async function cancelReceivable(id: number, body: unknown, user: SessionUser) {
  const { reason } = parseBody(reasonSchema, body);
  return prisma.$transaction(async (tx) => {
    const r = await tx.tdsReceivable.findUnique({ where: { id }, include: { party: { select: { name: true } } } });
    if (!r) throw new HttpError("TDS receivable entry not found", 404);
    if (r.certificateStatus === "RECEIVED") throw new HttpError("The Form 16A is already received: mark it pending first to reverse the entry", 409);
    if (!r.invoiceId) throw new HttpError("This entry does not settle an invoice: reverse it from its source document", 409);
    const inv = await tx.salesInvoice.findUnique({ where: { id: r.invoiceId } });
    if (!inv) throw new HttpError("The invoice of this entry no longer exists", 409);
    const amountValue = n(r.amount);
    if (n(inv.amountPaid) + 0.005 < amountValue || n(inv.tdsAmount) + 0.005 < amountValue) {
      throw new HttpError(`Invoice ${inv.number} no longer carries this TDS in its paid amount; check the invoice`, 409);
    }
    const lock = await tx.salesInvoice.updateMany({
      where: { id: inv.id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned, tdsAmount: inv.tdsAmount },
      data: { amountPaid: r2(Math.max(0, n(inv.amountPaid) - amountValue)), tdsAmount: r2(Math.max(0, n(inv.tdsAmount) - amountValue)) },
    });
    if (lock.count !== 1) throw new HttpError("Invoice changed concurrently; refresh and retry", 409);
    await tx.tdsReceivable.delete({ where: { id } });
    if (r.invoicePaymentId) await tx.invoicePayment.deleteMany({ where: { id: r.invoicePaymentId } });
    if (r.paymentId) await tx.payment.deleteMany({ where: { id: r.paymentId } });
    await recalcInvoiceStatus(inv.id, tx);
    await ensureAccounts([ACC.TdsReceivable], tx);
    await postJournal(businessDay(), `Reversal of TDS u/s ${r.sectionCode} deducted by ${r.party.name} on invoice ${inv.number}: ${reason}`, [
      { accountCode: ACC.Debtors, debit: amountValue, notes: inv.number },
      { accountCode: ACC.TdsReceivable, credit: amountValue },
    ], tx);
    await audit(user.email, "CANCEL", "TdsReceivable", id, tx);
    await audit(user.email, "TDS_REVERSE", "SalesInvoice", inv.id, tx);
    return { id };
  });
}

/* ───────────────────────── CSV exports ───────────────────────── */

export const TDS_EXPORTS = ["register", "sections", "returns", "pending", "receivables"] as const;
export type TdsExport = (typeof TDS_EXPORTS)[number];

export async function tdsCsv(report: string, sp: URLSearchParams, now: Date = new Date()): Promise<{ filename: string; csv: string }> {
  const f = parseTdsFilters(sp, now);
  switch (report) {
    case "register": {
      const rows = await registerRows(f, now);
      return {
        filename: `tds-register-${f.fy}${f.quarter ? `-q${f.quarter}` : ""}.csv`,
        csv: buildCsv(
          ["Number", "Date", "Party code", "Party", "PAN", "Deductee type", "Section", "Reference", "Base", "Rate %", "TDS", "FY", "Quarter", "Status", "Due date", "Overdue", "Interest (info)", "Challan", "Challan date", "BSR code", "Challan serial", "Form 16A", "Major head"],
          rows.map((r) => [
            r.number, r.date, r.partyCode, r.partyName, r.panNo ?? "", r.deducteeTypeLabel, r.sectionCode, r.refNo ?? "", r.baseAmount, r.rate, r.amount,
            r.financialYear, r.quarter, r.status, r.dueDate, r.overdue ? "Yes" : "No", r.interest, r.challanNo ?? "", r.challanDate ?? "", r.bsrCode ?? "", r.challanSerialNo ?? "", r.certificateNo ?? "",
            r.majorHead,
          ]),
        ),
      };
    }
    case "sections": {
      const rows = sectionSummary(await registerRows(f, now));
      return {
        filename: `tds-sections-${f.fy}${f.quarter ? `-q${f.quarter}` : ""}.csv`,
        csv: buildCsv(
          ["Section", "Name", "Deductions", "Base", "TDS", "Pending deposit", "Deposited", "Overdue", "Interest (info)"],
          rows.map((r) => [r.sectionCode, r.sectionName, r.count, r.baseAmount, r.amount, r.pending, r.deposited, r.overdue, r.interest]),
        ),
      };
    }
    case "returns": {
      const quarter = f.quarter ?? T.quarterOf(now);
      const ret = await quarterlyReturn(f.fy, quarter, now);
      return {
        filename: `tds-26q-${f.fy}-q${quarter}.csv`,
        csv: buildCsv(
          ["Sr", "Deductee code", "PAN", "Deductee name", "Section", "Date of payment / credit", "Amount paid / credited", "TDS", "Date of deduction", "Rate %", "Remark", "Lower deduction certificate", "Challan BSR code", "Challan date", "Challan serial", "Challan", "Status", "Form 16A"],
          ret.rows.map((r) => [
            r.serial, r.deducteeCode, r.pan26q, r.partyName, r.sectionCode, r.creditDate, r.baseAmount, r.amount, r.date, r.rate, r.remark,
            r.lowerDeductionCertNo ?? "", r.bsrCode ?? "", r.challanDate ?? "", r.challanSerialNo ?? "", r.challanNo ?? "", r.status, r.certificateNo ?? "",
          ]),
        ),
      };
    }
    case "pending": {
      const rows = await pendingDeposits(now);
      return {
        filename: `tds-pending-deposits-${todayISO(now)}.csv`,
        csv: buildCsv(
          ["Number", "Date", "Party", "PAN", "Section", "FY", "Quarter", "TDS", "Due date", "Overdue", "Interest to date (info)", "Major head"],
          rows.map((r) => [r.number, r.date, r.partyName, r.panNo ?? "", r.sectionCode, r.financialYear, r.quarter, r.amount, r.dueDate, r.overdue ? "Yes" : "No", r.interest, r.majorHead]),
        ),
      };
    }
    case "receivables": {
      const status = sp.get("status");
      const rows = await listReceivables({ fy: f.fy, quarter: f.quarter, partyId: f.partyId, status: status === "PENDING" || status === "RECEIVED" ? status : null });
      return {
        filename: `tds-receivable-${f.fy}.csv`,
        csv: buildCsv(
          ["Date", "Customer code", "Customer", "Invoice", "Invoice date", "Section", "TDS", "FY", "Quarter", "Form 16A status", "Certificate no.", "Certificate date", "Receipt"],
          rows.map((r) => [
            r.date, r.partyCode, r.partyName, r.invoiceNo ?? "", r.invoiceDate ?? "", r.sectionCode, r.amount, r.financialYear ?? "", r.quarter ?? "",
            r.certificateStatus, r.certificateNo ?? "", r.certificateDate ?? "", r.paymentNo ?? "",
          ]),
        ),
      };
    }
    default:
      throw new HttpError(`Unknown TDS export: ${report}`, 404);
  }
}
