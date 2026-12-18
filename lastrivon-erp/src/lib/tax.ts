import { prisma, type DbClient } from "./db";

export type TaxLine = { amount: number; gstRate: number };

export type Totals = {
  subtotal: number;
  discount: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Pure GST calculation:
 * - Header discount is deducted *before* GST (pro-rated across lines, with any
 *   1-paisa rounding residual placed on the last positive line), matching
 *   Indian GST valuation rules.
 * - Intra-state supplies split tax evenly into CGST + SGST; inter-state
 *   supplies charge whole IGST.
 */
export function computeTaxTotals(lines: TaxLine[], intraState: boolean, discount = 0): Totals {
  const subtotal = r2(lines.reduce((s, l) => s + Number(l.amount || 0), 0));
  const clampedDiscount = r2(Math.min(Math.max(Number(discount || 0), 0), Math.max(subtotal, 0)));
  const taxableTotal = r2(subtotal - clampedDiscount);

  let cgst = 0;
  let sgst = 0;
  let igst = 0;

  let remainingDiscount = clampedDiscount;
  const lastPositiveIdx = lines.reduce((idx, l, i) => (Number(l.amount || 0) > 0 ? i : idx), -1);

  for (let i = 0; i < lines.length; i++) {
    const gross = Number(lines[i].amount || 0);
    let lineDiscount = 0;
    if (subtotal > 0 && clampedDiscount > 0 && gross > 0) {
      lineDiscount = i === lastPositiveIdx ? r2(remainingDiscount) : r2((gross / subtotal) * clampedDiscount);
      remainingDiscount = r2(remainingDiscount - lineDiscount);
    }
    const taxable = Math.max(0, gross - lineDiscount);
    const rate = Number(lines[i].gstRate || 0);
    const tax = (taxable * rate) / 100;
    if (intraState) {
      cgst += tax / 2;
      sgst += tax / 2;
    } else {
      igst += tax;
    }
  }

  cgst = r2(cgst);
  sgst = r2(sgst);
  igst = r2(igst);
  const total = r2(taxableTotal + cgst + sgst + igst);
  return { subtotal, discount: clampedDiscount, cgst, sgst, igst, total };
}

/**
 * GST split backed by the party & company state codes.
 */
export async function computeTotals(
  partyId: number,
  lines: TaxLine[],
  discount = 0,
  db: DbClient = prisma,
): Promise<Totals> {
  const [party, company] = await Promise.all([
    db.party.findUnique({ where: { id: partyId }, select: { stateCode: true } }),
    db.company.findFirst({ select: { stateCode: true } }),
  ]);
  const companyState = company?.stateCode ?? 27;
  const intraState = (party?.stateCode ?? companyState) === companyState;
  return computeTaxTotals(lines, intraState, discount);
}

export async function companyStateCode(db: DbClient = prisma): Promise<number> {
  const company = await db.company.findFirst({ select: { stateCode: true } });
  return company?.stateCode ?? 27;
}
