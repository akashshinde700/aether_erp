import type { ItemType, Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, bad, dateOf, HttpError, ok, posInt } from "@/lib/api";
import { notifyUsers } from "@/lib/notify";
import { hsnApproverGate, hsnApproverIds } from "@/lib/scoping";
import { hsnCodeSchema, itemTypeSchema, parseBool } from "@/lib/validation";
import { r2, r3 } from "./helpers";
import { auditMasterUpdate, ITEM_AUDIT_KEYS, syncPreferredVendorTx } from "./masterAudit";
import { can } from "@/lib/permissions";
import { isStandardGstRate } from "@/lib/gst-tally";
import { createPostedOpeningTx } from "./stockEntryFlow";

/**
 * Item master create / update (extended master: part & drawing numbers, make, barcode,
 * reorder policy, lead time, standard cost, MRP, alternate unit, rack, QC flag and the
 * preferred vendor). HSN codes keep the approval flow: only an HSN approver writes the
 * code onto the item; anyone else opens / updates an approval task.
 */

export class ItemFieldError extends HttpError {
  readonly field: string;
  constructor(field: string, message: string, status = 422) {
    super(message, status);
    this.field = field;
  }
}

function fail(field: string, message: string, status = 422): never {
  throw new ItemFieldError(field, message, status);
}

function fieldErrorResponse(err: unknown): Response | null {
  if (err instanceof ItemFieldError) return NextResponse.json({ error: err.message, field: err.field }, { status: err.status });
  return null;
}

/** Free-text columns; "" clears the value on update. */
const TEXT_FIELDS = [
  "description", "metal", "shape", "size", "partNo", "drawingNo", "brand", "barcode", "altUom", "rack", "remarks",
] as const;
type TextField = (typeof TEXT_FIELDS)[number];
const MAX_LEN: Record<TextField, number> = {
  description: 1000, metal: 60, shape: 60, size: 60, partNo: 80, drawingNo: 80, brand: 80, barcode: 64, altUom: 20, rack: 40, remarks: 2000,
};
const LABEL: Record<TextField, string> = {
  description: "Description", metal: "Metal", shape: "Shape", size: "Size", partNo: "Part no.", drawingNo: "Drawing no.",
  brand: "Brand / make", barcode: "Barcode", altUom: "Alternate unit", rack: "Rack / bin", remarks: "Remarks",
};

/** Numeric columns: [field, label, decimals, allowNull]. */
const NUMBER_FIELDS = [
  ["gstRate", "GST %", 2],
  ["purchaseRate", "Purchase rate", 2],
  ["saleRate", "Sale rate", 2],
  ["minStock", "Min stock", 3],
  ["maxStock", "Max stock", 3],
  ["reorderQty", "Reorder quantity", 3],
  ["weightKg", "Weight per piece", 3],
  ["standardCost", "Standard cost", 2],
  ["mrp", "MRP", 2],
  ["altFactor", "Alternate unit factor", 4],
] as const;
type NumberField = (typeof NUMBER_FIELDS)[number][0];
/** Columns that are NOT NULL in the schema (blank → default instead of null). */
const NUMBER_DEFAULT: Partial<Record<NumberField, number>> = { gstRate: 18, minStock: 0 };

const CODE_RE = /^[A-Z0-9][A-Z0-9/_.-]{1,39}$/;
const CODE_PREFIX: Record<ItemType, string> = {
  RAW_MATERIAL: "RM", SEMI_FINISHED: "SF", FINISHED: "FG", CONSUMABLE: "CON", SERVICE: "SRV",
};

function strictNumber(raw: unknown, field: string, label: string): number {
  const n = typeof raw === "number" ? raw : Number(String(raw).replace(/[,\s₹]/g, ""));
  if (!Number.isFinite(n)) fail(field, `${label} must be a number`);
  return n;
}

