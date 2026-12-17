/**
 * Fixup for seed3 artefacts:
 *  1. remove the duplicate run-2 delivered challan (keep the latest),
 *     rebuild its stock rows with a proper running balance;
 *  2. create a second open invoice for one party, then post the ERPNext-style
 *     multi-invoice receipt across both.
 */
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const d = (daysAgo: number) => new Date(Date.now() - daysAgo * 86400000);

async function syncSeq(key: string, prefix: string, model: "je" | "pay" | "inv") {
  const rows =
    model === "je" ? await prisma.journalEntry.findMany({ select: { number: true } }) :
    model === "pay" ? await prisma.payment.findMany({ select: { number: true } }) :
    await prisma.salesInvoice.findMany({ select: { number: true } });
  const max = rows.reduce((m, r) => {
    const sfx = Number(String(r.number).replace(`${prefix}-26-`, ""));
    return Number.isFinite(sfx) ? Math.max(m, sfx) : m;
  }, 0);
  await prisma.numberSequence.upsert({ where: { key }, update: { current: max }, create: { key, current: max } });
  const row = await prisma.numberSequence.upsert({ where: { key }, update: { current: { increment: 1 } }, create: { key, current: 1 } });
  return row.current;
}
const num = (p: string, n: number) => `${p}-26-${String(n).padStart(5, "0")}`;

