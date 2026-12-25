import type { NoteKind, PartyType } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import { HttpError } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { businessDay } from "@/lib/format";
import { ACC, postJournal, type JLine } from "@/lib/journal";
import { recalcInvoiceStatus } from "./helpers";

export type NoteSide = "CUSTOMER" | "SUPPLIER";
const CUSTOMER_SIDE_REFS = ["INVOICE", "SALES_RETURN"];
const SUPPLIER_SIDE_REFS = ["VENDOR_BILL", "PURCHASE_RETURN", "JOBWORK", "GRN"];

/**
 * Ledger side of a note. Structured references decide it (an invoice note is
 * always a receivable adjustment even for a BOTH party; a vendor-bill/jobwork
 * note is always payable). OTHER notes use an explicit side, or the party type
 * when it is unambiguous; a BOTH party must say which ledger it adjusts.
 */
export function resolveNoteSide(refType: string, partyType: PartyType, explicit?: string | null): NoteSide {
  const requested = explicit ? String(explicit).toUpperCase() : null;
  if (requested && requested !== "CUSTOMER" && requested !== "SUPPLIER") {
    throw new HttpError("Note side must be CUSTOMER or SUPPLIER", 422);
  }
  const derived: NoteSide | null = CUSTOMER_SIDE_REFS.includes(refType)
    ? "CUSTOMER"
    : SUPPLIER_SIDE_REFS.includes(refType)
      ? "SUPPLIER"
      : null;
  if (derived) {
    if (requested && requested !== derived) {
      throw new HttpError(`A ${refType} note always adjusts the ${derived.toLowerCase()} ledger`, 422);
    }
    return derived;
  }
  if (requested) {
    if (partyType !== "BOTH" && requested !== partyType) {
      throw new HttpError(`A ${partyType.toLowerCase()} party cannot take a ${requested.toLowerCase()}-side note`, 422);
    }
    return requested as NoteSide;
  }
  if (partyType === "CUSTOMER" || partyType === "SUPPLIER") return partyType;
  throw new HttpError("This party is both customer and supplier: choose the note side (CUSTOMER or SUPPLIER)", 422);
}

const r2 = (value: number) => Math.round(value * 100) / 100;
const r3 = (value: number) => Math.round(value * 1000) / 1000;

type TaxSnapshot = { subtotal: number; cgst: number; sgst: number; igst: number; roundOff: number };
type NoteInput = {
  kind: NoteKind;
  partyId: number;
  refType: string;
  refId?: number | null;
  refNo?: string | null;
  qty?: number;
  amount: number;
  reason?: string | null;
  date?: Date;
  subtotal?: number;
  cgst?: number;
  sgst?: number;
  igst?: number;
  roundOff?: number;
  salesReturnId?: number | null;
  purchaseReturnId?: number | null;
  /** Explicit ledger side; required for OTHER notes to a BOTH party. */
  side?: string | null;
  /** Return processing already posted its specialized journal. */
  postJournal?: boolean;
};

function taxSnapshot(input: NoteInput, sourceSubtotal?: number, sourceCgst = 0, sourceSgst = 0, sourceIgst = 0, sourceRoundOff = 0): TaxSnapshot {
  const fromSource = sourceSubtotal !== undefined;
  const inputCgst = Number(input.cgst ?? 0);
  const inputSgst = Number(input.sgst ?? 0);
  const inputIgst = Number(input.igst ?? 0);
  const inputRoundOff = Number(input.roundOff ?? 0);
  const resolved = fromSource ? {
    subtotal: r2(sourceSubtotal),
    cgst: r2(sourceCgst),
    sgst: r2(sourceSgst),
    igst: r2(sourceIgst),
    roundOff: r2(sourceRoundOff),
  } : {
    subtotal: r2(input.subtotal ?? (input.amount - inputCgst - inputSgst - inputIgst - inputRoundOff)),
    cgst: r2(inputCgst),
    sgst: r2(inputSgst),
    igst: r2(inputIgst),
    roundOff: r2(inputRoundOff),
  };
  const total = r2(resolved.subtotal + resolved.cgst + resolved.sgst + resolved.igst + resolved.roundOff);
  if (Math.abs(total - r2(input.amount)) > 0.01) {
    throw new HttpError(`Note tax breakdown (${total.toFixed(2)}) must equal the note amount (${r2(input.amount).toFixed(2)})`, 422);
  }
  return resolved;
}

