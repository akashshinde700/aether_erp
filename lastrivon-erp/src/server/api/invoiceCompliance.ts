/**
 * Round 6 · sales documents: invoice cancellation and the e-invoice IRN record.
 *
 *  POST /invoices/:id/cancel      invoices write  { reason }                         (actions.ts "invoices/cancel")
 *  POST /invoices/:id/irn         invoices write  { irn, ackNo, ackDate, signedQr? } (actions.ts "invoices/irn")
 *  POST /invoices/:id/irn-cancel  invoices write  { cancelledAt? }                   (actions.ts "invoices/irn-cancel")
 *
 * Cancel guards (409 unless noted): only an ISSUED / OVERDUE invoice with nothing settled on it — no
 * receipt (amountPaid, InvoicePayment, PaymentAllocation), no live advance adjustment, no TDS
 * receivable, no sales return or credit / debit note, no active e-way bill (draft or generated), no
 * active IRN ("Cancel the IRN on the GST portal first and record it"), not billed from a delivery
 * challan, and the books open for the invoice date. One transaction: a conditional updateMany claims
 * the invoice (a double click cannot cancel twice), the issue journal is reversed exactly (mirror
 * entry dated on the invoice date, linked by reversalOfId, so the period nets to nil like the
 * cancelled supply), the dispatch-line claims (DispatchLine.invoicedQty) are released and challans
 * shipped or billed against the invoice are unlinked, so the goods can be invoiced again (stock moved
 * at dispatch stays moved), the sales orders' status rule re-runs, and the cancel is audited.
 * Sales-order invoiced quantities are counted from non-cancelled invoices, so they are released by
 * the status change itself. GSTR-1, receivables and the party ledger read POSTED_INVOICE_STATUSES,
 * which never include CANCELLED.
 *
 * IRN: recorded on a posted invoice once (64 hexadecimal characters, unique), with the acknowledgement
 * number and time and the signed QR text the IRP returned (printed as a QR code). Marking it cancelled
 * is allowed only within 24 hours of the acknowledgement (the IRP rule); after that the portal refuses
 * and a credit note is the way out.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok } from "@/lib/api";
import { ACC, ensureAccount, invoiceJournalLines, postJournal, type JLine } from "@/lib/journal";
import { assertBooksOpen } from "@/lib/controls";
import { recomputeSalesOrderStatus } from "@/lib/fulfilment";
import { POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { r2, r3 } from "./helpers";

const EPS = 0.0005;
const n = (v: unknown) => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};

/** Statuses an invoice can be cancelled from (anything settled moves it on to PARTIALLY_PAID / PAID / RETURNED). */
export const CANCELLABLE_INVOICE_STATUSES = ["ISSUED", "OVERDUE"] as const;

/** The IRP allows an IRN to be cancelled within 24 hours of its acknowledgement. */
export const IRN_CANCEL_WINDOW_MS = 24 * 60 * 60 * 1000;

export const IRN_ACTIVE_MESSAGE = "Cancel the IRN on the GST portal first and record it";

/* ═════════════════════════ cancel ═════════════════════════ */

const cancelSchema = z.object({
  reason: z.string({ error: "Give the reason for cancelling the invoice" }).trim()
    .min(3, "Give the reason for cancelling the invoice (at least 3 characters)")
    .max(500, "Reason must be at most 500 characters"),
});

type CancelProbe = {
  id: number; number: string; status: string; date: Date;
  amountPaid: unknown; amountReturned: unknown; amountCredited: unknown; tdsAmount: unknown;
  irn: string | null; irnCancelledAt: Date | null;
};

/**
 * Why the invoice cannot be cancelled now (null when it can). Reads only; the cancel transaction
 * runs it again inside its claim. Exported for the invoice page and the tests.
 */
