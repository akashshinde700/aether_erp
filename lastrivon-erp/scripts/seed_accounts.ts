/**
 * Seed round 3 — accounts deep-audit features: expense accounts + cash,
 * sample expenses (each with its GL journal), one ERPNext-style multi-invoice
 * receipt, and a delivered dispatch challan with driver/e-way details.
 * Idempotent: clears and re-creates only the rows it owns.
 */
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();

const EXPENSE_ACCOUNT: Record<string, string> = {
  Material: "5100", Travel: "5500", Salary: "5200", Utility: "5400",
  Office: "5600", Tax: "5900", Other: "5700",
};
const d = (daysAgo: number) => new Date(Date.now() - daysAgo * 86400000);

/** Sync the NumberSequence row with the max existing number, then increment. */
async function nextSeq(key: string, model?: "je" | "pay" | "dc" | "exp"): Promise<number> {
  if (model) {
    const prefix = { je: "JE", pay: "PAY", dc: "DC", exp: "EXP" }[model];
    const rows =
      model === "je" ? await prisma.journalEntry.findMany({ select: { number: true } }) :
      model === "pay" ? await prisma.payment.findMany({ select: { number: true } }) :
      model === "dc" ? await prisma.dispatchChallan.findMany({ select: { number: true } }) :
      await prisma.expense.findMany({ select: { number: true } });
    const max = rows.reduce((m, r) => {
      const suffix = Number(String(r.number).replace(`${prefix}-26-`, ""));
      return Number.isFinite(suffix) ? Math.max(m, suffix) : m;
    }, 0);
    await prisma.numberSequence.upsert({ where: { key }, update: { current: max }, create: { key, current: max } });
  }
  const row = await prisma.numberSequence.upsert({
    where: { key }, update: { current: { increment: 1 } }, create: { key, current: 1 },
  });
  return row.current;
}
const num = (prefix: string, n: number) => `${prefix}-26-${String(n).padStart(5, "0")}`;

