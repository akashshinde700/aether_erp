import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../../src/lib/auth";
import { todayISO } from "../../src/lib/format";
import { nextNumber } from "../../src/lib/numbering";
import { ALLOC_META, addDays, dayStart, isAllocRefType, round3, type AllocRefType } from "../../src/lib/lots";
import {
  allocateLotsTx, allocationView, drawJobworkLotsTx, lotActionTx, lotReconciliation, openingLotsTx, produceLotsTx, productionLotView,
  receiveLotsTx, updateTrackingTx, type AllocationView,
} from "../../src/server/api/lots";
import type { SeedCtx } from "./types";

/*
 * Lot / serial demo data, written through the real lot logic (src/server/api/lots.ts) so balances,
 * genealogy, statuses and audit rows match what the app itself records. The stock ledger is not
 * touched: lots are an overlay on the core seed's movements.
 *
 *  - Tracking on: bar stock RB-20 / RB-25 / RB-40 (lot, QC release), coolant (lot, 365-day shelf
 *    life), DN50 flanges (lot), DN80 flanges (lot + serial numbers).
 *  - Opening lots for the 1 Oct stock (RB-25's opening stock is left outside lots, so the
 *    reconciliation screen has something to show); coolant split in two lots, one near and one past
 *    expiry; DN80 serials FLG80-0001…0060.
 *  - GRN lots with heat numbers: GRN-1 RB-20 released by a passed incoming QC, RB-25 in quarantine;
 *    GRN-4 coolant released.
 *  - Production PB-1…3: output lots, consumed bar lots picked FEFO, genealogy edges (DN80 output
 *    serials FLG80-0061…0085).
 *  - Allocations in date order: each dispatch takes the batch made for it (else FEFO); challans and
 *    the issue slip FEFO; dispatched serials carry a 12-month warranty.
 *  - Job work the core seed sent out (JW-26-00003, RB-20 bar) takes its lots the way the app does
 *    (JOBWORK_OUT, FEFO on the challan date); anything else still ahead of the ledger is aligned
 *    with an adjustment; the RB-40 opening heat put on hold over a certificate mismatch.
 */

type Tx = Prisma.TransactionClient;
const TX = { timeout: 120_000, maxWait: 20_000 };
const iso = (d: Date) => todayISO(d);

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser | null> {
  const u = await ctx.prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, role: true, departmentId: true },
  });
  return u ? { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null } : null;
}

/** One seed step in its own transaction; a failure is logged and the rest of the seed carries on. */
async function step(ctx: SeedCtx, name: string, fn: (tx: Tx) => Promise<void>): Promise<boolean> {
  try {
    await ctx.prisma.$transaction(fn, TX);
    return true;
  } catch (e) {
    console.warn(`seedLots: ${name} skipped — ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

const serialSeries = (prefix: string, from: number, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(from + i).padStart(4, "0")}`);

/** Allocation picks for one line: the newest production lot that covers it for dispatches, else FEFO. */
function picksFor(refType: AllocRefType, line: AllocationView["lines"][number], batchLots: Set<number>) {
  const need = line.remaining;
  const usable = line.candidates.filter((c) => c.pickable && c.available > 0);
  if (refType === "DISPATCH") {
    const made = usable
      .filter((c) => batchLots.has(c.lotId) && c.available >= need)
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))[0];
    if (made) return [{ lotId: made.lotId, qty: need, serials: made.serials }];
  }
  return usable.filter((c) => c.suggested > 0).map((c) => ({ lotId: c.lotId, qty: c.suggested, serials: c.serials }));
}