/** Next free RM-0001 / FG-0001 … code for an item type (counter starts after the highest existing one). */
export async function nextItemCode(type: ItemType, db: DbClient = prisma): Promise<string> {
  const prefix = CODE_PREFIX[type] ?? "ITEM";
  const key = `ITEM-${prefix}`;
  const seq = await db.numberSequence.findUnique({ where: { key } });
  if (!seq) {
    const rows = await db.item.findMany({ where: { code: { startsWith: `${prefix}-` } }, select: { code: true } });
    const pattern = new RegExp(`^${prefix}-(\\d+)$`);
    const max = rows.reduce((m, r) => Math.max(m, Number(pattern.exec(r.code)?.[1] ?? 0)), 0);
    await db.numberSequence.upsert({ where: { key }, update: {}, create: { key, current: max } });
  }
  for (let guard = 0; guard < 50; guard++) {
    const next = await db.numberSequence.update({ where: { key }, data: { current: { increment: 1 } } });
    const code = `${prefix}-${String(next.current).padStart(4, "0")}`;
    const taken = await db.item.findUnique({ where: { code }, select: { id: true } });
    if (!taken) return code;
  }
  throw new HttpError("Could not allocate an item code; enter one manually", 409);
}

type Current = Prisma.ItemGetPayload<object> | null;

