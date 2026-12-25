import type { PartyType, Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, bad, HttpError, isRecord, ok, posInt } from "@/lib/api";
import { partyTypeSchema } from "@/lib/validation";
import {
  BANK_ACCOUNT_TYPES, GST_REG_TYPES, GST_STATES, MSME_TYPES, PARTY_CATEGORIES, TDS_SECTIONS,
  checkGstin, fieldError,
} from "@/lib/partyMaster";
import { r2 } from "./helpers";
import { auditMasterUpdate, PARTY_AUDIT_KEYS, partyAuditSnapshot } from "./masterAudit";

/**
 * A validation failure tied to one form field: the party form highlights `field`.
 * createParty/updateParty turn it into `{ error, field }` with the HTTP status.
 */
export class PartyFieldError extends HttpError {
  readonly field: string;
  constructor(field: string, message: string, status = 422) {
    super(message, status);
    this.field = field;
  }
}

function fail(field: string, message: string, status = 422): never {
  throw new PartyFieldError(field, message, status);
}

function fieldErrorResponse(err: unknown): Response | null {
  if (err instanceof PartyFieldError) return NextResponse.json({ error: err.message, field: err.field }, { status: err.status });
  return null;
}

/** Plain text columns accepted from the party form (trimmed; "" clears on update). */
const TEXT_FIELDS = [
  "legalName", "nickName", "contactPerson", "email", "phone", "mobile", "altPhone", "website", "panNo", "tanNo", "cinNo",
  "udyamNo", "addressLine", "addressLine2", "city", "district", "pincode", "country", "shipName", "shipAddressLine",
  "shipAddressLine2", "shipCity", "shipPincode", "shipGstin", "paymentTerms", "transporterName", "bankName",
  "bankAccountName", "bankAccountNo", "bankIfsc", "bankBranch", "upiId", "msebNo", "tallyLedgerName", "remarks",
] as const;
type TextField = (typeof TEXT_FIELDS)[number];

const MAX_LEN: Partial<Record<TextField, number>> = { remarks: 2000, paymentTerms: 500, nickName: 60, pincode: 10, shipPincode: 10 };
const FIELD_LABEL: Partial<Record<TextField, string>> = {
  legalName: "Legal name", nickName: "Nick name", contactPerson: "Contact person", addressLine: "Address", addressLine2: "Address line 2",
  shipName: "Ship-to name", shipAddressLine: "Shipping address", shipAddressLine2: "Shipping address line 2", shipCity: "Shipping city",
  paymentTerms: "Payment terms", transporterName: "Transporter", bankName: "Bank name", bankAccountName: "Account holder name",
  bankBranch: "Branch", msebNo: "MSEB consumer no.", tallyLedgerName: "Tally ledger name", remarks: "Notes",
};
const UPPER: TextField[] = ["panNo", "tanNo", "cinNo", "udyamNo", "bankIfsc", "shipGstin"];
const VALIDATED: TextField[] = ["email", "phone", "mobile", "altPhone", "website", "panNo", "tanNo", "cinNo", "udyamNo", "pincode", "shipPincode", "bankIfsc", "bankAccountNo", "upiId"];

function pickEnum(raw: unknown, allowed: readonly { value: string }[], label: string, field: string): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  const v = String(raw).trim().toUpperCase();
  if (!allowed.some((o) => o.value === v)) fail(field, `Invalid ${label}`);
  return v;
}

/** Strict number from the form ("1,20,000" allowed); a non-number is a field error, never a silent 0. */
function numberOf(raw: unknown, field: string, label: string): number {
  const n = typeof raw === "number" ? raw : Number(String(raw).replace(/[,\s₹]/g, ""));
  if (!Number.isFinite(n)) fail(field, `${label} must be a number`);
  return n;
}

function boolOf(raw: unknown): boolean | undefined {
  if (raw === undefined) return undefined;
  return raw === true || raw === "true" || raw === "1" || raw === "YES" || raw === "on";
}