export function noteJournalLines(
  kind: NoteKind,
  isSupplier: boolean,
  amount: number,
  snapshot?: TaxSnapshot,
): JLine[] {
  const total = r2(amount);
  const tax = snapshot ?? { subtotal: total, cgst: 0, sgst: 0, igst: 0, roundOff: 0 };
  const subtotal = r2(tax.subtotal);
  const cgst = r2(tax.cgst);
  const sgst = r2(tax.sgst);
  const igst = r2(tax.igst);
  const roundOff = r2(tax.roundOff);
  if (r2(subtotal + cgst + sgst + igst + roundOff) !== total) {
    throw new HttpError("Note subtotal, GST and round-off must sum to the note total", 422);
  }
  const roundOffLines: JLine[] = roundOff > 0
    ? [{ accountCode: ACC.RoundOff, ...(kind === "CREDIT" ? { debit: roundOff } : { credit: roundOff }) }]
    : roundOff < 0
      ? [{ accountCode: ACC.RoundOff, ...(kind === "CREDIT" ? { credit: Math.abs(roundOff) } : { debit: Math.abs(roundOff) }) }]
      : [];

  if (!isSupplier && kind === "CREDIT") {
    return [
      { accountCode: ACC.Sales, debit: subtotal },
      { accountCode: ACC.Debtors, credit: total },
      ...(cgst > 0 ? [{ accountCode: ACC.OutputCGST, debit: cgst }] : []),
      ...(sgst > 0 ? [{ accountCode: ACC.OutputSGST, debit: sgst }] : []),
      ...(igst > 0 ? [{ accountCode: ACC.OutputIGST, debit: igst }] : []),
      ...roundOffLines,
    ];
  }
  if (!isSupplier) {
    return [
      { accountCode: ACC.Debtors, debit: total },
      { accountCode: ACC.Sales, credit: subtotal },
      ...(cgst > 0 ? [{ accountCode: ACC.OutputCGST, credit: cgst }] : []),
      ...(sgst > 0 ? [{ accountCode: ACC.OutputSGST, credit: sgst }] : []),
      ...(igst > 0 ? [{ accountCode: ACC.OutputIGST, credit: igst }] : []),
      ...roundOffLines,
    ];
  }
  if (kind === "CREDIT") {
    return [
      { accountCode: ACC.Creditors, debit: total },
      { accountCode: ACC.JobworkCharges, credit: subtotal },
      ...(r2(cgst + sgst + igst) > 0 ? [{ accountCode: ACC.InputGST, credit: r2(cgst + sgst + igst) }] : []),
      ...roundOffLines,
    ];
  }
  return [
    { accountCode: ACC.JobworkCharges, debit: subtotal },
    { accountCode: ACC.Creditors, credit: total },
    ...(r2(cgst + sgst + igst) > 0 ? [{ accountCode: ACC.InputGST, debit: r2(cgst + sgst + igst) }] : []),
    ...roundOffLines,
  ];
}

function proratedTax(source: { subtotal: unknown; discount?: unknown; cgst?: unknown; sgst?: unknown; igst?: unknown; gstTotal?: unknown; roundOff?: unknown; total: unknown }, amount: number): TaxSnapshot {
  const total = Number(source.total);
  if (total <= 0) throw new HttpError("Cannot prorate tax from a zero-value source document", 422);
  const ratio = amount / total;
  const cgst = r2(Number(source.cgst ?? 0) * ratio);
  const sgst = r2(Number(source.sgst ?? 0) * ratio);
  const igst = r2(Number(source.igst ?? source.gstTotal ?? 0) * ratio);
  const roundOff = r2(Number(source.roundOff ?? 0) * ratio);
  // Put the paisa residual on taxable value so the note always balances.
  const subtotal = r2(amount - cgst - sgst - igst - roundOff);
  return { subtotal, cgst, sgst, igst, roundOff };
}

