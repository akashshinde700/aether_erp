import { prisma, type DbClient } from "./db";
import {
  computeDocTotals,
  defaultSupplyType,
  isSupplyType,
  supplyTaxMode,
  type DocCharges,
  type DocTotals,
  type SupplyType,
  type TaxMode,
} from "./salesPricing";

export { computeDocTotals, type DocCharges, type DocTotals, type SupplyType, type TaxMode };

export type TaxLine = { amount: number; gstRate: number };

export type Totals = {
  subtotal: number;
  discount: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
};

/**
 * Pure GST calculation:
 * - Header discount is deducted *before* GST (pro-rated across lines, with any
 *   1-paisa rounding residual placed on the last positive line), matching
 *   Indian GST valuation rules.
 * - Intra-state supplies split tax evenly into CGST + SGST; inter-state
 *   supplies charge whole IGST.
 * Round 6: the document version with freight / packing charges and zero-rated supplies is
 * computeDocTotals (src/lib/salesPricing.ts); with no charges both give the same figures.
 */
export function computeTaxTotals(lines: TaxLine[], intraState: boolean, discount = 0): Totals {
  const t = computeDocTotals(lines, intraState ? "INTRA" : "INTER", discount);
  return { subtotal: t.subtotal, discount: t.discount, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: t.total };
}

export type SupplyContext = {
  /** Place of supply (state code); default: the party's state, else the company's. */
  posStateCode?: number | null;
  /** Supply type; default from Party.gstRegType (SEZ → SEZWP, OVERSEAS → EXPWP, unregistered → B2C). */
  supplyType?: SupplyType | null;
};

export type ResolvedSupply = { companyState: number; posStateCode: number; supplyType: SupplyType; mode: TaxMode };

/** Place of supply, supply type and tax mode of a sale to `partyId` (see SupplyContext for the defaults). */
export async function resolveSupply(partyId: number, ctx: SupplyContext = {}, db: DbClient = prisma): Promise<ResolvedSupply> {
  const [party, company] = await Promise.all([
    db.party.findUnique({ where: { id: partyId }, select: { stateCode: true, gstRegType: true } }),
    db.company.findFirst({ select: { stateCode: true } }),
  ]);
  const companyState = company?.stateCode ?? 27;
  const supplyType = ctx.supplyType && isSupplyType(ctx.supplyType) ? ctx.supplyType : defaultSupplyType(party?.gstRegType);
  const posStateCode = ctx.posStateCode ?? party?.stateCode ?? companyState;
  return { companyState, posStateCode, supplyType, mode: supplyTaxMode(supplyType, posStateCode, companyState) };
}

/**
 * GST split backed by the party & company state codes. Round 6: `opts` adds the freight / packing
 * charges and the place of supply / supply type (see resolveSupply); the result is a superset of
 * Totals (DocTotals).
 */
export async function computeTotals(
  partyId: number,
  lines: TaxLine[],
  discount = 0,
  db: DbClient = prisma,
  opts: SupplyContext & { charges?: DocCharges | null } = {},
): Promise<DocTotals> {
  const supply = await resolveSupply(partyId, opts, db);
  return computeDocTotals(lines, supply.mode, discount, opts.charges);
}

export async function companyStateCode(db: DbClient = prisma): Promise<number> {
  const company = await db.company.findFirst({ select: { stateCode: true } });
  return company?.stateCode ?? 27;
}