function stateOf(raw: unknown, label: string, field: string): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  const n = posInt(raw);
  if (!n || !GST_STATES[n]) fail(field, `Invalid ${label}`);
  return n;
}

/** Next free C-/S-/B- code; the counter starts after the highest existing numeric code of that prefix. */
export async function nextPartyCode(type: PartyType, db: DbClient = prisma): Promise<string> {
  const prefix = type === "CUSTOMER" ? "C" : type === "SUPPLIER" ? "S" : "B";
  const key = `PARTY-${prefix}`;
  const existingSeq = await db.numberSequence.findUnique({ where: { key } });
  if (!existingSeq) {
    const rows = await db.party.findMany({ where: { code: { startsWith: `${prefix}-` } }, select: { code: true } });
    const max = rows.reduce((m, r) => Math.max(m, Number(r.code.slice(prefix.length + 1)) || 0), 0);
    await db.numberSequence.upsert({ where: { key }, update: {}, create: { key, current: max } });
  }
  for (let guard = 0; guard < 50; guard++) {
    const seq = await db.numberSequence.update({ where: { key }, data: { current: { increment: 1 } } });
    const code = `${prefix}-${String(seq.current).padStart(4, "0")}`;
    const taken = await db.party.findUnique({ where: { code }, select: { id: true } });
    if (!taken) return code;
  }
  throw new HttpError("Could not allocate a party code; set one manually", 409);
}

type ContactInput = { id?: number; name: string; designation: string | null; department: string | null; email: string | null; phone: string | null; isPrimary: boolean };

function parseContacts(raw: unknown): ContactInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) fail("contacts", "contacts must be a list", 400);
  if (raw.length > 50) fail("contacts", "At most 50 contacts per party");
  const out: ContactInput[] = [];
  raw.forEach((c, i) => {
    if (!isRecord(c)) return;
    const s = (k: string) => (typeof c[k] === "string" ? (c[k] as string).trim() : "");
    const name = s("name");
    const anything = ["name", "designation", "department", "email", "phone"].some((k) => s(k));
    if (!anything) return;
    if (!name) fail("contacts", `Contact ${i + 1}: name is required`);
    const email = s("email").toLowerCase();
    const phone = s("phone");
    const emailErr = fieldError("email", email);
    if (emailErr) fail("contacts", `Contact ${i + 1}: ${emailErr}`);
    const phoneErr = fieldError("phone", phone);
    if (phoneErr) fail("contacts", `Contact ${i + 1}: ${phoneErr}`);
    out.push({
      id: posInt(c.id) ?? undefined, name: name.slice(0, 150), designation: s("designation").slice(0, 100) || null,
      department: s("department").slice(0, 100) || null, email: email || null, phone: phone || null,
      isPrimary: c.isPrimary === true || c.isPrimary === "true",
    });
  });
  if (out.filter((c) => c.isPrimary).length > 1) fail("contacts", "Only one contact can be primary");
  if (out.length && !out.some((c) => c.isPrimary)) out[0].isPrimary = true;
  return out;
}

type Current = Prisma.PartyGetPayload<object> | null;

/**
 * Validate the party form body and build the Prisma data. `current` is the stored row on
 * update (fields absent from the body keep their stored values for cross-field checks).
 */
