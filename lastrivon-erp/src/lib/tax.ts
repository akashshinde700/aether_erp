import { prisma, } from "./db";

export type TaxLine = { amount: number; gstRate: number };

export type Totals = {
  subtotal: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * GST split (UTech ERP pattern): if the party's GST state code equals the
 * company's state code the tax splits into CGST + SGST (half each);
 * otherwise it is charged whole as IGST.
 */
export async function computeTotals(
  partyId: number,
  lines: TaxLine[],
  discount = 0
): Promise<Totals> {
  const [party, company] = await Promise.all([
    prisma.party.findUnique({ where: { id: partyId } }),
    prisma.company.findFirst(),
  ]);
  const companyState = company?.stateCode ?? 27;
  const intraState = (party?.stateCode ?? companyState) === companyState;

  const subtotal = r2(lines.reduce((s, l) => s + l.amount, 0));
  let cgst = 0, sgst = 0, igst = 0;
  for (const l of lines) {
    const tax = (l.amount * (l.gstRate || 0)) / 100;
    if (intraState) {
      cgst += tax / 2;
      sgst += tax / 2;
    } else {
      igst += tax;
    }
  }
  cgst = r2(cgst); sgst = r2(sgst); igst = r2(igst);
  const disc = r2(discount);
  const total = r2(subtotal - disc + cgst + sgst + igst);
  return { subtotal, cgst, sgst, igst, total };
}

export async function companyStateCode(): Promise<number> {
  const company = await prisma.company.findFirst();
  return company?.stateCode ?? 27;
}