export async function invoiceCancelBlocker(inv: CancelProbe, db: DbClient = prisma): Promise<string | null> {
  if (inv.status === "CANCELLED") return `Invoice ${inv.number} is already cancelled`;
  if (inv.status === "DRAFT") return `Invoice ${inv.number} is a draft — it was never posted, so there is nothing to cancel`;
  if (!(CANCELLABLE_INVOICE_STATUSES as readonly string[]).includes(inv.status)) {
    return `Invoice ${inv.number} is ${inv.status.replace(/_/g, " ").toLowerCase()} — only an issued invoice with nothing received against it can be cancelled; issue a credit note instead`;
  }
  if (inv.irn && !inv.irnCancelledAt) return IRN_ACTIVE_MESSAGE;
  // An e-way bill covers the invoice when it was raised on the invoice, on the invoice number, or on a
  // dispatch challan that ships it (the same set ewayBills.ts treats as overlapping).
  const challans = await db.dispatchChallan.findMany({
    where: { invoiceId: inv.id, status: { not: "CANCELLED" } }, select: { id: true },
  });
  const ewbWhere = {
    status: { in: ["DRAFT", "GENERATED"] },
    OR: [
      { refType: "INVOICE", refId: inv.id },
      { supplyType: "OUTWARD", docType: "INV", docNo: inv.number },
      ...(challans.length ? [{ refType: "DISPATCH", refId: { in: challans.map((c) => c.id) } }] : []),
    ],
  } as Prisma.EwayBillWhereInput;
  const [payments, allocations, adjustments, tds, returns, notes, ewb, dlc] = await Promise.all([
    db.invoicePayment.count({ where: { invoiceId: inv.id } }),
    db.paymentAllocation.count({ where: { invoiceId: inv.id } }),
    db.advanceAdjustment.count({ where: { invoiceId: inv.id, reversedAt: null } }),
    db.tdsReceivable.count({ where: { invoiceId: inv.id } }),
    db.salesReturn.count({ where: { invoiceId: inv.id, status: { not: "CANCELLED" } } }),
    db.creditDebitNote.count({ where: { refType: "INVOICE", refId: inv.id, status: { not: "CANCELLED" } } }),
    db.ewayBill.findFirst({ where: ewbWhere, select: { number: true, ewbNo: true, status: true }, orderBy: { id: "desc" } }),
    db.deliveryChallan.findFirst({ where: { invoiceId: inv.id, status: "INVOICED" }, select: { number: true } }),
  ]);
  if (n(inv.amountPaid) > EPS || payments > 0 || allocations > 0) {
    return `Invoice ${inv.number} has receipts recorded against it — reverse the payments first, or issue a credit note`;
  }
  if (adjustments > 0) return `An advance is adjusted against invoice ${inv.number} — reverse the adjustment first`;
  if (tds > 0 || n(inv.tdsAmount) > EPS) return `TDS deducted by the customer is recorded on invoice ${inv.number} — remove the TDS receivable first`;
  if (returns > 0 || n(inv.amountReturned) > EPS) return `Invoice ${inv.number} has a sales return — it can no longer be cancelled; issue a credit note instead`;
  if (notes > 0 || Math.abs(n(inv.amountCredited)) > EPS) return `A credit or debit note is raised on invoice ${inv.number} — it can no longer be cancelled`;
  if (ewb) {
    return ewb.status === "DRAFT"
      ? `E-way bill ${ewb.number} (draft) is prepared for invoice ${inv.number} — delete the draft first`
      : `E-way bill ${ewb.ewbNo ?? ewb.number} is active for invoice ${inv.number} — cancel it on the portal and record the cancellation first`;
  }
  if (dlc) return `Invoice ${inv.number} bills delivery challan ${dlc.number} — it cannot be cancelled here; issue a credit note instead`;
  return null;
}

type Tx = Prisma.TransactionClient;

/** The issue journal's mirror (debits become credits), linked to it; legacy invoices without one get the computed mirror. */
async function reverseInvoiceJournalTx(
  tx: Tx,
  inv: {
    number: string; date: Date; subtotal: unknown; discount: unknown; roundOff: unknown; cgst: unknown; sgst: unknown; igst: unknown; total: unknown;
    freight?: unknown; packing?: unknown;
  },
  reason: string,
): Promise<string | null> {
  const narration = `Sales invoice ${inv.number} cancelled (reversal)`;
  const original = await tx.journalEntry.findFirst({
    where: { status: "POSTED", narration: `Sales invoice ${inv.number} issued`, reversalOfId: null },
    orderBy: { id: "asc" },
    include: { lines: { include: { account: { select: { code: true } } }, orderBy: { id: "asc" } }, reversedBy: { select: { number: true } } },
  });
  if (original?.reversedBy) return original.reversedBy.number;
  let lines: JLine[];
  if (original) {
    lines = original.lines.map((l) => ({
      accountCode: l.account.code, debit: n(l.credit), credit: n(l.debit), notes: l.notes ? `Reversal: ${l.notes}`.slice(0, 500) : undefined,
    }));
  } else {
    // No issue journal on record (legacy data): mirror what autoJournalInvoice posts (charges included).
    lines = invoiceJournalLines({
      number: inv.number, date: inv.date, subtotal: n(inv.subtotal), discount: n(inv.discount), roundOff: n(inv.roundOff),
      cgst: n(inv.cgst), sgst: n(inv.sgst), igst: n(inv.igst), total: n(inv.total), freight: n(inv.freight), packing: n(inv.packing),
    }).map((l) => ({ ...l, debit: l.credit, credit: l.debit }));
    if (lines.some((l) => l.accountCode === ACC.FreightRecovered)) await ensureAccount(ACC.FreightRecovered, tx);
    if (r2(n(inv.total)) <= 0) return null;
  }
  const entry = await postJournal(inv.date, narration, lines, tx);
  await tx.journalEntry.update({
    where: { id: entry.id },
    data: { ...(original ? { reversalOfId: original.id } : {}), reverseReason: `Invoice ${inv.number} cancelled: ${reason}`.slice(0, 500) },
  });
  return entry.number;
}