function buildPartyData(body: Record<string, unknown>, current: Current): Prisma.PartyUncheckedCreateInput & Record<string, unknown> {
  const data: Record<string, unknown> = {};
  const isCreate = !current;

  if (body.name !== undefined || isCreate) {
    const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
    if (!name) fail("name", "Party name is required");
    if (name.length > 200) fail("name", "Party name must be at most 200 characters");
    data.name = name;
  }
  if (body.type !== undefined || isCreate) {
    const tp = partyTypeSchema.safeParse(body.type ?? "CUSTOMER");
    if (!tp.success) fail("type", "Invalid party type");
    data.type = tp.data;
  }

  for (const f of TEXT_FIELDS) {
    const raw = body[f];
    if (raw === undefined) continue;
    let v = raw === null ? "" : String(raw).trim();
    if (UPPER.includes(f)) v = v.toUpperCase();
    if (f === "bankAccountNo") v = v.replace(/\s/g, "");
    if (f === "email") v = v.toLowerCase();
    const max = MAX_LEN[f] ?? 200;
    if (v.length > max) fail(f, `${FIELD_LABEL[f] ?? f} must be at most ${max} characters`);
    if (v && VALIDATED.includes(f)) {
      const err = fieldError(f, v);
      if (err) fail(f, err);
    }
    data[f] = v || null;
  }
  if (body.bankAccountNoConfirm !== undefined && body.bankAccountNo !== undefined) {
    const a = String(body.bankAccountNo ?? "").replace(/\s/g, "");
    const b = String(body.bankAccountNoConfirm ?? "").replace(/\s/g, "");
    if (a !== b) fail("bankAccountNoConfirm", "The two account numbers do not match — please re-enter");
  }

  const category = pickEnum(body.category, PARTY_CATEGORIES, "party category", "category");
  if (category !== undefined) data.category = category;
  const gstRegType = pickEnum(body.gstRegType, GST_REG_TYPES, "GST registration type", "gstRegType");
  if (gstRegType !== undefined) data.gstRegType = gstRegType ?? "REGULAR";
  const msmeType = pickEnum(body.msmeType, MSME_TYPES, "MSME category", "msmeType");
  if (msmeType !== undefined) data.msmeType = msmeType;
  const bankAccountType = pickEnum(body.bankAccountType, BANK_ACCOUNT_TYPES, "bank account type", "bankAccountType");
  if (bankAccountType !== undefined) data.bankAccountType = bankAccountType;
  const tdsSection = pickEnum(body.tdsSection, TDS_SECTIONS, "TDS section", "tdsSection");
  if (tdsSection !== undefined) data.tdsSection = tdsSection;

  for (const k of ["shipSameAsBilling", "tdsApplicable", "tcsApplicable", "isActive"] as const) {
    const b = boolOf(body[k]);
    if (b !== undefined) data[k] = b;
  }

  const shipStateCode = stateOf(body.shipStateCode, "shipping state", "shipStateCode");
  if (shipStateCode !== undefined) data.shipStateCode = shipStateCode;

  // ── GST: GSTIN state prefix wins; a contradicting explicit state code is rejected ──
  const gstinRaw = body.gstin;
  const merged = <T,>(k: string, fallback: T): T => (data[k] !== undefined ? (data[k] as T) : ((current as Record<string, unknown> | null)?.[k] as T) ?? fallback);
  if (gstinRaw !== undefined) {
    const g = gstinRaw === null ? "" : String(gstinRaw).trim().toUpperCase();
    if (g) {
      const changed = !current || current.gstin !== g;
      const res = checkGstin(g, changed);
      if (!res.ok) fail("gstin", res.error);
      data.gstin = g;
      const explicit = stateOf(body.stateCode, "GST state code", "stateCode");
      if (explicit && explicit !== res.stateCode) {
        fail("stateCode", `GST state code ${String(explicit).padStart(2, "0")} does not match the GSTIN state ${String(res.stateCode).padStart(2, "0")}`);
      }
      data.stateCode = res.stateCode;
      const pan = merged<string | null>("panNo", null);
      if (!pan) data.panNo = res.pan;
      else if (pan !== res.pan) fail("panNo", `PAN ${pan} does not match the PAN inside the GSTIN (${res.pan})`);
    } else {
      data.gstin = null;
      const explicit = stateOf(body.stateCode, "GST state code", "stateCode");
      if (explicit !== undefined) data.stateCode = explicit;
    }
  } else if (body.stateCode !== undefined) {
    const explicit = stateOf(body.stateCode, "GST state code", "stateCode");
    const storedGstin = current?.gstin;
    if (storedGstin && explicit && Number(storedGstin.slice(0, 2)) !== explicit) {
      fail("stateCode", "GST state code does not match the party's GSTIN");
    }
    data.stateCode = explicit ?? null;
  }
  if (gstRegType === undefined) {
    // Clients that do not send a registration type (imports, older API callers): infer it
    // from the GSTIN instead of rejecting. An explicit, inconsistent type is still a 422 below.
    const storedType = current?.gstRegType ?? "REGULAR";
    const storedRegistered = storedType === "REGULAR" || storedType === "COMPOSITION" || storedType === "SEZ";
    if (isCreate) data.gstRegType = data.gstin ? "REGULAR" : "UNREGISTERED";
    else if (data.gstin !== undefined) {
      if (data.gstin && !storedRegistered) data.gstRegType = "REGULAR";
      if (!data.gstin && storedRegistered) data.gstRegType = "UNREGISTERED";
    }
  }
  const regType = merged<string>("gstRegType", "REGULAR");
  const gstin = merged<string | null>("gstin", null);
  if ((regType === "REGULAR" || regType === "COMPOSITION" || regType === "SEZ") && !gstin) {
    fail("gstin", "GSTIN is required for a GST-registered party (choose Unregistered / Consumer / Overseas otherwise)");
  }
  if ((regType === "UNREGISTERED" || regType === "CONSUMER" || regType === "OVERSEAS") && gstin) {
    fail("gstRegType", `A party with a GSTIN cannot be ${regType.toLowerCase()} — set the registration type to Regular, Composition or SEZ`);
  }
  const shipGstin = merged<string | null>("shipGstin", null);
  if (shipGstin && data.shipGstin !== undefined) {
    const res = checkGstin(shipGstin, !current || current.shipGstin !== shipGstin);
    if (!res.ok) fail("shipGstin", `Shipping ${res.error}`);
    data.shipStateCode = res.stateCode;
  }

  // ── credit / opening balance ──
  if (body.creditLimit !== undefined && body.creditLimit !== "" && body.creditLimit !== null) {
    const v = r2(numberOf(body.creditLimit, "creditLimit", "Credit limit"));
    if (v < 0) fail("creditLimit", "Credit limit cannot be negative");
    data.creditLimit = v;
  } else if (isCreate) data.creditLimit = 0;
  if (body.creditDays !== undefined && body.creditDays !== "" && body.creditDays !== null) {
    const v = numberOf(body.creditDays, "creditDays", "Credit days");
    if (!Number.isInteger(v) || v < 0 || v > 3650) fail("creditDays", "Credit days must be a whole number between 0 and 3650");
    data.creditDays = v;
  } else if (isCreate) data.creditDays = 0;
  if (body.discountPct !== undefined) {
    if (body.discountPct === "" || body.discountPct === null) data.discountPct = null;
    else {
      const v = r2(numberOf(body.discountPct, "discountPct", "Discount %"));
      if (v < 0 || v > 100) fail("discountPct", "Discount % must be between 0 and 100");
      data.discountPct = v;
    }
  }
  if (body.openingBalance !== undefined && body.openingBalance !== "" && body.openingBalance !== null) {
    const v = r2(numberOf(body.openingBalance, "openingBalance", "Opening balance"));
    if (v < 0) fail("openingBalance", "Enter the opening balance as a positive amount and pick Dr or Cr");
    data.openingBalance = v;
  } else if (body.openingBalance === "" && !isCreate) data.openingBalance = 0;
  if (body.openingBalanceType !== undefined) {
    const t = String(body.openingBalanceType).toUpperCase();
    if (t !== "DR" && t !== "CR") fail("openingBalanceType", "Opening balance type must be Dr or Cr");
    data.openingBalanceType = t;
  } else if (isCreate) {
    // Suppliers usually open with an amount we owe them (Cr); customers with an amount they owe us (Dr).
    data.openingBalanceType = data.type === "SUPPLIER" ? "CR" : "DR";
  }

  // ── cross-field rules ──
  const acct = merged<string | null>("bankAccountNo", null);
  const ifsc = merged<string | null>("bankIfsc", null);
  if (acct && !ifsc) fail("bankIfsc", "Enter the IFSC code for the bank account");
  if (!acct && ifsc) fail("bankAccountNo", "Enter the bank account number for the IFSC code");
  if (acct && !merged<string | null>("bankName", null)) fail("bankName", "Enter the bank name for the bank account");
  if (merged<boolean>("tdsApplicable", false) && !merged<string | null>("tdsSection", null)) {
    fail("tdsSection", "Pick the TDS section when TDS is applicable");
  }
  if (merged<string | null>("udyamNo", null) && !merged<string | null>("msmeType", null)) {
    fail("msmeType", "Pick the MSME category (Micro / Small / Medium) for the Udyam number");
  }
  if (!merged<boolean>("shipSameAsBilling", true)) {
    if (!merged<string | null>("shipAddressLine", null)) fail("shipAddressLine", "Enter the shipping address (or tick 'same as billing')");
    if (!merged<string | null>("shipCity", null)) fail("shipCity", "Enter the shipping city (or tick 'same as billing')");
  }
  return data as Prisma.PartyUncheckedCreateInput & Record<string, unknown>;
}

