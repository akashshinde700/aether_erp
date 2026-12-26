/**
 * Round 6 · sales documents: party ship-to addresses (PartyAddress).
 *
 *  GET    /api/party-addresses?partyId=1[&all=1]  parties read   → { addresses: [...] } (active only unless all=1)
 *  POST   /api/party-addresses                     parties write  { partyId, label, addressLine, ... }
 *  PATCH  /api/party-addresses/:id                 parties write  edit; isDefault: true makes it the party's one default
 *  DELETE /api/party-addresses/:id                 parties write  deactivate (never a hard delete: documents keep their link)
 *
 * The routes live in src/app/api/party-addresses (dedicated route files, ahead of the catch-all).
 * The GET contract is consumed by the sales forms: keep its shape.
 *
 * Rules: a GSTIN must pass the checksum (lib/partyMaster checkGstin) and sets the state code (a
 * different explicit state code is refused); a party has at most one default address, and only an
 * active address can be the default; the first active address of a party becomes its default.
 * Every change is audited on the Party (entity "Party") so the party history shows it.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { GST_STATES, PINCODE_REGEX, checkGstin, isPhone } from "@/lib/partyMaster";

export type PartyAddressDto = {
  id: number;
  label: string;
  contactName: string | null;
  phone: string | null;
  gstin: string | null;
  addressLine: string;
  city: string | null;
  pincode: string | null;
  stateCode: number | null;
  isDefault: boolean;
  isActive: boolean;
};

const ADDRESS_SELECT = {
  id: true, label: true, contactName: true, phone: true, gstin: true, addressLine: true, city: true, pincode: true,
  stateCode: true, isDefault: true, isActive: true,
} satisfies Prisma.PartyAddressSelect;

/** "" / null → null; other strings trimmed. */
const optText = (max: number) =>
  z.union([z.string(), z.null()]).optional().transform((v, ctx) => {
    if (v === undefined) return undefined;
    const s = (v ?? "").trim();
    if (s.length > max) {
      ctx.addIssue({ code: "custom", message: `must be at most ${max} characters` });
      return z.NEVER;
    }
    return s ? s : null;
  });

const stateField = z.union([z.number(), z.string(), z.null()]).optional().transform((v, ctx) => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || !GST_STATES[n]) {
    ctx.addIssue({ code: "custom", message: "Select a valid GST state" });
    return z.NEVER;
  }
  return n;
});

const boolField = z.union([z.boolean(), z.string(), z.number()]).optional().transform((v) => {
  if (v === undefined) return undefined;
  return v === true || v === 1 || v === "1" || v === "true" || v === "on" || v === "YES";
});

const baseShape = {
  label: optText(60),
  contactName: optText(100),
  phone: optText(30),
  gstin: optText(15),
  addressLine: optText(300),
  city: optText(60),
  pincode: optText(10),
  stateCode: stateField,
  isDefault: boolField,
};

export const createAddressSchema = z.object({
  partyId: z.union([z.number(), z.string()]).transform((v, ctx) => {
    const n = posInt(v);
    if (!n) {
      ctx.addIssue({ code: "custom", message: "Select the party" });
      return z.NEVER;
    }
    return n;
  }),
  ...baseShape,
});

export const updateAddressSchema = z.object({ ...baseShape, isActive: boolField });

type AddressFields = {
  label?: string | null; contactName?: string | null; phone?: string | null; gstin?: string | null; addressLine?: string | null;
  city?: string | null; pincode?: string | null; stateCode?: number | null;
};

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(first ? `${where}${first.message}` : "Invalid address", 422);
  }
  return res.data;
}

/**
 * Validate the address fields that are being set and derive the state code from the GSTIN.
 * `current` is the stored row on an edit (its GSTIN / state stay in force when not changed).
 * Pure: exported for the tests.
 */
export function normalizeAddressFields(
  input: AddressFields,
  current?: { gstin: string | null; stateCode: number | null } | null,
): AddressFields {
  const out: AddressFields = { ...input };
  if (out.label !== undefined && !out.label) throw new HttpError("Give the address a label (e.g. Plant 2, Pune warehouse)", 422);
  if (out.addressLine !== undefined && !out.addressLine) throw new HttpError("Enter the address", 422);
  if (out.pincode && !PINCODE_REGEX.test(out.pincode)) throw new HttpError("Pincode must be 6 digits", 422);
  if (out.phone && !isPhone(out.phone)) throw new HttpError("Enter a 10-digit mobile or a landline with STD code", 422);
  if (out.gstin) {
    const g = checkGstin(out.gstin);
    if (!g.ok) throw new HttpError(g.error, 422);
    out.gstin = out.gstin.toUpperCase();
    if (out.stateCode !== undefined && out.stateCode !== null && out.stateCode !== g.stateCode) {
      throw new HttpError(`State ${String(out.stateCode).padStart(2, "0")} does not match the GSTIN (state ${String(g.stateCode).padStart(2, "0")})`, 422);
    }
    out.stateCode = g.stateCode;
  } else if (out.gstin === undefined && current?.gstin && out.stateCode !== undefined && out.stateCode !== current.stateCode) {
    // The GSTIN stays: its state stays too.
    throw new HttpError(`The address GSTIN ${current.gstin} fixes the state at ${String(current.stateCode ?? "").padStart(2, "0")}; clear the GSTIN to change the state`, 422);
  }
  return out;
}