async function resolveReference(input: NoteInput, db: DbClient): Promise<{
  refNo: string | null;
  tax: TaxSnapshot;
  salesReturnId?: number;
  purchaseReturnId?: number;
}> {
  const refId = input.refId ?? null;
  if (input.refType === "OTHER") {
    return { refNo: input.refNo ?? null, tax: taxSnapshot(input) };
  }
  if (!refId) throw new HttpError(`${input.refType} notes require a structured source refId`, 422);

  if (input.refType === "JOBWORK") {
    const source = await db.jobworkChallan.findUnique({ where: { id: refId }, select: { number: true, partyId: true } });
    if (!source) throw new HttpError("Jobwork reference not found", 404);
    if (source.partyId !== input.partyId) throw new HttpError("Note party does not match the jobwork challan", 422);
    if (input.refNo && input.refNo !== source.number) throw new HttpError("Reference number does not match the selected jobwork challan", 422);
    return { refNo: source.number, tax: taxSnapshot(input) };
  }

  if (input.refType === "INVOICE") {
    const source = await db.salesInvoice.findUnique({ where: { id: refId }, include: { salesReturns: { where: { status: "PROCESSED" }, select: { total: true } } } });
    if (!source) throw new HttpError("Invoice reference not found", 404);
    if (source.partyId !== input.partyId) throw new HttpError("Note party does not match the invoice", 422);
    if (["DRAFT", "CANCELLED"].includes(source.status)) throw new HttpError("Notes require a posted invoice", 409);
    if (input.refNo && input.refNo !== source.number) throw new HttpError("Reference number does not match the selected invoice", 422);
    // Debit notes raise the receivable; credit notes and returns reduce it. Only a
    // credit note can exceed what is left to adjust.
    const priorNotes = await db.creditDebitNote.groupBy({
      by: ["kind"],
      where: { refType: "INVOICE", refId, status: { not: "CANCELLED" } },
      _sum: { amount: true },
    });
    const priorCredit = Number(priorNotes.find((row) => row.kind === "CREDIT")?._sum.amount ?? 0);
    const priorDebit = Number(priorNotes.find((row) => row.kind === "DEBIT")?._sum.amount ?? 0);
    const alreadyAdjusted = r2(priorCredit - priorDebit + source.salesReturns.reduce((sum, row) => sum + Number(row.total), 0));
    if (input.kind === "CREDIT" && input.amount > r2(Number(source.total) - alreadyAdjusted) + 0.01) {
      throw new HttpError(`Note exceeds the invoice's unadjusted value (${r2(Number(source.total) - alreadyAdjusted).toFixed(2)})`, 422);
    }
    const hasTaxInput = [input.subtotal, input.cgst, input.sgst, input.igst, input.roundOff].some((value) => value !== undefined);
    return { refNo: source.number, tax: hasTaxInput ? taxSnapshot(input) : proratedTax(source, input.amount) };
  }

  if (input.refType === "VENDOR_BILL") {
    const source = await db.vendorBill.findUnique({
      where: { id: refId },
      include: { purchaseReturns: { where: { status: "PROCESSED", billedNet: false }, select: { total: true } } },
    });
    if (!source) throw new HttpError("Vendor bill reference not found", 404);
    if (source.partyId !== input.partyId) throw new HttpError("Note party does not match the vendor bill", 422);
    if (["DRAFT", "CANCELLED"].includes(source.status)) throw new HttpError("Notes require a posted vendor bill", 409);
    if (input.refNo && input.refNo !== source.number) throw new HttpError("Reference number does not match the selected vendor bill", 422);
    const priorNotes = await db.creditDebitNote.aggregate({ where: { refType: "VENDOR_BILL", refId, status: { not: "CANCELLED" } }, _sum: { amount: true } });
    const alreadyAdjusted = r2(
      Number(priorNotes._sum.amount ?? 0) + source.purchaseReturns.reduce((sum, row) => sum + Number(row.total), 0),
    );
    if (input.amount > r2(Number(source.total) - alreadyAdjusted) + 0.01) {
      throw new HttpError("Note exceeds the vendor bill's unadjusted value", 422);
    }
    const hasTaxInput = [input.subtotal, input.cgst, input.sgst, input.igst, input.roundOff].some((value) => value !== undefined);
    return { refNo: source.number, tax: hasTaxInput ? taxSnapshot(input) : proratedTax(source, input.amount) };
  }

  if (input.refType === "SALES_RETURN") {
    const source = await db.salesReturn.findUnique({ where: { id: refId } });
    if (!source) throw new HttpError("Sales return reference not found", 404);
    if (source.partyId !== input.partyId) throw new HttpError("Note party does not match the sales return", 422);
    if (source.status !== "PROCESSED") throw new HttpError("Notes can be linked only after the sales return is processed", 409);
    if (input.kind !== "CREDIT") throw new HttpError("A sales return requires a CREDIT note", 422);
    if (Math.abs(input.amount - Number(source.total)) > 0.01) throw new HttpError("A linked sales-return note must equal the return total", 422);
    if (input.refNo && input.refNo !== source.number) throw new HttpError("Reference number does not match the sales return", 422);
    const existing = await db.creditDebitNote.findFirst({
      where: { OR: [
        { salesReturnId: source.id },
        { refType: "SALES_RETURN", refId: source.id, status: { not: "CANCELLED" } },
      ] },
    });
    if (existing) throw new HttpError(`Sales return already has note ${existing.number}`, 409);
    return {
      refNo: source.number,
      salesReturnId: source.id,
      tax: taxSnapshot(
        input,
        Number(source.subtotal) - Number(source.discount),
        Number(source.cgst),
        Number(source.sgst),
        Number(source.igst),
        Number(source.roundOff),
      ),
    };
  }

  if (input.refType === "PURCHASE_RETURN") {
    const source = await db.purchaseReturn.findUnique({ where: { id: refId } });
    if (!source) throw new HttpError("Purchase return reference not found", 404);
    if (source.partyId !== input.partyId) throw new HttpError("Note party does not match the purchase return", 422);
    if (source.status !== "PROCESSED") throw new HttpError("Notes can be linked only after the purchase return is processed", 409);
    if (input.kind !== "CREDIT") throw new HttpError("A purchase return requires a supplier CREDIT note", 422);
    if (Math.abs(input.amount - Number(source.total)) > 0.01) throw new HttpError("A linked purchase-return note must equal the return total", 422);
    if (input.refNo && input.refNo !== source.number) throw new HttpError("Reference number does not match the purchase return", 422);
    const existing = await db.creditDebitNote.findFirst({
      where: { OR: [
        { purchaseReturnId: source.id },
        { refType: "PURCHASE_RETURN", refId: source.id, status: { not: "CANCELLED" } },
      ] },
    });
    if (existing) throw new HttpError(`Purchase return already has note ${existing.number}`, 409);
    return {
      refNo: source.number,
      purchaseReturnId: source.id,
      tax: taxSnapshot(input, Number(source.subtotal), Number(source.cgst), Number(source.sgst), Number(source.igst)),
    };
  }

  if (input.refType === "GRN") {
    const source = await db.gRN.findUnique({ where: { id: refId }, select: { number: true, partyId: true } });
    if (!source) throw new HttpError("GRN reference not found", 404);
    if (source.partyId !== input.partyId) throw new HttpError("Note party does not match the GRN", 422);
    throw new HttpError("Use a source-linked purchase return instead of a manual GRN note", 409);
  }

  throw new HttpError("Unsupported note reference type", 400);
}