/** Validate the item form body into Prisma data (fields absent from the body are left untouched on update). */
async function buildItemData(body: Record<string, unknown>, current: Current, db: DbClient): Promise<Record<string, unknown>> {
  const data: Record<string, unknown> = {};
  const isCreate = !current;

  if (body.name !== undefined || isCreate) {
    const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
    if (!name) fail("name", "Item name is required");
    if (name.length > 200) fail("name", "Item name must be at most 200 characters");
    data.name = name;
  }
  if (body.type !== undefined || isCreate) {
    const parsed = itemTypeSchema.safeParse(body.type === "" || body.type == null ? "RAW_MATERIAL" : body.type);
    if (!parsed.success) fail("type", "Invalid item type");
    data.type = parsed.data;
  }

  for (const f of TEXT_FIELDS) {
    const raw = body[f];
    if (raw === undefined) continue;
    let v = raw === null ? "" : String(raw).trim();
    if (f === "barcode") v = v.replace(/\s/g, "");
    if (v.length > MAX_LEN[f]) fail(f, `${LABEL[f]} must be at most ${MAX_LEN[f]} characters`);
    data[f] = v || null;
  }

  for (const [f, label, decimals] of NUMBER_FIELDS) {
    const raw = body[f];
    if (raw === undefined) continue;
    if (raw === "" || raw === null) {
      if (NUMBER_DEFAULT[f] !== undefined) {
        if (isCreate) data[f] = NUMBER_DEFAULT[f];
      } else data[f] = null;
      continue;
    }
    const n = strictNumber(raw, f, label);
    const v = decimals === 2 ? r2(n) : decimals === 3 ? r3(n) : Math.round(n * 10000) / 10000;
    if (v < 0) fail(f, `${label} cannot be negative`);
    if (f === "gstRate" && v > 100) fail(f, "GST rate must be between 0 and 100");
    // Round 6: a rate outside the notified GST slabs needs an explicit confirmation (typo guard).
    if (f === "gstRate" && !isStandardGstRate(v) && v !== Number(current?.gstRate ?? NaN) && !parseBool(body.nonStandardGstRate)) {
      fail(f, `${v}% is not a standard GST rate — pick one from the list, or confirm the non-standard rate`, 400);
    }
    if (f === "altFactor" && v === 0) fail(f, "Alternate unit factor must be more than 0");
    data[f] = v;
  }
  if (isCreate && data.gstRate === undefined) data.gstRate = 18;
  if (isCreate && data.minStock === undefined) data.minStock = 0;

  if (body.leadTimeDays !== undefined) {
    if (body.leadTimeDays === "" || body.leadTimeDays === null) data.leadTimeDays = null;
    else {
      const v = strictNumber(body.leadTimeDays, "leadTimeDays", "Lead time");
      if (!Number.isInteger(v) || v < 0 || v > 3650) fail("leadTimeDays", "Lead time must be a whole number of days (0–3650)");
      data.leadTimeDays = v;
    }
  }
  if (body.qcRequired !== undefined) data.qcRequired = parseBool(body.qcRequired);
  if (body.isActive !== undefined && !isCreate) data.isActive = parseBool(body.isActive);

  if (body.categoryId !== undefined) {
    if (body.categoryId === "" || body.categoryId === null) data.categoryId = null;
    else {
      const id = posInt(body.categoryId);
      const cat = id ? await db.itemCategory.findUnique({ where: { id }, select: { id: true, name: true, isActive: true } }) : null;
      if (!cat) fail("categoryId", "Pick a valid category");
      // Round 6: a deactivated category stays on the items that have it but is not given to others.
      if (!cat.isActive && cat.id !== current?.categoryId) fail("categoryId", `Category ${cat.name} is inactive — pick an active category`);
      data.categoryId = cat.id;
    }
  }
  if (body.uomId !== undefined) {
    if (body.uomId === "" || body.uomId === null) data.uomId = null;
    else {
      const id = posInt(body.uomId);
      const uom = id ? await db.uom.findUnique({ where: { id }, select: { id: true, code: true, isActive: true } }) : null;
      if (!uom) fail("uomId", "Pick a valid unit of measure");
      // Round 6: a deactivated UOM stays on the items that have it but is not given to others.
      if (!uom.isActive && uom.id !== current?.uomId) fail("uomId", `UOM ${uom.code} is inactive — pick an active unit`);
      data.uomId = uom.id;
    }
    if (current && (data.uomId ?? null) !== (current.uomId ?? null)) {
      const moved = await db.stockLedger.count({ where: { itemId: current.id } });
      if (moved > 0) fail("uomId", "This item already has stock movements in its current unit — create a new item for a different unit", 409);
    }
  }
  if (body.preferredVendorId !== undefined) {
    if (body.preferredVendorId === "" || body.preferredVendorId === null) data.preferredVendorId = null;
    else {
      const id = posInt(body.preferredVendorId);
      const vendor = id ? await db.party.findUnique({ where: { id }, select: { id: true, type: true, isActive: true } }) : null;
      if (!vendor || vendor.type === "CUSTOMER") fail("preferredVendorId", "Preferred vendor must be a supplier");
      if (!vendor.isActive && vendor.id !== current?.preferredVendorId) fail("preferredVendorId", "Preferred vendor is inactive");
      data.preferredVendorId = vendor.id;
    }
  }

  // ── cross-field rules ──
  const merged = <T,>(k: string): T | null => (data[k] !== undefined ? (data[k] as T) : ((current as Record<string, unknown> | null)?.[k] as T) ?? null);
  const min = Number(merged<unknown>("minStock") ?? 0);
  const max = merged<unknown>("maxStock");
  if (max !== null && max !== undefined && Number(max) > 0 && Number(max) < min) fail("maxStock", "Max stock cannot be below min stock");
  const altUom = merged<string>("altUom");
  const altFactor = merged<unknown>("altFactor");
  if (altUom && (altFactor === null || altFactor === undefined)) fail("altFactor", "Enter how many alternate units make one stock unit");
  if (!altUom && altFactor !== null && altFactor !== undefined && data.altFactor !== undefined) fail("altUom", "Enter the alternate unit for the factor");
  const barcode = data.barcode as string | null | undefined;
  if (barcode && barcode !== current?.barcode) {
    const clash = await db.item.findFirst({ where: { barcode, ...(current ? { id: { not: current.id } } : {}) }, select: { code: true } });
    if (clash) fail("barcode", `Barcode ${barcode} is already used by item ${clash.code}`, 409);
  }
  return data;
}

/** Round 6 · masters: optional opening stock entered on the item form (posted as an OPENING stock entry). */
type OpeningInput = { qty: number; warehouseId: number; rate: number | null; date: Date };

const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === "";

function openingOf(body: Record<string, unknown>, user: SessionUser): OpeningInput | null {
  if (blank(body.openingQty)) return null;
  const qty = r3(strictNumber(body.openingQty, "openingQty", "Opening quantity"));
  if (qty === 0) return null;
  if (qty < 0) fail("openingQty", "Opening quantity cannot be negative");
  if (!can(user.role, "stock-entries", "write")) fail("openingQty", "Posting opening stock needs write access to stock entries", 403);
  const warehouseId = posInt(body.openingWarehouseId);
  if (!warehouseId) fail("openingWarehouseId", "Pick the warehouse that holds the opening stock");
  let rate: number | null = null;
  if (!blank(body.openingRate)) {
    rate = r2(strictNumber(body.openingRate, "openingRate", "Opening rate"));
    if (rate < 0) fail("openingRate", "Opening rate cannot be negative");
  }
  let date: Date;
  try {
    date = dateOf(body.openingDate);
  } catch {
    fail("openingDate", "Opening stock date is not a valid date");
  }
  return { qty, warehouseId, rate, date };
}