/** POST /invoices/:id/cancel {reason} */
export async function cancelInvoice(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const parsed = cancelSchema.safeParse(body);
  if (!parsed.success) throw new HttpError(parsed.error.issues[0]?.message ?? "Give the reason for cancelling the invoice", 422);
  const { reason } = parsed.data;
  const result = await prisma.$transaction(async (tx) => {
    const inv = await tx.salesInvoice.findUnique({
      where: { id },
      include: { lines: { select: { id: true, itemId: true, qty: true, dispatchLineId: true } } },
    });
    if (!inv) throw new HttpError("Invoice not found", 404);
    const blocker = await invoiceCancelBlocker(inv, tx);
    if (blocker) throw new HttpError(blocker, 409);
    await assertBooksOpen(inv.date, tx);

    const cancelledAt = new Date();
    const claim = await tx.salesInvoice.updateMany({
      where: { id, status: inv.status, cancelledAt: null },
      data: { status: "CANCELLED", cancelledAt, cancelReason: reason, cancelledById: user.id },
    });
    if (claim.count !== 1) throw new HttpError(`Invoice ${inv.number} changed or was already cancelled — refresh and check`, 409);

    const journal = await reverseInvoiceJournalTx(tx, inv, reason);

    // Release the dispatch-line claims this invoice made at issue (invoice-from-dispatch).
    const perLine = new Map<number, number>();
    for (const l of inv.lines) if (l.dispatchLineId) perLine.set(l.dispatchLineId, r3((perLine.get(l.dispatchLineId) ?? 0) + n(l.qty)));
    const released: { dispatchLineId: number; qty: number }[] = [];
    for (const [lineId, qty] of perLine) {
      const dl = await tx.dispatchLine.findUnique({ where: { id: lineId }, select: { id: true, invoicedQty: true } });
      if (!dl) continue;
      const next = Math.max(0, r3(n(dl.invoicedQty) - qty));
      const done = await tx.dispatchLine.updateMany({ where: { id: dl.id, invoicedQty: dl.invoicedQty }, data: { invoicedQty: next } });
      if (done.count !== 1) throw new HttpError("A dispatch line billed on this invoice changed meanwhile — refresh and try again", 409);
      released.push({ dispatchLineId: dl.id, qty: r3(n(dl.invoicedQty) - next) });
    }

    // Challans linked to the invoice (shipped against it, or billed by it first) are unlinked.
    const linked = await tx.dispatchChallan.findMany({
      where: { OR: [{ invoiceId: id }, ...(inv.dispatchId ? [{ id: inv.dispatchId }] : []), ...(perLine.size ? [{ lines: { some: { id: { in: [...perLine.keys()] } } } }] : [])] },
      select: { id: true, number: true, invoiceId: true, salesOrderId: true },
    });
    const unlinked = linked.filter((c) => c.invoiceId === id);
    if (unlinked.length) await tx.dispatchChallan.updateMany({ where: { invoiceId: id }, data: { invoiceId: null } });

    const orders = new Set<number>();
    if (inv.salesOrderId) orders.add(inv.salesOrderId);
    for (const c of linked) if (c.salesOrderId) orders.add(c.salesOrderId);
    const salesOrders: { id: number; status: string | null }[] = [];
    for (const soId of orders) salesOrders.push({ id: soId, status: await recomputeSalesOrderStatus(tx, soId) });

    await audit(user.email, "CANCEL", "SalesInvoice", id, tx, {
      userId: user.id,
      details: {
        reason, from: inv.status, to: "CANCELLED", total: r2(n(inv.total)), journal,
        releasedDispatchLines: released, unlinkedChallans: unlinked.map((c) => c.number), salesOrders,
      },
    });
    return { id, number: inv.number, status: "CANCELLED" as const, journal, releasedDispatchLines: released, unlinkedChallans: unlinked.map((c) => c.number) };
  });
  return ok(result);
}