async function main() {
  // ── accounts the expense GL needs ─────────────────────────
  const ensureAcc = async (code: string, name: string, type: any, isGroup = false) =>
    prisma.account.upsert({ where: { code }, update: {}, create: { code, name, type, isGroup } });
  await ensureAcc("1005", "Cash in Hand", "ASSET");
  await ensureAcc("5500", "Travelling & Conveyance", "EXPENSE");
  await ensureAcc("5600", "Office & Administrative", "EXPENSE");
  await ensureAcc("5700", "Miscellaneous Expenses", "EXPENSE");
  await ensureAcc("5900", "Taxes & Statutory", "EXPENSE");

  // ── expenses with GL posting (Dr category / Cr cash-bank) ──
  await prisma.journalEntry.deleteMany({ where: { narration: { contains: "EXP-26-" } } });
  await prisma.expense.deleteMany({});
  const [parties, cashAcc, bankAcc] = await Promise.all([
    prisma.party.findMany(),
    prisma.account.findUnique({ where: { code: "1005" } }),
    prisma.account.findUnique({ where: { code: "1200" } }),
  ]);
  const vendor = (name: string) => parties.find((p) => p.name === name);

  const expenses = [
    { category: "Utility", daysAgo: 24, description: "Compressor power unit 3 phase billing", amount: 18700, tax: 3366, mode: "BANK", party: "Shakti Steel Traders" },
    { category: "Material", daysAgo: 18, description: "Cutting wheels & coolant drums (monthly store)", amount: 4350, tax: 783, mode: "CASH", party: null },
    { category: "Travel", daysAgo: 11, description: "Site visit — customer inspection at Aqua Valves", amount: 2860, tax: 0, mode: "BANK", party: "Aqua Valves & Fittings" },
    { category: "Office", daysAgo: 6, description: "Printer toner + stationery restock", amount: 1450, tax: 0, mode: "UPI", party: null },
    { category: "Tax", daysAgo: 3, description: "Professional tax + PF admin charges", amount: 6200, tax: 0, mode: "BANK", party: null },
  ];
  for (const e of expenses) {
    const n = await nextSeq("EXP", "exp");
    const number = num("EXP", n);
    const exp = await prisma.expense.create({
      data: {
        number, date: d(e.daysAgo), category: e.category, description: e.description,
        amount: e.amount, taxAmount: e.tax, paymentMode: e.mode,
        partyId: e.party ? (vendor(e.party)?.id ?? null) : null,
      },
    });
    const expAcc = await prisma.account.findUnique({ where: { code: EXPENSE_ACCOUNT[e.category] ?? "5700" } });
    const creditAcc = e.mode === "CASH" ? cashAcc : bankAcc;
    const debit = e.amount + e.tax;
    const jn = await nextSeq("JE", "je");
    await prisma.journalEntry.create({
      data: {
        number: num("JE", jn), date: d(e.daysAgo),
        narration: `Expense ${number} — ${e.description}`,
        status: "POSTED", totalDebit: debit, totalCredit: debit,
        lines: {
          create: [
            { accountId: expAcc!.id, debit, credit: 0, notes: `${e.category} expense ${number}` },
            { accountId: creditAcc!.id, debit: 0, credit: debit, notes: `${e.mode} ${number}` },
          ],
        },
      },
    });
  }

  // ── multi-invoice receipt (ERPNext payment entry) ───────────
  await prisma.journalEntry.deleteMany({ where: { narration: { contains: "PAY-26-00010" } } });
  // remove old payment 10 + its invoice payments, rebuild as allocation set
  const oldPay = await prisma.payment.findFirst({ where: { number: "PAY-26-00010" } });
  if (oldPay) {
    await prisma.paymentAllocation.deleteMany({ where: { paymentId: oldPay.id } });
    await prisma.invoicePayment.deleteMany({ where: { invoiceId: oldPay.invoiceId ?? -1, reference: null } });
    await prisma.payment.delete({ where: { id: oldPay.id } });
  }
  // pick two open invoices of the same party (an OVERDUE + a PARTIALLY_PAID)
  const candidates = await prisma.salesInvoice.findMany({
    where: { status: { in: ["PARTIALLY_PAID", "OVERDUE", "ISSUED"] } },
    include: { payments: true },
    orderBy: { id: "asc" },
  });
  const byParty = new Map<number, typeof candidates>();
  for (const inv of candidates) {
    const openAmt = Number(inv.total) - inv.payments.reduce((s: number, p: any) => s + Number(p.amount), 0);
    if (openAmt <= 100) continue;
    const list = byParty.get(inv.partyId) ?? [];
    list.push(inv);
    byParty.set(inv.partyId, list);
  }
  let multiParty: typeof candidates | undefined;
  for (const list of byParty.values()) if (list.length >= 2) { multiParty = list; break; }

  if (multiParty) {
    const n = await nextSeq("PAY", "pay");
    const number = num("PAY", n);
    const [a, b] = multiParty;
    const openA = Number(a.total) - a.payments.reduce((s: number, p: any) => s + Number(p.amount), 0);
    const allocA = Math.round(openA * 0.6 * 100) / 100;
    const allocB = Math.round((Number(b.total) - b.payments.reduce((s: number, p: any) => s + Number(p.amount), 0)) * 0.4 * 100) / 100;
    const total = allocA + allocB;
    const pay = await prisma.payment.create({
      data: { number, date: d(1), direction: "RECEIPT", partyId: a.partyId, amount: total, mode: "BANK",
        reference: "UTR-N002-A7788", notes: `Combined receipt across ${a.number} + ${b.number}` },
    });
    for (const [inv, amt] of [[a, allocA], [b, allocB]] as [any, number][]) {
      await prisma.paymentAllocation.create({ data: { paymentId: pay.id, invoiceId: inv.id, amount: amt } });
      await prisma.invoicePayment.create({ data: { invoiceId: inv.id, date: d(1), amount: amt, mode: "BANK", reference: "UTR-N002-A7788" } });
      const paid = inv.payments.reduce((s: number, p: any) => s + Number(p.amount), 0) + amt;
      await prisma.salesInvoice.update({
        where: { id: inv.id },
        data: {
          amountPaid: paid,
          status: paid >= Number(inv.total) - 0.01 ? "PAID" : "PARTIALLY_PAID",
        },
      });
    }
    // one bank journal for the whole receipt
    const jn = await nextSeq("JE", "je");
    await prisma.journalEntry.create({
      data: {
        number: num("JE", jn), date: d(1), narration: `Receipt ${number} — combined allocation`,
        status: "POSTED", totalDebit: total, totalCredit: total,
        lines: { create: [
          { accountId: bankAcc!.id, debit: total, credit: 0, notes: `Receipt ${number}` },
          { accountId: (await prisma.account.findUnique({ where: { code: "1100" } }))!.id, debit: 0, credit: total, notes: "Against invoices" },
        ] },
      },
    });
  }

  // ── a delivered dispatch with driver / e-way detail ────────
  const oldDc = await prisma.dispatchChallan.findFirst({ where: { number: "DC-26-00010" } });
  if (oldDc) {
    await prisma.dispatchChallan.delete({ where: { id: oldDc.id } });
  }
  const wh = await prisma.warehouse.findFirst({ where: { code: "WH-MAIN" } });
  const items = await prisma.item.findMany({ where: { type: "FINISHED" }, take: 2, orderBy: { id: "asc" } });
  if (items.length === 2) {
    const n = await nextSeq("DC", "dc");
    const number = num("DC", n);
    const party = parties.find((p) => p.type !== "SUPPLIER");
    const dc = await prisma.dispatchChallan.create({
      data: {
        number, date: d(12), partyId: party!.id,
        vehicleNo: "MH12 GH 4471", driverName: "Ramesh Yadav", driverPhone: "9822014471",
        ewayBillNo: "3810-8821-7703", status: "DELIVERED", deliveredAt: d(11),
        lines: { create: [{ itemId: items[0].id, qty: 40 }, { itemId: items[1].id, qty: 15 }] },
      },
    });
    // stock left the building on dispatch date — write the two OUT movements
    const dcLines = await prisma.dispatchLine.findMany({ where: { challanId: dc.id } });
    for (const l of dcLines) {
      await prisma.stockLedger.create({
        data: {
          itemId: l.itemId, warehouseId: wh!.id, date: d(12),
          refType: "DISPATCH", refId: dc.id, refNo: number,
          qtyOut: Number(l.qty), balance: 0,
          notes: "seeded delivered dispatch",
        },
      });
    }
  }

  console.log("seed3 done: expenses", await prisma.expense.count(),
    "| allocations", await prisma.paymentAllocation.count(),
    "| delivered dispatch", (await prisma.dispatchChallan.findFirst({ where: { status: "DELIVERED" } }))?.number);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