/** The opening-stock field a stock-entry error belongs to (shown next to it on the item form). */
function openingField(message: string): string {
  if (/locked/i.test(message)) return "openingDate";
  if (/warehouse/i.test(message)) return "openingWarehouseId";
  if (/rate/i.test(message)) return "openingRate";
  return "openingQty";
}

function urgencyOf(raw: unknown): "URGENT" | "OPTIONAL" {
  return raw === "URGENT" ? "URGENT" : "OPTIONAL";
}

export async function createItem(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  try {
    const hsnRaw = typeof body.hsnCode === "string" ? body.hsnCode.trim() : "";
    if (hsnRaw && !hsnCodeSchema.safeParse(hsnRaw).success) fail("hsnCode", "HSN code must be 4–8 digits");
    const approver = await hsnApproverGate(user.id);
    const opening = openingOf(body, user);

    const { row, openingEntry } = await prisma.$transaction(async (tx) => {
      const data = await buildItemData(body, null, tx);
      if (opening && data.type === "SERVICE") fail("openingQty", "Services hold no stock — leave the opening quantity blank");
      const manual = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
      if (manual && !CODE_RE.test(manual)) fail("code", "Item code may use letters, digits and / _ . - (2–40 characters)");
      if (manual && (await tx.item.findUnique({ where: { code: manual }, select: { id: true } }))) fail("code", `Item code ${manual} is already used`, 409);
      const code = manual || (await nextItemCode(data.type as ItemType, tx));
      const created = await tx.item.create({
        data: { ...data, code, hsnCode: approver ? hsnRaw || null : null } as Prisma.ItemUncheckedCreateInput,
      });
      if (created.preferredVendorId) await syncPreferredVendorTx(tx, created.id, created.preferredVendorId);
      await tx.itemRateHistory.create({
        data: { itemId: created.id, purchaseRate: created.purchaseRate ?? null, saleRate: created.saleRate ?? null, source: "CREATE", changedById: user.id },
      });
      if (!approver && hsnRaw) {
        await tx.hsnTask.create({
          data: {
            itemId: created.id, status: "SUBMITTED", hsn: hsnRaw, urgency: urgencyOf(body.hsnUrgency), requestedById: user.id,
            submittedAt: new Date(), dueAt: new Date(Date.now() + 7 * 86400000), notes: "Proposed on item creation",
          },
        });
      } else if (!created.hsnCode) {
        await tx.hsnTask.create({
          data: { itemId: created.id, urgency: urgencyOf(body.hsnUrgency), requestedById: user.id, dueAt: new Date(Date.now() + 7 * 86400000) },
        });
      }
      await audit(user.email, "CREATE", "Item", created.id, tx);
      // Round 6: opening stock through the stock-entry posting code (books lock, ledger, Dr 1300 / Cr 3200).
      let openingEntry: { number: string; value: number } | null = null;
      if (opening) {
        try {
          const se = await createPostedOpeningTx(tx, {
            warehouseId: opening.warehouseId, date: opening.date, notes: `Opening stock of ${created.code} (item master)`,
            lines: [{ itemId: created.id, qty: opening.qty, rate: opening.rate }],
          }, user);
          openingEntry = { number: se.number, value: se.value };
        } catch (err) {
          if (err instanceof HttpError && !(err instanceof ItemFieldError)) fail(openingField(err.message), err.message, err.status);
          throw err;
        }
      }
      return { row: created, openingEntry };
    }, { timeout: 30_000, maxWait: 10_000 });

    if (!approver && hsnRaw) {
      await notifyUsers(await hsnApproverIds(), {
        type: "APPROVAL",
        title: `HSN proposed for ${row.code} — approval needed`,
        body: `${user.name} proposed HSN ${hsnRaw} while creating ${row.name}.`,
        link: "/hsn-approvals",
      });
      return ok({ id: row.id, code: row.code, hsnPendingApproval: true, ...(openingEntry ? { openingEntry } : {}) });
    }
    return ok({ id: row.id, code: row.code, ...(openingEntry ? { openingEntry } : {}) });
  } catch (err) {
    const res = fieldErrorResponse(err);
    if (res) return res;
    throw err;
  }
}