export function toAddressDto(a: Prisma.PartyAddressGetPayload<{ select: typeof ADDRESS_SELECT }>): PartyAddressDto {
  return {
    id: a.id, label: a.label, contactName: a.contactName, phone: a.phone, gstin: a.gstin, addressLine: a.addressLine,
    city: a.city, pincode: a.pincode, stateCode: a.stateCode, isDefault: a.isDefault, isActive: a.isActive,
  };
}

/** A party's addresses, default first (active only unless `all`). */
export async function partyAddresses(partyId: number, all = false, db: DbClient = prisma): Promise<PartyAddressDto[]> {
  const rows = await db.partyAddress.findMany({
    where: { partyId, ...(all ? {} : { isActive: true }) },
    orderBy: [{ isActive: "desc" }, { isDefault: "desc" }, { label: "asc" }, { id: "asc" }],
    select: ADDRESS_SELECT,
  });
  return rows.map(toAddressDto);
}

/** One line for pickers and prints: "Plant 2 · Chakan, Pune 410501". */
export function addressOneLine(a: { label?: string | null; addressLine: string; city?: string | null; pincode?: string | null }): string {
  const place = [a.city, a.pincode].filter(Boolean).join(" ");
  return [a.label, [a.addressLine, place].filter(Boolean).join(", ")].filter(Boolean).join(" · ");
}

function assertCan(user: SessionUser, action: "read" | "write"): void {
  if (!can(user.role, "parties", action)) throw new HttpError(`Your role (${user.role}) cannot ${action} parties`, 403);
}

const short = (a: { label: string; addressLine: string; city: string | null; gstin: string | null; stateCode: number | null }) =>
  ({ label: a.label, address: a.addressLine, city: a.city, gstin: a.gstin, stateCode: a.stateCode });

/** GET /api/party-addresses?partyId=&all=1 */
export async function listPartyAddresses(params: URLSearchParams, user: SessionUser): Promise<Response> {
  assertCan(user, "read");
  const partyId = posInt(params.get("partyId"));
  if (!partyId) throw new HttpError("partyId is required", 400);
  const party = await prisma.party.findUnique({ where: { id: partyId }, select: { id: true } });
  if (!party) throw new HttpError("Party not found", 404);
  const all = params.get("all") === "1" || params.get("all") === "true";
  return ok({ addresses: await partyAddresses(partyId, all) });
}

/** POST /api/party-addresses */
export async function createPartyAddress(body: unknown, user: SessionUser): Promise<Response> {
  assertCan(user, "write");
  const input = parse(createAddressSchema, body);
  if (input.label === undefined || input.label === null) throw new HttpError("Give the address a label (e.g. Plant 2, Pune warehouse)", 422);
  if (input.addressLine === undefined || input.addressLine === null) throw new HttpError("Enter the address", 422);
  const fields = normalizeAddressFields(input);
  const created = await prisma.$transaction(async (tx) => {
    const party = await tx.party.findUnique({ where: { id: input.partyId }, select: { id: true, isActive: true, name: true } });
    if (!party) throw new HttpError("Party not found", 404);
    if (!party.isActive) throw new HttpError(`${party.name} is inactive — reactivate the party before adding addresses`, 409);
    const activeCount = await tx.partyAddress.count({ where: { partyId: party.id, isActive: true } });
    const makeDefault = input.isDefault === true || activeCount === 0;
    if (makeDefault) await tx.partyAddress.updateMany({ where: { partyId: party.id, isDefault: true }, data: { isDefault: false } });
    const row = await tx.partyAddress.create({
      data: {
        partyId: party.id,
        label: fields.label as string,
        addressLine: fields.addressLine as string,
        contactName: fields.contactName ?? null,
        phone: fields.phone ?? null,
        gstin: fields.gstin ?? null,
        city: fields.city ?? null,
        pincode: fields.pincode ?? null,
        stateCode: fields.stateCode ?? null,
        isDefault: makeDefault,
      },
      select: ADDRESS_SELECT,
    });
    await audit(user.email, "ADDRESS_ADD", "Party", party.id, tx, {
      userId: user.id,
      details: { addressId: row.id, ...short(row), isDefault: row.isDefault },
    });
    return row;
  });
  return ok({ address: toAddressDto(created) }, 201);
}

