import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit } from "@/lib/api";
import { diffFields, hasChanges, type FieldDiff } from "@/lib/auditTrail";

/**
 * Round 3 · A2 auditTrail: field-level diffs for master-data edits (party, item, company).
 *
 * The update handlers read the row inside their transaction before writing, then call
 * `auditMasterUpdate()`, which stores `diffFields(before, after, keys)` as AuditLog.details
 * (with the acting userId). The history panel (<AuditHistory>) and /settings/audit render it.
 */

/** Party columns the party form can change (parties.ts buildPartyData), plus the contact list. */
export const PARTY_AUDIT_KEYS = [
  "code", "name", "type", "legalName", "nickName", "category", "contactPerson", "email", "phone", "mobile", "altPhone", "website",
  "gstRegType", "gstin", "stateCode", "panNo", "tanNo", "cinNo", "msmeType", "udyamNo",
  "addressLine", "addressLine2", "city", "district", "pincode", "country",
  "shipSameAsBilling", "shipName", "shipAddressLine", "shipAddressLine2", "shipCity", "shipStateCode", "shipPincode", "shipGstin",
  "creditLimit", "creditDays", "discountPct", "paymentTerms", "openingBalance", "openingBalanceType", "transporterName", "salespersonId",
  "bankName", "bankAccountName", "bankAccountNo", "bankIfsc", "bankBranch", "bankAccountType", "upiId",
  "tdsApplicable", "tdsSection", "tcsApplicable", "msebNo", "tallyLedgerName", "remarks", "isActive",
  "contacts",
] as const;

/** Item columns the item form can change (items.ts buildItemData), plus the round-2 tracking flags. */
export const ITEM_AUDIT_KEYS = [
  "code", "name", "type", "description", "categoryId", "uomId", "hsnCode", "gstRate", "purchaseRate", "saleRate", "standardCost", "mrp",
  "minStock", "maxStock", "reorderQty", "leadTimeDays", "weightKg", "metal", "shape", "size", "partNo", "drawingNo", "brand", "barcode",
  "altUom", "altFactor", "rack", "qcRequired", "preferredVendorId", "lotTracked", "serialTracked", "shelfLifeDays", "remarks", "isActive",
] as const;

/** Company profile columns edited through PUT /company/:id (masters.ts updateMaster "company"). */
export const COMPANY_AUDIT_KEYS = [
  "name", "gstin", "stateCode", "addressLine", "city", "pincode", "email", "phone",
  // Round 6: profile and default document terms
  "pan", "website", "quotationTerms", "salesOrderTerms", "invoiceTerms", "purchaseOrderTerms", "invoiceFooter",
] as const;

/** Longest text kept per side of one changed field, so a diff of long notes stays inside the 8000-character details cap. */
export const DIFF_TEXT_MAX = 500;

function clip(v: unknown): unknown {
  return typeof v === "string" && v.length > DIFF_TEXT_MAX ? `${v.slice(0, DIFF_TEXT_MAX)}…` : v;
}

/** The diff with long text values clipped (DIFF_TEXT_MAX characters per side). */
export function clipDiff(diff: FieldDiff): FieldDiff {
  const out: FieldDiff = {};
  for (const [k, c] of Object.entries(diff)) out[k] = { from: clip(c.from), to: clip(c.to) };
  return out;
}

/**
 * Write the UPDATE audit row of a master record with its field diff (`{ field: { from, to } }`).
 * A save that changed nothing still leaves an UPDATE row, with no details. Returns the diff.
 */
export async function auditMasterUpdate(
  db: DbClient,
  user: Pick<SessionUser, "id" | "email">,
  entity: string,
  id: number,
  before: object | null | undefined,
  after: object | null | undefined,
  keys: readonly string[],
): Promise<FieldDiff> {
  const diff = clipDiff(diffFields(before, after, keys));
  await audit(user.email, "UPDATE", entity, id, db, { userId: user.id, details: hasChanges(diff) ? diff : undefined });
  return diff;
}

/** One line per contact person, sorted, e.g. "Ravi Patil · Purchase · ravi@example.test · 98xxxxxx · primary". */
export async function partyContactLines(db: DbClient, partyId: number): Promise<string[]> {
  const rows = await db.contact.findMany({
    where: { partyId },
    orderBy: [{ isPrimary: "desc" }, { name: "asc" }, { id: "asc" }],
    select: { name: true, designation: true, department: true, email: true, phone: true, isPrimary: true },
  });
  return rows.map((c) =>
    [c.name, c.designation, c.department, c.email, c.phone, c.isPrimary ? "primary" : null].filter((x) => x !== null && x !== "").join(" · "),
  );
}

/**
 * The party as the diff sees it: the stored row plus, when the save touched them, its contacts.
 * `contacts` stays undefined otherwise, so diffFields skips it.
 */
export async function partyAuditSnapshot(
  db: DbClient,
  partyId: number,
  withContacts: boolean,
): Promise<(Prisma.PartyGetPayload<object> & { contacts?: string[] }) | null> {
  const row = await db.party.findUnique({ where: { id: partyId } });
  if (!row) return null;
  return withContacts ? { ...row, contacts: await partyContactLines(db, partyId) } : row;
}

/**
 * Keep the vendor price list (ItemVendor.isPreferred) in step with Item.preferredVendorId, in the
 * caller's transaction: a set vendor gets (or keeps) its ItemVendor row marked preferred and every
 * other vendor row of the item is unmarked; a cleared vendor unmarks all of the item's rows.
 * MRP's vendor fallback, the vendor price list and the PO defaults read isPreferred.
 */
export async function syncPreferredVendorTx(db: DbClient, itemId: number, vendorId: number | null): Promise<void> {
  if (vendorId) {
    await db.itemVendor.upsert({
      where: { itemId_partyId: { itemId, partyId: vendorId } },
      create: { itemId, partyId: vendorId, isPreferred: true },
      update: { isPreferred: true },
    });
    await db.itemVendor.updateMany({ where: { itemId, partyId: { not: vendorId } }, data: { isPreferred: false } });
  } else {
    await db.itemVendor.updateMany({ where: { itemId }, data: { isPreferred: false } });
  }
}

/** PUT /company/:id body → update + diff audit in one transaction (masters.ts "company" case). */
export async function updateCompanyAudited(
  companyId: number,
  data: Prisma.CompanyUpdateInput,
  user: Pick<SessionUser, "id" | "email">,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const before = await tx.company.findUnique({ where: { id: companyId } });
    const after = await tx.company.update({ where: { id: companyId }, data });
    await auditMasterUpdate(tx, user, "Company", companyId, before, after, COMPANY_AUDIT_KEYS);
  });
}
