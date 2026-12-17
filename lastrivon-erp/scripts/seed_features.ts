/**
 * Seed round 4 — user-requested features:
 *   MSEB numbers on parties · sizes + rate history on items · HSN approval
 *   tasks (one overdue so the 1-week reminder fires, one fresh, one submitted)
 *   · vendor-tracking state on jobwork (used/rejected/returned + reject
 *   location) · an overdue jobwork challan (3-day return reminder) · an issue
 *   slip to BAY-02 for a flange project/BOM · a credit note for rejections.
 * Idempotent: clears and re-creates only the rows it owns.
 */
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const d = (daysAgo: number) => new Date(Date.now() - daysAgo * 86400000);

async function nextNo(prefix: string): Promise<string> {
  const yy = String(new Date().getFullYear()).slice(-2);
  const key = `${prefix}-${yy}`;
  const seq = await prisma.$transaction(async (tx) => {
    const e = await tx.numberSequence.findUnique({ where: { key } });
    if (e) return tx.numberSequence.update({ where: { key }, data: { current: { increment: 1 } } });
    return tx.numberSequence.create({ data: { key, current: 1 } });
  });
  return `${prefix}-${yy}-${String(seq.current).padStart(5, "0")}`;
}

async function movement(m: {
  itemId: number; warehouseId: number; date: Date; refType: string;
  refId?: number | null; refNo?: string | null; qtyIn?: number; qtyOut?: number; notes?: string | null;
}) {
  const last = await prisma.stockLedger.findFirst({
    where: { itemId: m.itemId, warehouseId: m.warehouseId },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    select: { balance: true },
  });
  const prev = last ? Number(last.balance) : 0;
  const balance = Math.round((prev + (m.qtyIn ?? 0) - (m.qtyOut ?? 0)) * 1000) / 1000;
  if (balance < 0) throw new Error(`negative stock for item ${m.itemId} in wh ${m.warehouseId}`);
  return prisma.stockLedger.create({
    data: {
      itemId: m.itemId, warehouseId: m.warehouseId, date: m.date, refType: m.refType,
      refId: m.refId ?? null, refNo: m.refNo ?? null,
      qtyIn: m.qtyIn ?? 0, qtyOut: m.qtyOut ?? 0, balance, notes: m.notes ?? null,
    },
  });
}

