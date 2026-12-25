import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { ApprovalGrant, Role, WarehouseKind } from "@prisma/client";
import type { SeedCtx } from "../types";
import { KIND_BY_CODE } from "../../../src/lib/warehouseKindMeta";
import { PERSONAS, type PersonaKey } from "../../../src/components/controls/meta";

/**
 * Round 3 · A1 controlsAdmin demo data (fictional only):
 * - the seeded warehouses get their kinds (WH-RM raw material, WH-FG finished goods, WH-BAY shop
 *   floor, WH-DISP dispatch; WH-MAIN stays a general store) and an in-charge;
 * - WH-QC "QC Hold" (QC_HOLD) and WH-REJ "Rejection Store" (REJECTED) are created;
 * - the approval personas are granted to existing seeded users of the persona's role (a demo user
 *   is created only when no active user of that role exists; it gets a random password, so an
 *   Admin must set one before it can sign in);
 * - fictional company bank details for the invoice print.
 * Idempotent: re-running changes nothing that is already set.
 */

/** Which seeded user carries which persona (falls back to any active user of the persona's role). */
export const SEED_PERSONA_USERS: readonly { persona: PersonaKey; email: string }[] = [
  { persona: "PURCHASE_MANAGER", email: "staff@shreeforge.example.com" },
  { persona: "SALES_HEAD", email: "staff@shreeforge.example.com" },
  { persona: "STORE_MANAGER", email: "hsn.staff@shreeforge.example.com" },
  { persona: "QC_MANAGER", email: "hsn.staff@shreeforge.example.com" },
  { persona: "PRODUCTION_MANAGER", email: "pe.rahul@shreeforge.example.com" },
  { persona: "PROJECT_MANAGER", email: "pe.rahul@shreeforge.example.com" },
];

/** Fictional bank block printed on invoices (passes the IFSC / UPI / account-number rules). */
export const SEED_COMPANY_BANK = {
  bankName: "Deccan Demo Bank",
  bankAccountNo: "001122334455",
  bankIfsc: "DEMO0001122",
  bankBranch: "Bhosari Industrial Area (demo)",
  upiId: "shreeforge@demobank",
} as const;

const SPECIAL_STORES: { code: string; name: string; kind: WarehouseKind }[] = [
  { code: "WH-QC", name: "QC Hold", kind: "QC_HOLD" },
  { code: "WH-REJ", name: "Rejection Store", kind: "REJECTED" },
];

export async function seedR3Controls(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;

  /* ── warehouse kinds and the QC hold / rejection stores ── */
  const warehouses = await prisma.warehouse.findMany({ select: { id: true, code: true, kind: true } });
  for (const w of warehouses) {
    const kind = KIND_BY_CODE[w.code.trim().toUpperCase()];
    if (kind && kind !== "STORE" && w.kind === "STORE") {
      await prisma.warehouse.update({ where: { id: w.id }, data: { kind } });
    }
  }
  const storeIds: Record<string, number> = {};
  for (const s of SPECIAL_STORES) {
    const existing = await prisma.warehouse.findUnique({ where: { code: s.code }, select: { id: true, kind: true } });
    if (!existing) {
      storeIds[s.code] = (await prisma.warehouse.create({ data: { code: s.code, name: s.name, kind: s.kind } })).id;
    } else {
      if (existing.kind === "STORE") await prisma.warehouse.update({ where: { id: existing.id }, data: { kind: s.kind } });
      storeIds[s.code] = existing.id;
    }
    ctx.whIds[s.code] = storeIds[s.code];
  }

  /* ── persona grants ── */
  const adminId = ctx.users["admin@shreeforge.example.com"]
    ?? (await prisma.user.findFirst({ where: { role: "ADMIN", isActive: true }, orderBy: { id: "asc" }, select: { id: true } }))?.id
    ?? null;
  const holders: Partial<Record<PersonaKey, number>> = {};
  for (const persona of PERSONAS) {
    if (!persona.grants.length) continue; // Accountant = the Manager role
    const wanted = SEED_PERSONA_USERS.find((p) => p.persona === persona.key)?.email;
    const role = persona.role as Role;
    let user = wanted
      ? await prisma.user.findFirst({ where: { email: wanted, role, isActive: true }, select: { id: true } })
      : null;
    if (!user) user = await prisma.user.findFirst({ where: { role, isActive: true }, orderBy: { id: "asc" }, select: { id: true } });
    if (!user) {
      const slug = persona.key.toLowerCase().replace(/_/g, ".");
      user = await prisma.user.create({
        data: {
          email: `${slug}@shreeforge.example.com`,
          name: `Demo ${persona.label}`,
          role,
          passwordHash: await bcrypt.hash(randomBytes(24).toString("hex"), 10),
        },
        select: { id: true },
      });
      ctx.users[`${slug}@shreeforge.example.com`] = user.id;
    }
    holders[persona.key] = user.id;
    for (const grant of persona.grants) {
      const limitAmount = grant === "APPROVE_PO" ? (persona.poLimit ?? null) : null;
      await prisma.userGrant.upsert({
        where: { userId_grant: { userId: user.id, grant: grant as ApprovalGrant } },
        update: {},
        create: { userId: user.id, grant: grant as ApprovalGrant, limitAmount, grantedById: adminId },
      });
    }
  }

  /* ── store in-charges (the Store Manager for the stores, the QC Manager for QC hold / rejection) ── */
  const storeIncharge = holders.STORE_MANAGER ?? null;
  const qcIncharge = holders.QC_MANAGER ?? storeIncharge;
  const all = await prisma.warehouse.findMany({ select: { id: true, code: true, inChargeId: true } });
  for (const w of all) {
    if (w.inChargeId) continue;
    const code = w.code.toUpperCase();
    const inChargeId = code === "WH-QC" || code === "WH-REJ" ? qcIncharge : ["WH-MAIN", "WH-RM", "WH-FG", "WH-DISP"].includes(code) ? storeIncharge : null;
    if (inChargeId) await prisma.warehouse.update({ where: { id: w.id }, data: { inChargeId } });
  }

  /* ── company bank details (fictional) ── */
  const company = await prisma.company.findFirst({ orderBy: { id: "asc" }, select: { id: true, bankName: true, bankAccountNo: true } });
  if (company && !company.bankName && !company.bankAccountNo) {
    await prisma.company.update({ where: { id: company.id }, data: { ...SEED_COMPANY_BANK } });
  }
}