async function checkSalesperson(raw: unknown, db: DbClient): Promise<number | null | undefined> {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  const id = posInt(raw);
  if (!id) fail("salespersonId", "Invalid salesperson");
  const u = await db.user.findFirst({ where: { id, isActive: true, role: { not: "VENDOR" } }, select: { id: true } });
  if (!u) fail("salespersonId", "Salesperson must be an active internal user");
  return id;
}

/**
 * Upsert the party's contact persons. A contact removed from the form is deleted, unless CRM
 * history points at it (deals, tasks, activities): then it is only detached from the party
 * (keeping the company name) so that history is not lost.
 */
async function syncContacts(partyId: number, contacts: ContactInput[], db: DbClient, ownerId: number, partyName: string) {
  const existing = await db.contact.findMany({ where: { partyId }, select: { id: true } });
  const keep = new Set<number>();
  for (const c of contacts) {
    const fields = { name: c.name, designation: c.designation, department: c.department, email: c.email, phone: c.phone, isPrimary: c.isPrimary };
    if (c.id && existing.some((e) => e.id === c.id)) {
      await db.contact.update({ where: { id: c.id }, data: fields });
      keep.add(c.id);
    } else {
      const created = await db.contact.create({ data: { ...fields, partyId, ownerId, company: partyName } });
      keep.add(created.id);
    }
  }
  const remove = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
  if (!remove.length) return;
  const linked = await db.contact.findMany({
    where: { id: { in: remove }, OR: [{ deals: { some: {} } }, { tasks: { some: {} } }, { activities: { some: {} } }] },
    select: { id: true },
  });
  const linkedIds = linked.map((c) => c.id);
  if (linkedIds.length) {
    await db.contact.updateMany({ where: { id: { in: linkedIds } }, data: { partyId: null, isPrimary: false, company: partyName } });
  }
  const deletable = remove.filter((id) => !linkedIds.includes(id));
  if (deletable.length) await db.contact.deleteMany({ where: { id: { in: deletable }, partyId } });
}

