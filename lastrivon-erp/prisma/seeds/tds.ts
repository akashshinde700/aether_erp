import { ACC, ensureAccounts } from "../../src/lib/journal";
import type { SessionUser } from "../../src/lib/auth";
import type { SeedCtx } from "./types";

export type TdsSectionSeed = {
  code: string;
  name: string;
  natureOfPayment: string;
  /** Percent for individuals and HUFs. */
  rateIndividual: number;
  /** Percent for companies, firms and others. */
  rateOthers: number;
  /** Percent when the deductee has no valid PAN. */
  rateNoPan: number;
  /** Per-bill limit (per month for rent); null when the section has none. */
  thresholdSingle: number | null;
  /** Limit per financial year; null when the section has none. */
  thresholdAnnual: number | null;
  notes: string;
};

/**
 * Default TDS sections: the same rows the round-2 migration adds to an existing database.
 * Codes use the familiar Income-tax Act 1961 section numbers. The Income-tax Act 2025 (in force
 * from 1 April 2026) renumbers these provisions, so check each rate and threshold; they are
 * editable master data.
 */
export const DEFAULT_TDS_SECTIONS: readonly TdsSectionSeed[] = [
  {
    code: "194C", name: "Contractors and job work",
    natureOfPayment: "Payments to contractors and sub-contractors, including job work and labour supply",
    rateIndividual: 1, rateOthers: 2, rateNoPan: 20, thresholdSingle: 30000, thresholdAnnual: 100000,
    notes: "Individual or HUF 1%, others 2%. Deduct when one bill is above 30,000 or the year total is above 1,00,000.",
  },
  {
    code: "194J(a)", name: "Fees for technical services",
    natureOfPayment: "Technical services (other than professional services) and royalty on films",
    rateIndividual: 2, rateOthers: 2, rateNoPan: 20, thresholdSingle: null, thresholdAnnual: 50000,
    notes: "Deduct when the year total is above 50,000.",
  },
  {
    code: "194J(b)", name: "Professional fees",
    natureOfPayment: "Professional services, royalty and non-compete fees",
    rateIndividual: 10, rateOthers: 10, rateNoPan: 20, thresholdSingle: null, thresholdAnnual: 50000,
    notes: "Deduct when the year total is above 50,000.",
  },
  {
    code: "194H", name: "Commission and brokerage",
    natureOfPayment: "Commission or brokerage, other than insurance commission",
    rateIndividual: 2, rateOthers: 2, rateNoPan: 20, thresholdSingle: null, thresholdAnnual: 20000,
    notes: "Deduct when the year total is above 20,000.",
  },
  {
    code: "194I(a)", name: "Rent of plant and machinery",
    natureOfPayment: "Rent for plant, machinery or equipment",
    rateIndividual: 2, rateOthers: 2, rateNoPan: 20, thresholdSingle: 50000, thresholdAnnual: null,
    notes: "Deduct when rent is above 50,000 for a month or part of a month.",
  },
  {
    code: "194I(b)", name: "Rent of land, building or furniture",
    natureOfPayment: "Rent for land, building, factory or furniture",
    rateIndividual: 10, rateOthers: 10, rateNoPan: 20, thresholdSingle: 50000, thresholdAnnual: null,
    notes: "Deduct when rent is above 50,000 for a month or part of a month.",
  },
  {
    code: "194Q", name: "Purchase of goods",
    natureOfPayment: "Purchase of goods from a resident seller, when the buyer's turnover last year was above 10 crore",
    rateIndividual: 0.1, rateOthers: 0.1, rateNoPan: 5, thresholdSingle: null, thresholdAnnual: 5000000,
    notes: "Deduct on the amount above 50,00,000 paid to one seller in the year.",
  },
  {
    code: "194A", name: "Interest other than on securities",
    natureOfPayment: "Interest on loans, deposits or late payment, paid by a payer that is not a bank",
    rateIndividual: 10, rateOthers: 10, rateNoPan: 20, thresholdSingle: null, thresholdAnnual: 10000,
    notes: "Deduct when the year total is above 10,000.",
  },
];

/**
 * TDS. Makes sure the TDS ledger accounts exist (TDS Payable 2240, TDS Receivable 1310,
 * Interest & Late Fee on TDS 5910) and the default sections are present, then adds the demo
 * deductions, challan and TDS receivable entries (see seedTdsDemo).
 */
export async function seedTds(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  await ensureAccounts([ACC.TdsPayable, ACC.TdsReceivable, ACC.TdsInterest], prisma);
  for (const section of DEFAULT_TDS_SECTIONS) {
    await prisma.tdsSection.upsert({ where: { code: section.code }, update: {}, create: { ...section } });
  }
  await seedTdsDemo(ctx);
}

const isoDay = (iso: string, days: number) => new Date(new Date(`${iso}T00:00:00.000Z`).getTime() + days * 86_400_000).toISOString().slice(0, 10);