async function main() {
  console.log("seed_features: starting");

  // ── 1) Bay warehouse ───────────────────────────────────────
  const bayWh = await prisma.warehouse.upsert({
    where: { code: "WH-BAY" }, update: {},
    create: { code: "WH-BAY", name: "Shop Floor Bays" },
  });
  const rmWh = await prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-RM" } });
  const mainWh = await prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-MAIN" } });

  // ── 2) MSEB consumer numbers on a few parties ──────────────
  const mseb: Record<string, string> = {
    "C-0001": "041234567890", "C-0002": "041239876543", "C-0005": "041245678912",
    "C-0010": "041265432198", "S-0001": "041271234567", "S-0004": "041287654321",
  };
  for (const [code, no] of Object.entries(mseb)) {
    await prisma.party.updateMany({ where: { code }, data: { msebNo: no } });
  }

  // ── 3) Sizes + rate history on existing items ───────────────
  const sizes: Record<string, string> = {
    "RB-20-SS304": "20mm", "RB-25-EN8": "25mm", "RB-30-EN19": "30mm", "RB-40-SS316": "40mm",
    "RB-50-EN8": "50mm", "RB-60-MS": "60mm", "PP-50-SS304": "50NB", "PP-80-SS316": "80NB",
    "PP-100-MS": "100NB", "PL-12-SS304": "12mm", "PL-20-MS": "20mm", "PL-25-SS316": "25mm",
  };
  for (const [code, size] of Object.entries(sizes)) {
    await prisma.item.updateMany({ where: { code }, data: { size } });
  }

  const rb20 = await prisma.item.findUniqueOrThrow({ where: { code: "RB-20-SS304" } });
  const rb25 = await prisma.item.findUniqueOrThrow({ where: { code: "RB-25-EN8" } });
  await prisma.itemRateHistory.deleteMany({ where: { itemId: { in: [rb20.id, rb25.id] } } });
  await prisma.itemRateHistory.createMany({
    data: [
      { itemId: rb20.id, purchaseRate: 195, saleRate: 240, source: "CREATE", changedAt: d(40) },
      { itemId: rb20.id, purchaseRate: 204, saleRate: 240, source: "GRN", refNo: "GRN-26-00002", changedAt: d(25) },
      { itemId: rb20.id, purchaseRate: 210, saleRate: 262, source: "MANUAL", changedAt: d(6) },
      { itemId: rb25.id, purchaseRate: 84, saleRate: 110, source: "CREATE", changedAt: d(38) },
      { itemId: rb25.id, purchaseRate: 92, saleRate: 118, source: "MANUAL", changedAt: d(12) },
    ],
  });

  // ── 4) HSN tasks ──────────────────────────────────────────
  await prisma.hsnTask.deleteMany({});
  await prisma.item.deleteMany({ where: { code: { in: ["FG-COUPLING-DN50", "FG-SPROCKET-EN9", "CON-DRAWING-INK"] } } });

  const coupling = await prisma.item.create({
    data: { code: "FG-COUPLING-DN50", name: "Machined Coupling DN50 EN9", type: "FINISHED", metal: "EN9", size: "50mm", gstRate: 18 },
  });
  const sprocket = await prisma.item.create({
    data: { code: "FG-SPROCKET-EN9", name: "Sprocket Blank EN9 32T", type: "FINISHED", metal: "EN9", size: "32T", gstRate: 18 },
  });
  const ink = await prisma.item.create({
    data: { code: "CON-DRAWING-INK", name: "Drawing Ink (blueprint)", type: "CONSUMABLE", gstRate: 18 },
  });
  await prisma.hsnTask.createMany({
    data: [
      // overdue — the one-week reminder fires the moment notifications are read
      { itemId: coupling.id, urgency: "OPTIONAL", requestedAt: d(9), dueAt: d(2) },
      // overdue and urgent
      { itemId: sprocket.id, urgency: "URGENT", requestedAt: d(11), dueAt: d(4) },
      // fresh — no reminder for another week
      { itemId: ink.id, urgency: "OPTIONAL", requestedAt: d(0), dueAt: d(-7) },
    ],
  });
  const submittedItem = await prisma.item.create({
    data: { code: "FG-BRACKET-QT", name: "Quenched & Tempered Bracket", type: "FINISHED", metal: "MS", size: "6in", gstRate: 18 },
  });
  await prisma.hsnTask.create({
    data: { itemId: submittedItem.id, urgency: "OPTIONAL", hsn: "732619", requestedAt: d(5), dueAt: d(-2), submittedAt: d(1) },
  });

  // ── 5) Jobwork: enrich JW-26-00001 with vendor tracking ─────
  const jw1 = await prisma.jobworkChallan.findFirst({ where: { number: "JW-26-00001" } });
  if (jw1) {
    const line1 = await prisma.jobworkLine.findFirst({ where: { challanId: jw1.id } });
    if (line1) {
      // 100 sent · 60 good back (already) · 30 consumed at vendor · 4 rejected
      // at rack B2 · nothing of the rejects returned → 6 pending
      await prisma.jobworkLine.update({
        where: { id: line1.id },
        data: { qtyUsed: 30, qtyRejected: 4, qtyReturned: 0, rejectLocation: "Vendor rack B2" },
      });
    }
    // credit note for the 4 rejected pieces @ ₹22 processing = ₹88
    await prisma.creditDebitNote.deleteMany({ where: { refType: "JOBWORK", refId: jw1.id } });
    const cnNo = await nextNo("CN");
    const jeNo = await nextNo("JE");
    await prisma.creditDebitNote.create({
      data: {
        number: cnNo, kind: "CREDIT", date: d(3), partyId: jw1.partyId,
        refType: "JOBWORK", refId: jw1.id, refNo: jw1.number, qty: 4, amount: 88,
        reason: "Rejected pieces on jobwork JW-26-00001", status: "POSTED",
      },
    });
    const [creditors, jobworkAcc] = await Promise.all([
      prisma.account.findUniqueOrThrow({ where: { code: "2100" } }),
      prisma.account.findUniqueOrThrow({ where: { code: "5110" } }),
    ]);
    await prisma.journalEntry.create({
      data: {
        number: jeNo, date: d(3), narration: `Credit note ${cnNo} (JOBWORK JW-26-00001)`, status: "POSTED",
        totalDebit: 88, totalCredit: 88,
        lines: { create: [
          { accountId: creditors.id, debit: 88, credit: 0, notes: "Rejection credit from vendor" },
          { accountId: jobworkAcc.id, debit: 0, credit: 88, notes: "Jobwork charges reduced" },
        ] },
      },
    });
  }

  // ── 6) Jobwork: an overdue return (3-day reminder) ───────────
  await prisma.jobworkChallan.deleteMany({ where: { number: "JW-26-00002" } });
  const vendor = await prisma.party.findUniqueOrThrow({ where: { code: "S-0004" } });
  const bolts = await prisma.item.findUniqueOrThrow({ where: { code: "HW-BOLT-M16" } });
  const jw2No = await nextNo("JW");
  const jw2 = await prisma.jobworkChallan.create({
    data: {
      number: jw2No, date: d(16), partyId: vendor.id, status: "ISSUED",
      expectedReturnDate: d(8), drawingRef: "DRG-1087 / Rev C",
      notes: "Galvanising lot — drawing-wise calculation awaited from vendor",
      lines: { create: { itemId: bolts.id, qtySent: 300, rate: 20 } },
    },
  });
  await movement({ itemId: bolts.id, warehouseId: mainWh.id, date: d(16), refType: "JOBWORK_OUT", refId: jw2.id, refNo: jw2No, qtyOut: 300 });

  // ── 7) Issue slip to BAY-02 for the flange project ─────────
  await prisma.issueSlip.deleteMany({ where: { number: { startsWith: "IS-26-" } } });
  const jc = await prisma.jobcard.findFirst({ where: { projectNumber: "PRJ-2026-015" } });
  const bom = await prisma.bom.findUniqueOrThrow({ where: { code: "BOM-FL-DN50" } });
  const bar20 = await prisma.item.findUniqueOrThrow({ where: { code: "RB-20-SS304" } });
  const isNo = await nextNo("IS");
  const slip = await prisma.issueSlip.create({
    data: {
      number: isNo, date: d(2), warehouseId: rmWh.id, bay: "BAY-02",
      equipment: "CNC LATHE-02", jobcardId: jc?.id ?? null, bomId: bom.id,
      issuedTo: "Operator S. Patil", status: "ISSUED",
      notes: "Flange DN50 lot 80 — material issued per BOM for PRJ-2026-015",
      lines: { create: [
        { itemId: bar20.id, qty: 20, remarks: "Bar stock for 80 flanges" },
        { itemId: bolts.id, qty: 80, remarks: "Bolting per BOM (4 per flange)" },
      ] },
    },
  });
  await movement({ itemId: bar20.id, warehouseId: rmWh.id, date: d(2), refType: "ISSUE_SLIP_OUT", refId: slip.id, refNo: isNo, qtyOut: 20, notes: "Issued to BAY-02" });
  await movement({ itemId: bar20.id, warehouseId: bayWh.id, date: d(2), refType: "ISSUE_SLIP_IN", refId: slip.id, refNo: isNo, qtyIn: 20, notes: "Issued to BAY-02 · CNC LATHE-02" });
  await movement({ itemId: bolts.id, warehouseId: rmWh.id, date: d(2), refType: "ISSUE_SLIP_OUT", refId: slip.id, refNo: isNo, qtyOut: 80, notes: "Issued to BAY-02" });
  await movement({ itemId: bolts.id, warehouseId: bayWh.id, date: d(2), refType: "ISSUE_SLIP_IN", refId: slip.id, refNo: isNo, qtyIn: 80, notes: "Issued to BAY-02 · CNC LATHE-02" });

  console.log("seed_features: done ✓");
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