/** PATCH /api/party-addresses/:id */
export async function updatePartyAddress(id: number, body: unknown, user: SessionUser): Promise<Response> {
  assertCan(user, "write");
  const input = parse(updateAddressSchema, body);
  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.partyAddress.findUnique({ where: { id }, select: { ...ADDRESS_SELECT, partyId: true } });
    if (!current) throw new HttpError("Address not found", 404);
    const fields = normalizeAddressFields(input, current);
    const nextActive = input.isActive ?? current.isActive;
    if (input.isDefault === true && !nextActive) throw new HttpError("Reactivate the address before making it the default", 409);
    const data: Prisma.PartyAddressUpdateInput = {};
    for (const key of ["label", "contactName", "phone", "gstin", "addressLine", "city", "pincode", "stateCode"] as const) {
      if (fields[key] !== undefined) (data as Record<string, unknown>)[key] = fields[key];
    }
    if (input.isActive !== undefined) data.isActive = input.isActive;
    // An inactive address is never the default.
    if (!nextActive) data.isDefault = false;
    else if (input.isDefault !== undefined) data.isDefault = input.isDefault;
    if (data.isDefault === true) {
      await tx.partyAddress.updateMany({ where: { partyId: current.partyId, isDefault: true, id: { not: id } }, data: { isDefault: false } });
    }
    // The consignee printed on an issued invoice or dispatch is read from this row: once a posted
    // document ships to it, its address, GSTIN and state are fixed (add a new address instead).
    const fixedKeys = (["gstin", "addressLine", "city", "pincode", "stateCode"] as const)
      .filter((k) => k in data && (data as Record<string, unknown>)[k] !== current[k]);
    if (fixedKeys.length) {
      const [invoices, dispatches] = await Promise.all([
        tx.salesInvoice.count({ where: { shipToAddressId: id, status: { not: "DRAFT" } } }),
        tx.dispatchChallan.count({ where: { shipToAddressId: id, status: { not: "DRAFT" } } }),
      ]);
      if (invoices || dispatches) {
        throw new HttpError(
          `This address is on ${invoices ? `${invoices} issued invoice(s)` : ""}${invoices && dispatches ? " and " : ""}${dispatches ? `${dispatches} dispatch(es)` : ""}: its address, GSTIN and state cannot change. Deactivate it and add the new address.`,
          409,
        );
      }
    }
    const row = await tx.partyAddress.update({ where: { id }, data, select: ADDRESS_SELECT });
    const changed: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of Object.keys(ADDRESS_SELECT) as (keyof typeof ADDRESS_SELECT)[]) {
      if (key === "id") continue;
      if (current[key] !== row[key]) changed[key] = { from: current[key], to: row[key] };
    }
    const action = !row.isActive && current.isActive ? "ADDRESS_DEACTIVATE"
      : row.isDefault && !current.isDefault && Object.keys(changed).length === 1 ? "ADDRESS_DEFAULT"
        : "ADDRESS_UPDATE";
    await audit(user.email, action, "Party", current.partyId, tx, { userId: user.id, details: { addressId: id, label: row.label, changed } });
    return row;
  });
  return ok({ address: toAddressDto(updated) });
}

/** DELETE /api/party-addresses/:id — deactivate. */
export async function deactivatePartyAddress(id: number, user: SessionUser): Promise<Response> {
  return updatePartyAddress(id, { isActive: false }, user);
}

/**
 * The ship-to address a document may use: an address of `partyId` (active, unless it is the one the
 * document already carries). Returns the id, or null for none. 422 otherwise.
 */
export async function resolveShipToAddressId(
  db: DbClient,
  raw: unknown,
  partyId: number,
  keepId: number | null = null,
): Promise<number | null> {
  if (raw === undefined || raw === null || raw === "") return null;
  const id = posInt(raw);
  if (!id) throw new HttpError("Invalid ship-to address", 422);
  const a = await db.partyAddress.findUnique({ where: { id }, select: { id: true, partyId: true, isActive: true, label: true } });
  if (!a || a.partyId !== partyId) throw new HttpError("The ship-to address belongs to another party — pick one of this party's addresses", 422);
  if (!a.isActive && a.id !== keepId) throw new HttpError(`Ship-to address ${a.label} is inactive`, 422);
  return a.id;
}