export async function createNoteRecord(input: NoteInput, db: DbClient = prisma): Promise<string> {
  const party = await db.party.findUnique({ where: { id: input.partyId }, select: { id: true, type: true } });
  if (!party) throw new HttpError("Party not found for note", 404);
  const amount = r2(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new HttpError("Note amount must be positive", 422);
  const normalized: NoteInput = { ...input, amount };
  const side = resolveNoteSide(input.refType, party.type, input.side);
  const resolved = await resolveReference(normalized, db);
  const number = await nextNumber(input.kind === "CREDIT" ? "CN" : "DN", db);
  // Date-only document: the caller's date, else today's IST business day.
  const date = input.date ?? businessDay();
  await db.creditDebitNote.create({
    data: {
      number,
      kind: input.kind,
      date,
      partyId: input.partyId,
      refType: input.refType,
      refId: input.refId ?? null,
      refNo: resolved.refNo,
      qty: r3(input.qty ?? 0),
      amount,
      subtotal: resolved.tax.subtotal,
      cgst: resolved.tax.cgst,
      sgst: resolved.tax.sgst,
      igst: resolved.tax.igst,
      roundOff: resolved.tax.roundOff,
      reason: input.reason ?? null,
      side,
      status: "POSTED",
      salesReturnId: resolved.salesReturnId ?? input.salesReturnId ?? null,
      purchaseReturnId: resolved.purchaseReturnId ?? input.purchaseReturnId ?? null,
    },
  });
  if (input.postJournal !== false) {
    await postJournal(
      date,
      `${input.kind === "CREDIT" ? "Credit" : "Debit"} note ${number} (${input.refType}${resolved.refNo ? " " + resolved.refNo : ""})`,
      noteJournalLines(input.kind, side === "SUPPLIER", amount, resolved.tax),
      db,
    );
  }
  // Invoice-linked notes change what the customer owes (outstanding/status).
  if (input.refType === "INVOICE" && input.refId) await recalcInvoiceStatus(input.refId, db);
  return number;
}