async function main() {
  // ── 1. dedupe delivered challans + rebuild stock balances ──
  const mine = await prisma.dispatchChallan.findMany({
    where: { driverName: { not: null } },
    orderBy: { id: "asc" }, include: { lines: true },
  });
  for (const dc of mine.slice(0, -1)) { // keep only the last
    await prisma.stockLedger.deleteMany({ where: { refType: "DISPATCH", refId: dc.id } });
    await prisma.dispatchChallan.delete({ where: { id: dc.id } });
    console.log("removed duplicate", dc.number);
  }
  const keep = mine[mine.length - 1];
  if (keep) {
    const wh = await prisma.warehouse.findFirst({ where: { code: "WH-MAIN" } });
    await prisma.stockLedger.deleteMany({ where: { refType: "DISPATCH", refId: keep.id } });
    for (const l of keep.lines) {
      const last = await prisma.stockLedger.findFirst({
        where: { itemId: l.itemId, warehouseId: wh!.id, id: { not: undefined } },
        orderBy: { id: "desc" },
      });
      const prev = last ? Number(last.balance) : 0;
      await prisma.stockLedger.create({
        data: {
          itemId: l.itemId, warehouseId: wh!.id, date: keep.date,
          refType: "DISPATCH", refId: keep.id, refNo: keep.number,
          qtyOut: Number(l.qty), balance: prev - Number(l.qty),
          notes: `Delivered dispatch ${keep.number}`,
        },
      });
    }
    console.log("rebuilt stock rows for", keep.number);
  }

  // ── 2. second open invoice + multi-allocation receipt ──────
  const open = await prisma.salesInvoice.findMany({
    where: { status: { in: ["PARTIALLY_PAID", "OVERDUE", "ISSUED"] } },
    include: { payments: true, party: true, lines: true },
    orderBy: { id: "asc" },
  });
  const byParty = new Map<number, typeof open>();
  for (const i of open) {
    if (Number(i.total) - i.payments.reduce((s: number, p: any) => s + Number(p.amount), 0) <= 100) continue;
    const l = byParty.get(i.partyId) ?? [];
    l.push(i);
    byParty.set(i.partyId, l);
  }
  const partyId = [...byParty.keys()][0];
  if (partyId === undefined) { console.log("no open invoices — nothing to allocate"); return; }
  const first = byParty.get(partyId)![0];
  const party = first.party;
  const partyState = party.stateCode ?? 0;
  const intra = partyState === 27; // company stateCode 27

  // create a small second invoice for the same party (Service/parts)
  const invN = await syncSeq("INV", "INV", "inv");
  const number = num("INV", invN);
  const qty = 10, rate = 1450;
  const subtotal = qty * rate;
  const tax = Math.round(subtotal * 0.18 * 100) / 100;
  const cgst = intra ? tax / 2 : 0, sgst = intra ? tax / 2 : 0, igst = intra ? 0 : tax;
  const total = Math.round((subtotal + tax) * 100) / 100;
  const second = await prisma.salesInvoice.create({
    data: {
      number, date: d(4), dueDate: d(-10), partyId, status: "ISSUED",
      subtotal, cgst, sgst, igst, total, amountPaid: 0,
      notes: "Consumables & spares follow-up order",
      lines: { create: [{ itemId: first.lines[0]?.itemId ?? 1, description: "Spares & consumables follow-up", qty, rate, gstRate: 18, amount: subtotal }] },
    },
  });
  // balanced GL journal for the new invoice (app pattern)
  const debtors = await prisma.account.findUnique({ where: { code: "1100" } });
  const sales = await prisma.account.findUnique({ where: { code: "4100" } });
  const oCgst = await prisma.account.findUnique({ where: { code: "2210" } });
  const oIgst = await prisma.account.findUnique({ where: { code: "2230" } });
  const jn = await syncSeq("JE", "JE", "je");
  await prisma.journalEntry.create({
    data: {
      number: num("JE", jn), date: d(4), narration: `Invoice ${number} — ${party.name}`,
      status: "POSTED", totalDebit: total, totalCredit: total,
      lines: { create: intra ? [
        { accountId: debtors!.id, debit: total, credit: 0 },
        { accountId: sales!.id, debit: 0, credit: subtotal },
        { accountId: oCgst!.id, debit: 0, credit: tax / 2 },
        { accountId: oCgst!.id, debit: 0, credit: tax / 2 },
      ] : [
        { accountId: debtors!.id, debit: total, credit: 0 },
        { accountId: sales!.id, debit: 0, credit: subtotal },
        { accountId: oIgst!.id, debit: 0, credit: tax },
      ] },
    },
  });

  // multi-invoice receipt: 60% of first open + 40% of the new invoice
  const openA = Number(first.total) - first.payments.reduce((s: number, p: any) => s + Number(p.amount), 0);
  const allocA = Math.round(openA * 0.6 * 100) / 100;
  const allocB = Math.round(total * 0.4 * 100) / 100;
  const payTotal = allocA + allocB;
  const payN = await syncSeq("PAY", "PAY", "pay");
  const payNumber = num("PAY", payN);
  const pay = await prisma.payment.create({
    data: { number: payNumber, date: d(1), direction: "RECEIPT", partyId, amount: payTotal,
      mode: "BANK", reference: "UTR-88213-4471", notes: `Combined receipt across ${first.number} + ${second.number}` },
  });
  for (const [inv, amt] of [[first, allocA], [second, allocB]] as [any, number][]) {
    await prisma.paymentAllocation.create({ data: { paymentId: pay.id, invoiceId: inv.id, amount: amt } });
    await prisma.invoicePayment.create({ data: { invoiceId: inv.id, date: d(1), amount: amt, mode: "BANK", reference: "UTR-88213-4471" } });
    const paidBefore = (inv.payments ?? []).reduce((s: number, p: any) => s + Number(p.amount), 0);
    const paid = paidBefore + amt;
    await prisma.salesInvoice.update({
      where: { id: inv.id },
      data: { amountPaid: paid, status: paid >= Number(inv.total) - 0.01 ? "PAID" : "PARTIALLY_PAID" },
    });
  }
  const jn2 = await syncSeq("JE", "JE", "je");
  const bank = await prisma.account.findUnique({ where: { code: "1200" } });
  await prisma.journalEntry.create({
    data: {
      number: num("JE", jn2), date: d(1), narration: `Receipt ${payNumber} — combined allocation`,
      status: "POSTED", totalDebit: payTotal, totalCredit: payTotal,
      lines: { create: [
        { accountId: bank!.id, debit: payTotal, credit: 0, notes: `Receipt ${payNumber}` },
        { accountId: debtors!.id, debit: 0, credit: payTotal, notes: `${first.number} + ${second.number}` },
      ] },
    },
  });

  console.log(`allocation receipt ${payNumber}: ${first.number} ← ₹${allocA}, ${second.number} ← ₹${allocB}`);
  console.log("allocations now:", await prisma.paymentAllocation.count());
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