/** Other parties already using a GSTIN (branches in one state share it — allowed, but worth a warning). */
export async function partiesUsingGstin(gstin: string, excludeId: number | null, db: DbClient = prisma) {
  const g = gstin.trim().toUpperCase();
  if (!g) return [];
  return db.party.findMany({
    where: { gstin: g, ...(excludeId ? { id: { not: excludeId } } : {}) },
    orderBy: { name: "asc" },
    take: 10,
    select: { id: true, code: true, name: true, type: true, city: true, stateCode: true, isActive: true },
  });
}

const PARTY_CODE_RE = /^[A-Z0-9][A-Z0-9/_-]{1,29}$/;

async function documentCounts(id: number, db: DbClient) {
  const [invoices, salesOrders, purchaseOrders, vendorBills] = await Promise.all([
    db.salesInvoice.count({ where: { partyId: id } }),
    db.salesOrder.count({ where: { partyId: id } }),
    db.purchaseOrder.count({ where: { partyId: id } }),
    db.vendorBill.count({ where: { partyId: id } }),
  ]);
  return { sales: invoices + salesOrders, purchases: purchaseOrders + vendorBills };
}

export async function createParty(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  try {
    const data = buildPartyData(body, null);
    const contacts = parseContacts(body.contacts) ?? [];
    const row = await prisma.$transaction(async (tx) => {
      const salespersonId = await checkSalesperson(body.salespersonId, tx);
      const manual = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
      if (manual && !PARTY_CODE_RE.test(manual)) fail("code", "Party code may use letters, digits, / _ - (2–30 characters)");
      if (manual && (await tx.party.findUnique({ where: { code: manual }, select: { id: true } }))) fail("code", `Party code ${manual} is already used`, 409);
      const code = manual || (await nextPartyCode(data.type as PartyType, tx));
      const created = await tx.party.create({ data: { ...data, code, salespersonId: salespersonId ?? null } as Prisma.PartyUncheckedCreateInput });
      if (contacts.length) await syncContacts(created.id, contacts, tx, user.id, created.name);
      await audit(user.email, "CREATE", "Party", created.id, tx);
      return created;
    });
    return ok({ id: row.id, code: row.code });
  } catch (err) {
    const res = fieldErrorResponse(err);
    if (res) return res;
    throw err;
  }
}