/* ═════════════════════════ IRN ═════════════════════════ */

/**
 * "2026-12-26 14:05[:00]", "2026-12-26T14:05", "26-12-2026 14:05", "26/12/2026 14:05" or a bare date,
 * read as India time when no zone is given; an ISO string with a zone is taken as is. Null when unreadable.
 */
export function parseIstDateTime(raw: unknown): Date | null {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) && /\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  let y: string, mo: string, d: string, hh = "0", mi = "0", ss = "0";
  if (m) {
    [, y, mo, d] = m;
    hh = m[4] ?? "0"; mi = m[5] ?? "0"; ss = m[6] ?? "0";
  } else {
    m = /^(\d{2})[-/](\d{2})[-/](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
    if (!m) return null;
    [, d, mo, y] = m;
    hh = m[4] ?? "0"; mi = m[5] ?? "0"; ss = m[6] ?? "0";
  }
  const parts = [y, mo, d, hh, mi, ss].map(Number);
  if (parts[1] < 1 || parts[1] > 12 || parts[2] < 1 || parts[2] > 31 || parts[3] > 23 || parts[4] > 59 || parts[5] > 59) return null;
  const iso = `${y}-${mo}-${d}T${String(parts[3]).padStart(2, "0")}:${mi.padStart(2, "0")}:${ss.padStart(2, "0")}+05:30`;
  const out = new Date(iso);
  if (Number.isNaN(out.getTime())) return null;
  // Reject rolled-over dates such as 31-02.
  const back = new Date(out.getTime() + 5.5 * 3600_000);
  if (back.getUTCDate() !== parts[2] || back.getUTCMonth() + 1 !== parts[1]) return null;
  return out;
}

const irnSchema = z.object({
  irn: z.string({ error: "Enter the IRN" }).trim().transform((v) => v.toLowerCase())
    .refine((v) => /^[0-9a-f]{64}$/.test(v), "The IRN must be 64 hexadecimal characters (0-9, a-f), exactly as the IRP returned it"),
  ackNo: z.union([z.string(), z.number()], { error: "Enter the acknowledgement number" }).transform((v) => String(v).trim())
    .refine((v) => /^\d{10,20}$/.test(v), "The acknowledgement number must be 10-20 digits"),
  ackDate: z.unknown().transform((v, ctx) => {
    const d = parseIstDateTime(v);
    if (!d) {
      ctx.addIssue({ code: "custom", message: "Enter the acknowledgement date and time, e.g. 2026-12-26 14:05" });
      return z.NEVER;
    }
    return d;
  }),
  signedQr: z.union([z.string(), z.null()]).optional().transform((v) => (v ?? "").replace(/\s+/g, "")).refine((v) => v.length <= 4000, "The signed QR text is too long (4000 characters at most)"),
});

export type IrnInput = z.infer<typeof irnSchema>;

/** Validate the IRN form (pure). Throws 422 with the first problem. */
export function parseIrnInput(body: unknown, invoiceDate: Date, now: Date = new Date()): IrnInput {
  const res = irnSchema.safeParse(body ?? {});
  if (!res.success) {
    const first = res.error.issues[0];
    throw new HttpError(first?.message ?? "Invalid IRN details", 422);
  }
  const input = res.data;
  // The IRP acknowledges on or after the invoice date (IST day), never in the future.
  const invDay = new Date(invoiceDate.toISOString().slice(0, 10) + "T00:00:00+05:30");
  if (input.ackDate.getTime() < invDay.getTime()) throw new HttpError("The acknowledgement cannot be dated before the invoice", 422);
  if (input.ackDate.getTime() > now.getTime() + 10 * 60_000) throw new HttpError("The acknowledgement date is in the future", 422);
  return input;
}