async function json(res: Response): Promise<{ id: number; error?: string }> {
  const body = (await res.json().catch(() => ({}))) as { id: number; error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

/**
 * Demo TDS data, written through the real vendor-bill and TDS code (documents / actions /
 * server/api/tds.ts), so bills, settlement payments, journals and TDS / TDSC / PAY / JE / VB
 * numbers are exactly what the app writes. Fictional parties of the core and masters seeds.
 *
 *   S-0008 Precision Tool Room Services (194C, company PAN)
 *     14 Oct  ₹42,000 heat treatment     TDS ₹840 (single bill above ₹30,000) → challan 6 Nov, rest paid 14 Nov
 *     18 Nov  ₹18,500 gauge calibration  below the thresholds, paid in full on 2 Dec
 *     05 Dec  ₹46,000 press tool repair  year total ₹1,06,500 crosses ₹1,00,000 → TDS ₹1,290 on ₹64,500 (catch-up), pending
 *   B-0001 Indrayani Precision Jobworks (194C, firm PAN)
 *     10 Nov  ₹36,000 CNC turning        TDS ₹720 pending, deposit overdue since 7 Dec (shows the interest note)
 *   Customer TDS (194Q, 0.1 %) on two open invoices: C-0010 ₹142, C-0005 ₹41 (Form 16A pending)
 */
async function seedTdsDemo(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  if ((await prisma.tdsDeduction.count()) || (await prisma.tdsReceivable.count())) return;
  const u = await prisma.user.findUnique({
    where: { email: "admin@shreeforge.example.com" },
    select: { id: true, email: true, name: true, role: true, departmentId: true },
  });
  if (!u) {
    console.warn("seedTds: admin user missing — demo TDS data skipped");
    return;
  }
  const user: SessionUser = { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null };
  const { createDoc } = await import("../../src/server/api/documents");
  const { runAction } = await import("../../src/server/api/actions");
  const tds = await import("../../src/server/api/tds");

  const partyId = async (code: string) => (await prisma.party.findUnique({ where: { code }, select: { id: true } }))?.id ?? null;
  async function scenario(label: string, run: () => Promise<void>) {
    try {
      await run();
    } catch (e) {
      console.warn(`seedTds: ${label} skipped — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  async function postedBill(party: number, date: string, description: string, taxable: number, notes: string) {
    const created = await json(await createDoc("vendor-bills", {
      partyId: party, date, dueDate: isoDay(date, 30), notes,
      lines: [{ description, qty: 1, rate: taxable, gstRate: 18 }],
    }, user));
    await json(await runAction("vendor-bills", created.id, "post", undefined, {}, user));
    return created.id;
  }
  const pay = async (billId: number, amount: number, date: string, reference: string) =>
    json(await runAction("vendor-bills", billId, "pay", undefined, { amount, mode: "BANK", date, reference }, user));

  const toolroom = await partyId("S-0008");
  if (toolroom) {
    await scenario("S-0008 tool room bills", async () => {
      const oct = await postedBill(toolroom, "2026-10-14", "Heat treatment and surface grinding of die blocks — October", 42000, "Job work bill PTRS/26-27/118");
      const octTds = await tds.deductOnVendorBill(oct, { notes: "Single bill above ₹30,000" }, user);
      await tds.createChallan({
        deductionIds: [octTds.id], depositDate: "2026-11-06", bsrCode: "0510308", challanSerialNo: "00412",
        taxAmount: octTds.amount, interest: 0, lateFee: 0, accountCode: ACC.Bank, notes: "October 194C deposit, net banking",
      }, user);
      await pay(oct, 48720, "2026-11-14", "UTR VSPR 2611 0478");

      const nov = await postedBill(toolroom, "2026-11-18", "Gauge calibration and re-certification", 18500, "Bill PTRS/26-27/141 — below the TDS limits");
      await pay(nov, 21830, "2026-12-02", "UTR VSPR 2612 0112");

      const dec = await postedBill(toolroom, "2026-12-05", "Press tool maintenance — progressive die set", 46000, "Bill PTRS/26-27/163");
      await tds.deductOnVendorBill(dec, { notes: "Year total crossed ₹1,00,000: catch-up on the 18 Nov bill" }, user);
    });
  }

  const indrayani = await partyId("B-0001");
  if (indrayani) {
    await scenario("B-0001 job work bill", async () => {
      const bill = await postedBill(indrayani, "2026-11-10", "CNC turning of gear blank hubs — job work", 36000, "Bill IPJ/0457");
      await tds.deductOnVendorBill(bill, { notes: "Deposit pending" }, user);
    });
  }

  const customerTds = async (code: string, invoiceDate: string, amount: number, date: string, notes: string) => {
    const customer = await partyId(code);
    if (!customer) return;
    await scenario(`${code} customer TDS`, async () => {
      const inv = await prisma.salesInvoice.findFirst({
        where: { partyId: customer, status: { in: ["ISSUED", "PARTIALLY_PAID", "OVERDUE"] }, date: new Date(`${invoiceDate}T00:00:00.000Z`) },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      if (!inv) throw new Error(`no open invoice of ${invoiceDate}`);
      await tds.createReceivable({ invoiceId: inv.id, sectionCode: "194Q", amount, date, notes }, user);
    });
  };
  await customerTds("C-0010", "2026-12-06", 142, "2026-12-10", "Deducted u/s 194Q with the ₹1,00,000 part payment; check Form 26AS");
  await customerTds("C-0005", "2026-11-13", 41, "2026-11-25", "Deducted u/s 194Q with the part payment");
}