export async function updateParty(rawId: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const id = posInt(rawId);
  if (!id) return bad("Invalid party id");
  const current = await prisma.party.findUnique({ where: { id } });
  if (!current) return bad("Party not found", 404);
  try {
    const data = buildPartyData(body, current);
    const contacts = parseContacts(body.contacts);
    if (data.type && data.type !== current.type) {
      // A party with documents on one side cannot drop that side (switch to Customer & Supplier instead).
      const counts = await documentCounts(id, prisma);
      if (data.type === "CUSTOMER" && counts.purchases > 0) fail("type", "This party has purchase orders / vendor bills — use type Customer & Supplier", 409);
      if (data.type === "SUPPLIER" && counts.sales > 0) fail("type", "This party has sales orders / invoices — use type Customer & Supplier", 409);
    }
    if (body.code !== undefined) {
      const code = String(body.code ?? "").trim().toUpperCase();
      if (code && code !== current.code) {
        if (!PARTY_CODE_RE.test(code)) fail("code", "Party code may use letters, digits, / _ - (2–30 characters)");
        if (await prisma.party.findUnique({ where: { code }, select: { id: true } })) fail("code", `Party code ${code} is already used`, 409);
        data.code = code;
      }
    }
    await prisma.$transaction(async (tx) => {
      const salespersonId = await checkSalesperson(body.salespersonId, tx);
      const before = await partyAuditSnapshot(tx, id, Boolean(contacts));
      const updated = await tx.party.update({ where: { id }, data: { ...data, ...(salespersonId !== undefined ? { salespersonId } : {}) } as Prisma.PartyUncheckedUpdateInput });
      if (contacts) await syncContacts(id, contacts, tx, user.id, updated.name);
      await auditMasterUpdate(tx, user, "Party", id, before, await partyAuditSnapshot(tx, id, Boolean(contacts)), PARTY_AUDIT_KEYS);
    });
    return ok({ id });
  } catch (err) {
    const res = fieldErrorResponse(err);
    if (res) return res;
    throw err;
  }
}