/** POST /invoices/:id/irn */
export async function recordInvoiceIrn(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const inv = await prisma.salesInvoice.findUnique({ where: { id }, select: { id: true, number: true, status: true, date: true, irn: true } });
  if (!inv) throw new HttpError("Invoice not found", 404);
  if (!(POSTED_INVOICE_STATUSES as string[]).includes(inv.status)) {
    throw new HttpError(inv.status === "DRAFT" ? `Issue invoice ${inv.number} before recording its IRN` : `Invoice ${inv.number} is cancelled`, 409);
  }
  if (inv.irn) throw new HttpError(`Invoice ${inv.number} already has an IRN recorded`, 409);
  const input = parseIrnInput(body, inv.date);
  const other = await prisma.salesInvoice.findFirst({ where: { irn: input.irn, id: { not: id } }, select: { number: true } });
  if (other) throw new HttpError(`This IRN is already recorded on invoice ${other.number}`, 409);
  await prisma.$transaction(async (tx) => {
    const claim = await tx.salesInvoice.updateMany({
      where: { id, irn: null, status: { in: POSTED_INVOICE_STATUSES } },
      data: { irn: input.irn, ackNo: input.ackNo, ackDate: input.ackDate, signedQr: input.signedQr || null, irnCancelledAt: null },
    });
    if (claim.count !== 1) throw new HttpError(`Invoice ${inv.number} changed meanwhile — refresh and check its IRN`, 409);
    await audit(user.email, "IRN_RECORD", "SalesInvoice", id, tx, {
      userId: user.id,
      details: { irn: input.irn, ackNo: input.ackNo, ackDate: input.ackDate.toISOString(), signedQr: input.signedQr ? `${input.signedQr.length} characters` : null },
    });
  });
  return ok({ id, irn: input.irn, ackNo: input.ackNo, ackDate: input.ackDate.toISOString() });
}

/** True while the IRP still allows the IRN to be cancelled (within 24 h of the acknowledgement). */
export function irnCancellable(ackDate: Date | null | undefined, at: Date = new Date()): boolean {
  if (!ackDate) return false;
  const t = at.getTime() - ackDate.getTime();
  return t >= 0 && t <= IRN_CANCEL_WINDOW_MS;
}

/** POST /invoices/:id/irn-cancel {cancelledAt?} — the time it was cancelled on the portal, default now. */
export async function markIrnCancelled(id: number, body: Record<string, unknown>, user: SessionUser, now: Date = new Date()): Promise<Response> {
  const inv = await prisma.salesInvoice.findUnique({ where: { id }, select: { id: true, number: true, irn: true, ackDate: true, irnCancelledAt: true } });
  if (!inv) throw new HttpError("Invoice not found", 404);
  if (!inv.irn) throw new HttpError(`Invoice ${inv.number} has no IRN recorded`, 409);
  if (inv.irnCancelledAt) throw new HttpError(`The IRN of invoice ${inv.number} is already marked cancelled`, 409);
  const raw = body.cancelledAt;
  const at = raw === undefined || raw === null || raw === "" ? now : parseIstDateTime(raw);
  if (!at) throw new HttpError("Enter when the IRN was cancelled on the portal, e.g. 2026-12-26 18:30", 422);
  if (at.getTime() > now.getTime() + 10 * 60_000) throw new HttpError("The cancellation time is in the future", 422);
  if (!inv.ackDate) throw new HttpError("Record the acknowledgement date of the IRN first", 409);
  if (!irnCancellable(inv.ackDate, at)) {
    throw new HttpError(
      at.getTime() < inv.ackDate.getTime()
        ? "The IRN cannot be cancelled before it was acknowledged"
        : "An IRN can be cancelled only within 24 hours of its acknowledgement — the portal no longer allows it; issue a credit note instead",
      422,
    );
  }
  await prisma.$transaction(async (tx) => {
    const claim = await tx.salesInvoice.updateMany({ where: { id, irn: inv.irn, irnCancelledAt: null }, data: { irnCancelledAt: at } });
    if (claim.count !== 1) throw new HttpError(`Invoice ${inv.number} changed meanwhile — refresh and check its IRN`, 409);
    await audit(user.email, "IRN_CANCEL", "SalesInvoice", id, tx, { userId: user.id, details: { irn: inv.irn, cancelledAt: at.toISOString() } });
  });
  return ok({ id, irnCancelledAt: at.toISOString() });
}

/** IRN column of the invoice list. */
export function irnStatusLabel(i: { irn: string | null; irnCancelledAt: Date | null; status: string }): string {
  if (i.irn) return i.irnCancelledAt ? "IRN cancelled" : "IRN generated";
  if (i.status === "DRAFT" || i.status === "CANCELLED") return "-";
  return "Not generated";
}