export async function updateItem(rawId: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const id = posInt(rawId);
  if (!id) return bad("Invalid item id");
  const before = await prisma.item.findUnique({ where: { id } });
  if (!before) return bad("Item not found", 404);
  try {
    const approver = await hsnApproverGate(user.id);
    const hsnProposed = body.hsnCode !== undefined ? String(body.hsnCode ?? "").trim() : undefined;
    const hsnChanged = hsnProposed !== undefined && hsnProposed !== String(before.hsnCode ?? "");
    if (hsnChanged && hsnProposed && !hsnCodeSchema.safeParse(hsnProposed).success) fail("hsnCode", "HSN code must be 4–8 digits");

    await prisma.$transaction(async (tx) => {
      const prior = (await tx.item.findUnique({ where: { id } })) ?? before;
      const data = await buildItemData(body, before, tx);
      if (body.code !== undefined) {
        const code = String(body.code ?? "").trim().toUpperCase();
        if (code && code !== before.code) {
          if (!CODE_RE.test(code)) fail("code", "Item code may use letters, digits and / _ . - (2–40 characters)");
          if (await tx.item.findUnique({ where: { code }, select: { id: true } })) fail("code", `Item code ${code} is already used`, 409);
          data.code = code;
        }
      }
      if (hsnChanged && approver) data.hsnCode = hsnProposed || null;
      const fresh = await tx.item.update({ where: { id }, data: data as Prisma.ItemUncheckedUpdateInput });
      if (data.preferredVendorId !== undefined) await syncPreferredVendorTx(tx, id, fresh.preferredVendorId);
      const rateChanged = Number(fresh.purchaseRate ?? 0) !== Number(before.purchaseRate ?? 0) || Number(fresh.saleRate ?? 0) !== Number(before.saleRate ?? 0);
      if (rateChanged) {
        await tx.itemRateHistory.create({
          data: { itemId: id, purchaseRate: fresh.purchaseRate ?? null, saleRate: fresh.saleRate ?? null, source: "MANUAL", changedById: user.id },
        });
      }
      if (hsnChanged && approver) {
        await tx.hsnTask.updateMany({
          where: { itemId: id, status: { in: ["PENDING", "SUBMITTED"] } },
          data: { status: "APPROVED", hsn: hsnProposed || null, approvedAt: new Date(), approvedById: user.id },
        });
      } else if (hsnChanged && !approver) {
        const open = await tx.hsnTask.findFirst({ where: { itemId: id, status: { in: ["PENDING", "SUBMITTED"] } } });
        if (open) {
          await tx.hsnTask.update({
            where: { id: open.id },
            data: { hsn: hsnProposed || null, status: "SUBMITTED", submittedAt: new Date(), requestedById: user.id, notes: "Proposed via item edit" },
          });
        } else {
          await tx.hsnTask.create({
            data: {
              itemId: id, status: "SUBMITTED", hsn: hsnProposed || null, requestedById: user.id, submittedAt: new Date(),
              dueAt: new Date(Date.now() + 7 * 86400000), notes: "Change proposed via item edit",
            },
          });
        }
      }
      await auditMasterUpdate(tx, user, "Item", id, prior, fresh, ITEM_AUDIT_KEYS);
    });

    if (hsnChanged && !approver) {
      await notifyUsers(await hsnApproverIds(), {
        type: "APPROVAL",
        title: `HSN change proposed — ${before.code}`,
        body: `${user.name} proposed HSN ${hsnProposed || "(blank)"} for ${before.name}. The item keeps ${before.hsnCode ? "code " + before.hsnCode : "no code"} until an approver accepts it.`,
        link: "/hsn-approvals",
      });
      return ok({ id, hsnPendingApproval: true });
    }
    return ok({ id });
  } catch (err) {
    const res = fieldErrorResponse(err);
    if (res) return res;
    throw err;
  }
}