export async function seedLots(ctx: SeedCtx): Promise<void> {
  const { prisma, itemIds, whIds } = ctx;
  const admin = await sessionUser(ctx, "admin@shreeforge.example.com");
  const codes = ["RB-20-SS304", "RB-25-EN8", "RB-40-SS316", "CON-COOLANT", "FG-FLANGE-DN50-SS304", "FG-FLANGE-DN80-SS316"];
  if (!admin || codes.some((c) => !itemIds[c]) || !whIds["WH-RM"] || !whIds["WH-FG"]) {
    console.warn("seedLots: core items, warehouses or the admin user are missing — skipped");
    return;
  }
  const id = (code: string) => itemIds[code];

  // ── 1. which items carry lots / serials ──
  await step(ctx, "tracking settings", async (tx) => {
    const settings: [string, Record<string, unknown>][] = [
      ["RB-20-SS304", { lotTracked: true }],
      ["RB-25-EN8", { lotTracked: true }],
      ["RB-40-SS316", { lotTracked: true }],
      ["CON-COOLANT", { lotTracked: true, shelfLifeDays: 365 }],
      ["FG-FLANGE-DN50-SS304", { lotTracked: true }],
      ["FG-FLANGE-DN80-SS316", { lotTracked: true, serialTracked: true }],
    ];
    for (const [code, body] of settings) await updateTrackingTx(tx, id(code), body, admin);
  });

  // ── 2. opening lots for the stock on hand when tracking starts (the opening stock entry) ──
  const opening = await prisma.stockLedger.findMany({
    where: { refType: "OPENING", itemId: { in: codes.map(id) } },
    select: { itemId: true, warehouseId: true, date: true, qtyIn: true },
  });
  const openingOf = (code: string) => opening.find((o) => o.itemId === id(code) && Number(o.qtyIn) > 0);
  const today = dayStart(new Date());
  const openingLots: [string, (day: Date, qty: number) => Record<string, unknown>[]][] = [
    ["RB-20-SS304", (day, qty) => [{ qty, supplierLotNo: "HT-23-0918", mfgDate: iso(addDays(day, -75)), remarks: "Opening stock · MTC EN 10204 3.1 on file" }]],
    ["RB-40-SS316", (day, qty) => [{ qty, supplierLotNo: "HT-23-1102", mfgDate: iso(addDays(day, -60)), remarks: "Opening stock" }]],
    ["CON-COOLANT", (day, qty) => {
      // one drum batch expiring in about three weeks, one already past expiry (FEFO skips it)
      const soon = addDays(today, 22);
      const past = addDays(today, -23);
      const mfgOf = (expiry: Date) => {
        const mfg = addDays(expiry, -365);
        return mfg.getTime() > day.getTime() ? addDays(day, -30) : mfg;
      };
      const split = past.getTime() >= day.getTime() && qty >= 2;
      const a = split ? round3(qty * 0.625) : qty;
      const rows: Record<string, unknown>[] = [{ qty: a, supplierLotNo: "SV-CB-2601", mfgDate: iso(mfgOf(soon)), expiryDate: iso(soon), remarks: "Opening stock · drum batch" }];
      if (split) rows.push({ qty: round3(qty - a), supplierLotNo: "SV-CB-2512", mfgDate: iso(mfgOf(past)), expiryDate: iso(past), remarks: "Opening stock · older drum batch" });
      return rows;
    }],
    ["FG-FLANGE-DN50-SS304", (_day, qty) => [{ qty, remarks: "Opening stock" }]],
    ["FG-FLANGE-DN80-SS316", (_day, qty) => [{ qty, serialNos: serialSeries("FLG80-", 1, Math.round(qty)), remarks: "Opening stock, serials stamped at count" }]],
  ];
  for (const [code, lotsFor] of openingLots) {
    const row = openingOf(code);
    if (!row) continue;
    const day = dayStart(row.date);
    await step(ctx, `opening lots ${code}`, async (tx) => {
      await openingLotsTx(tx, { itemId: row.itemId, warehouseId: row.warehouseId, date: iso(day), lots: lotsFor(day, Number(row.qtyIn)) }, admin);
    });
  }

  // ── 3. GRN lots (heat numbers), incoming QC release ──
  const grnLines = await prisma.grnLine.findMany({
    where: { itemId: { in: codes.map(id) }, qtyAccepted: { gt: 0 }, grn: { status: "ACCEPTED" } },
    select: { id: true, itemId: true, qtyAccepted: true, grn: { select: { id: true, number: true, date: true } } },
    orderBy: { id: "asc" },
  });
  const heats: Record<string, string[]> = {
    "RB-20-SS304": ["HT-24531"],
    "RB-25-EN8": ["HT-24588", "HT-24590"],
    "RB-40-SS316": ["HT-24702"],
    "CON-COOLANT": ["SV-CB-2611"],
  };
  const releaseByGrn = new Map<number, number[]>();
  for (const line of grnLines) {
    const code = codes.find((c) => id(c) === line.itemId)!;
    const names = heats[code];
    if (!names) continue;
    const qty = Number(line.qtyAccepted);
    const day = dayStart(line.grn.date);
    const split = names.length === 2 ? [round3(qty * 0.6), round3(qty - round3(qty * 0.6))] : [qty];
    await step(ctx, `GRN lots ${line.grn.number} ${code}`, async (tx) => {
      const res = await receiveLotsTx(tx, {
        grnLineId: line.id,
        lots: split.map((q, i) => ({ qty: q, supplierLotNo: names[i], mfgDate: iso(addDays(day, code === "CON-COOLANT" ? -13 : -21 - i * 4)) })),
      }, admin);
      // RB-20 passes incoming inspection; RB-25 stays in quarantine for the demo.
      if (code === "RB-20-SS304") releaseByGrn.set(line.grn.id, [...(releaseByGrn.get(line.grn.id) ?? []), ...res.lots.map((l) => l.id)]);
    });
  }
  for (const [grnId, lotIds] of releaseByGrn) {
    await step(ctx, `incoming QC release GRN ${grnId}`, async (tx) => {
      // Only lots still in quarantine need the inspection (items without incoming QC are released on receipt).
      const waiting = await tx.inventoryLot.findMany({ where: { id: { in: lotIds }, status: "QUARANTINE" }, select: { id: true, qtyReceived: true } });
      if (!waiting.length) return;
      const inspected = round3(waiting.reduce((s, l) => s + Number(l.qtyReceived), 0));
      const grn = await tx.gRN.findUniqueOrThrow({ where: { id: grnId }, select: { id: true, number: true, date: true } });
      const qc = await tx.qualityCheck.create({
        data: {
          number: await nextNumber("QC", tx),
          date: addDays(dayStart(grn.date), 1),
          refType: "GRN",
          refNo: grn.number,
          grnId: grn.id,
          result: "PASS",
          inspectedQty: inspected,
          acceptedQty: inspected,
          rejectedQty: 0,
          inspector: "R. Patil",
          remarks: "Incoming inspection of bar stock heat HT-24531",
          lines: {
            create: [
              { parameter: "Material test certificate", expected: "EN 10204 3.1, heat no on bar", actual: "HT-24531 matches", result: "PASS" },
              { parameter: "Diameter", expected: "20.0 +0.5/-0 mm", actual: "20.2 mm", result: "PASS" },
              { parameter: "Hardness", expected: "HB 160-200", actual: "HB 178", result: "PASS" },
            ],
          },
        },
        select: { id: true },
      });
      for (const lot of waiting) {
        await lotActionTx(tx, lot.id, "release", { qualityCheckId: qc.id }, admin);
        // the release happened the day after receipt, when the QC passed
        await tx.lotMovement.updateMany({ where: { lotId: lot.id, refType: "STATUS", refNo: "QUARANTINE>RELEASED" }, data: { date: addDays(dayStart(grn.date), 1) } });
      }
    });
  }

  // ── 4. production: output lots + consumed lots (genealogy) ──
  const batches = await prisma.productionBatch.findMany({
    where: { status: "COMPLETED" },
    select: { id: true, number: true, itemId: true },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  let dn80Serial = 61;
  for (const b of batches) {
    await step(ctx, `production lots ${b.number}`, async (tx) => {
      const view = await productionLotView(b.id, admin, tx);
      if (!view) return;
      const consumed = view.materials.flatMap((m) =>
        m.candidates.filter((c) => c.pickable && c.suggested > 0).map((c) => ({
          lotId: c.lotId, qty: c.suggested, warehouseId: m.warehouseId,
          serialIds: m.serialTracked && c.serials.length ? c.serials.slice(0, Math.round(c.suggested)).map((s) => s.id) : [],
        })));
      const out = view.output && view.output.remaining > 0 ? view.output : null;
      if (!out && !consumed.length) return;
      const output = out ? {
        qty: out.remaining,
        mfgDate: view.day,
        remarks: "Batch output",
        ...(out.serialTracked ? { serialNos: serialSeries("FLG80-", dn80Serial, Math.round(out.remaining)) } : {}),
      } : null;
      await produceLotsTx(tx, { batchId: b.id, output, consumed }, admin);
      if (out?.serialTracked) dn80Serial += Math.round(out.remaining);
    });
  }

  // ── 5. allocations, oldest document first ──
  const batchLots = new Set((await prisma.inventoryLot.findMany({ where: { sourceType: "PRODUCTION" }, select: { id: true } })).map((l) => l.id));
  const trackedIds = codes.map(id);
  const docs: { refType: AllocRefType; refId: number; date: Date }[] = [];
  for (const d of await prisma.dispatchChallan.findMany({ where: { status: { in: ["DISPATCHED", "DELIVERED"] }, lines: { some: { itemId: { in: trackedIds } } } }, select: { id: true, date: true } })) {
    docs.push({ refType: "DISPATCH", refId: d.id, date: d.date });
  }
  for (const d of await prisma.deliveryChallan.findMany({
    where: { status: { in: ["ISSUED", "PARTIALLY_RETURNED", "RETURNED", "CLOSED", "INVOICED"] }, lines: { some: { itemId: { in: trackedIds } } } },
    select: { id: true, date: true },
  })) docs.push({ refType: "DLC", refId: d.id, date: d.date });
  for (const d of await prisma.issueSlip.findMany({ where: { status: { in: ["ISSUED", "CONSUMED"] }, lines: { some: { itemId: { in: trackedIds } } } }, select: { id: true, date: true } })) {
    docs.push({ refType: "ISSUE_SLIP", refId: d.id, date: d.date });
  }
  docs.sort((a, b) => a.date.getTime() - b.date.getTime() || a.refId - b.refId);
  for (const doc of docs) {
    if (!isAllocRefType(doc.refType)) continue;
    await step(ctx, `allocate ${ALLOC_META[doc.refType].label} ${doc.refId}`, async (tx) => {
      const view = await allocationView(doc.refType, doc.refId, admin, tx);
      if (!view.doc.allocatable) return;
      const lines: { itemId: number; warehouseId: number; lotId: number; qty: number; serialIds: number[] }[] = [];
      let serialLines = false;
      for (const line of view.lines) {
        if (line.remaining <= 0) continue;
        for (const p of picksFor(doc.refType, line, batchLots)) {
          const serialIds = line.serialTracked && p.serials.length ? p.serials.slice(0, Math.round(p.qty)).map((s) => s.id) : [];
          if (serialIds.length) serialLines = true;
          lines.push({ itemId: line.itemId, warehouseId: line.warehouseId, lotId: p.lotId, qty: p.qty, serialIds });
        }
      }
      if (!lines.length) return;
      const toCustomer = ALLOC_META[doc.refType].toCustomer;
      await allocateLotsTx(tx, {
        refType: doc.refType, refId: doc.refId, lines,
        warrantyMonths: toCustomer && serialLines ? 12 : null,
        remarks: doc.refType === "ISSUE_SLIP" ? "Issued FEFO" : null,
      }, admin);
    });
  }

  // ── 6. stock the core seed moved without lots: job work out takes its lots the way the app does
  //       (JOBWORK_OUT, FEFO on the challan's date); anything else left over is aligned with the ledger ──
  await step(ctx, "align lots with the stock ledger", async (tx) => {
    const { rows } = await lotReconciliation(tx);
    for (const r of rows.filter((x) => x.state === "OVER")) {
      const jobwork = await tx.stockLedger.findMany({
        where: { itemId: r.itemId, warehouseId: r.warehouseId, refType: "JOBWORK_OUT" },
        select: { refId: true, refNo: true, date: true, qtyOut: true },
        orderBy: [{ date: "asc" }, { id: "asc" }],
      });
      let left = round3(-r.untracked);
      // Serial lots move only named units, so serial items keep the adjustment below.
      for (const out of r.serialTracked ? [] : jobwork) {
        if (left <= 0 || !out.refId) break;
        const challan = await tx.jobworkChallan.findUnique({
          where: { id: out.refId },
          select: { id: true, number: true, partyId: true, vendorWorkOrder: { select: { number: true } } },
        });
        if (!challan) continue;
        const drawn = await drawJobworkLotsTx(tx, {
          itemId: r.itemId, warehouseId: r.warehouseId, date: out.date, qty: Math.min(left, round3(Number(out.qtyOut))),
          challanId: challan.id, challanNo: challan.number, partyId: challan.partyId,
          remarks: challan.vendorWorkOrder ? `Vendor work order ${challan.vendorWorkOrder.number}` : `Jobwork challan ${challan.number}`,
          lotsOnly: true,
        }, admin);
        left = round3(left - drawn.fromLots);
      }
      if (left <= 0) continue;
      const reason = jobwork.length
        ? `Sent out on job work ${jobwork.map((j) => j.refNo).filter(Boolean).join(", ")} ${r.serialTracked ? "without naming the serial numbers" : "beyond the lots released on the challan date"}`
        : "Issued without a lot allocation; aligned with the stock ledger";
      const lots = await tx.inventoryLot.findMany({
        where: { itemId: r.itemId, qtyAvailable: { gt: 0 } },
        select: { id: true },
        orderBy: { id: "asc" },
      });
      for (const lot of lots) {
        if (left <= 0) break;
        const bal = await tx.lotMovement.aggregate({ where: { lotId: lot.id, warehouseId: r.warehouseId }, _sum: { qtyIn: true, qtyOut: true } });
        const have = round3(Number(bal._sum.qtyIn ?? 0) - Number(bal._sum.qtyOut ?? 0));
        const take = Math.min(have, left);
        if (take <= 0) continue;
        const serialIds = r.serialTracked
          ? (await tx.serialNumber.findMany({ where: { lotId: lot.id, status: "IN_STOCK", warehouseId: r.warehouseId }, select: { id: true }, orderBy: { serialNo: "desc" }, take: Math.round(take) })).map((s) => s.id)
          : [];
        await lotActionTx(tx, lot.id, "adjust", { qty: -take, reason, warehouseId: r.warehouseId, serialIds }, admin);
        left = round3(left - take);
      }
    }
  });

  // ── 7. a hold: certificate mismatch on the RB-40 opening heat ──
  await step(ctx, "hold RB-40 opening lot", async (tx) => {
    const lot = await tx.inventoryLot.findFirst({
      where: { itemId: id("RB-40-SS316"), sourceType: "OPENING", status: "RELEASED", qtyAvailable: { gt: 0 } },
      select: { id: true },
    });
    if (lot) {
      await lotActionTx(tx, lot.id, "hold", {
        reason: "Heat no on the mill test certificate does not match the bar marking; supplier asked to re-issue the MTC",
      }, admin);
    }
  });

  if (!(await prisma.inventoryLot.count())) console.warn("seedLots: no lots were created");
}
