import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../../src/lib/auth";
import { todayISO } from "../../src/lib/format";
import { createChallanTx, recordReturnTx } from "../../src/server/api/deliveryChallans";
import { DEFAULT_NON_RETURNABLE_TERMS, DEFAULT_RETURNABLE_TERMS } from "../../src/components/dc/meta";
import { setSequence, type SeedCtx } from "./types";

/*
 * Delivery challan demo documents, created through the real challan logic so stock (StockLedger
 * via lib/stock postMovement), journals and statuses match what the app itself would write:
 *  DLC-1  returnable REPAIR, issued, overdue (free-text goods → no stock movement)
 *  DLC-2  returnable JOB_WORK against a jobcard, issued and partly returned (DLR-1)
 *  DLC-3  non-returnable SUPPLY, issued, ready to bill (with e-way bill)
 *  DLC-4  returnable APPROVAL, draft
 */

type Tx = Prisma.TransactionClient;

const iso = (d: Date) => todayISO(d);
const at = (day: string, hhmm = "10:30") => new Date(`${day}T${hhmm}:00+05:30`);

/**
 * Largest quantity that can leave `itemId@warehouseId` on `day` without any later running balance
 * going negative (the same rule postMovement enforces for a backdated movement).
 */
async function issuableOn(tx: Tx, itemId: number, warehouseId: number, day: string): Promise<number> {
  const rows = await tx.stockLedger.findMany({
    where: { itemId, warehouseId },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: { date: true, qtyIn: true, qtyOut: true },
  });
  const cut = new Date(`${day}T00:00:00.000Z`).getTime();
  let running = 0;
  let atDay: number | null = null;
  let minAfter = Infinity;
  for (const r of rows) {
    if (r.date.getTime() > cut && atDay === null) atDay = running;
    running += Number(r.qtyIn) - Number(r.qtyOut);
    if (r.date.getTime() > cut) minAfter = Math.min(minAfter, running);
  }
  if (atDay === null) atDay = running;
  return Math.max(0, Math.min(atDay, minAfter));
}

/** First candidate with stock: quantity is the wanted one, capped at ~60% of what can leave. */
async function pickStock(
  tx: Tx, ctx: SeedCtx, day: string, warehouseId: number, candidates: [code: string, want: number][],
): Promise<{ itemId: number; qty: number } | null> {
  for (const [code, want] of candidates) {
    const itemId = ctx.itemIds[code];
    if (!itemId) continue;
    const can = Math.floor((await issuableOn(tx, itemId, warehouseId, day)) * 0.6);
    const qty = Math.min(want, can);
    if (qty >= 2) return { itemId, qty };
  }
  return null;
}

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser> {
  const u = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null };
}

/** Audit rows and timestamps carry the document's business date rather than the moment the seed ran. */
async function backdate(tx: Tx, challanId: number, events: Partial<Record<"CREATE" | "ISSUE" | "RETURN", Date>>, issuedAt?: Date) {
  for (const [action, when] of Object.entries(events)) {
    if (when) await tx.auditLog.updateMany({ where: { entity: "DeliveryChallan", entityId: challanId, action }, data: { createdAt: when } });
  }
  if (issuedAt) await tx.deliveryChallan.update({ where: { id: challanId }, data: { issuedAt, createdAt: issuedAt } });
}

export async function seedDeliveryChallans(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  const staff = await sessionUser(ctx, "staff@shreeforge.example.com");
  const manager = await sessionUser(ctx, "manager@shreeforge.example.com");
  const whFg = ctx.whIds["WH-FG"];
  const toolRoom = ctx.partyIds["S-0008"];
  const lubricants = ctx.partyIds["S-0007"];
  const gearboxes = ctx.partyIds["C-0010"];
  const portFab = ctx.partyIds["C-0012"];
  if (!whFg || !toolRoom || !lubricants || !gearboxes || !portFab) {
    console.warn("seedDeliveryChallans: core parties/warehouses missing — skipped");
    return;
  }
  const no = (n: number) => `DLC-${YY}-${String(n).padStart(5, "0")}`;
  let dlc = 0;
  let dlr = 0;

  // ── DLC-1: hydraulic units out for repair — overdue (free-text goods, no stock movement) ──
  {
    const day = iso(ctx.daysAgo(25));
    await prisma.$transaction(async (tx) => {
      dlc += 1;
      const { id } = await createChallanTx(tx, {
        partyId: lubricants, date: day, challanType: "RETURNABLE", purpose: "REPAIR", expectedReturnDate: iso(ctx.daysAgo(5)),
        warehouseId: ctx.whIds["WH-MAIN"], transportMode: "BY_HAND", driverName: "Sunil Pawar",
        terms: `Seal kit replacement and pressure test; call before sending back. ${DEFAULT_RETURNABLE_TERMS}`,
        lines: [
          { description: "Hydraulic cylinder 63 mm bore — press HP-01", hsnCode: "8412", uom: "NOS", qty: 1, rate: 45000, gstRate: 18, remarks: "Rod scored, leaking at gland" },
          { description: "Gear pump 12 cc — power pack PP-02", hsnCode: "8413", uom: "NOS", qty: 1, rate: 18500, gstRate: 18 },
        ],
        issueNow: true,
      }, staff, no(dlc));
      await backdate(tx, id, { CREATE: at(day, "11:00"), ISSUE: at(day, "11:10") }, at(day, "11:10"));
    });
  }

  // ── DLC-2: gear blanks out for hobbing (job work, GST s.143) — issued, part back ──
  {
    const day = iso(ctx.daysAgo(18));
    const back = iso(ctx.daysAgo(6));
    const jobcard = await prisma.jobcard.findFirst({ where: { itemId: ctx.itemIds["FG-GEAR-BLANK-EN19"], status: { not: "CANCELLED" } }, orderBy: { id: "desc" }, select: { id: true } });
    await prisma.$transaction(async (tx) => {
      const pick = await pickStock(tx, ctx, day, whFg, [["FG-GEAR-BLANK-EN19", 12], ["FG-SHAFT-EN8-40", 15], ["FG-FLANGE-DN50-SS304", 20]]);
      if (!pick) return;
      dlc += 1;
      const ret = iso(ctx.daysAgo(-12));
      const { id } = await createChallanTx(tx, {
        partyId: toolRoom, date: day, challanType: "RETURNABLE", purpose: "JOB_WORK", expectedReturnDate: ret, warehouseId: whFg,
        jobcardId: jobcard?.id ?? null, referenceNo: "Hobbing job order TR-1187",
        transportMode: "ROAD", transporterName: "Own vehicle", vehicleNo: "MH12QA4521", driverName: "Dattatray Kale", driverPhone: "9822012345",
        terms: `Gear hobbing as per drawing DRG-GB-114 rev C; return with the inspection report. ${DEFAULT_RETURNABLE_TERMS}`,
        notes: "Turnaround confirmed with the vendor on phone.",
        lines: [{ itemId: pick.itemId, qty: pick.qty, remarks: "Hob module 3, 24 teeth" }],
        issueNow: true,
      }, staff, no(dlc));
      const line = await tx.deliveryChallanLine.findFirstOrThrow({ where: { challanId: id } });
      const okQty = Math.max(1, Math.floor(pick.qty * 0.5));
      dlr += 1;
      await recordReturnTx(tx, id, {
        date: back, notes: "Received against their challan TR/DC/2291", warehouseId: null,
        lines: [
          { lineId: line.id, qty: okQty, condition: "OK", remarks: "Hobbed, inspection report attached" },
        ],
      }, staff, `DLR-${YY}-${String(dlr).padStart(5, "0")}`);
      await backdate(tx, id, { CREATE: at(day, "10:05"), ISSUE: at(day, "10:20"), RETURN: at(back, "15:40") }, at(day, "10:20"));
      await tx.deliveryChallanReturn.updateMany({ where: { challanId: id }, data: { createdAt: at(back, "15:40") } });
    });
  }

  // ── DLC-3: urgent supply to a customer, invoice to follow — issued, ready to bill ──
  {
    const day = iso(ctx.daysAgo(3));
    await prisma.$transaction(async (tx) => {
      const flanges = await pickStock(tx, ctx, day, whFg, [["FG-FLANGE-DN50-SS304", 30], ["FG-FLANGE-DN80-SS316", 10]]);
      const kits = await pickStock(tx, ctx, day, whFg, [["FG-STUD-BOLT-KIT", 10], ["FG-SHAFT-EN8-40", 10]]);
      const picks = [flanges, kits].filter((x): x is { itemId: number; qty: number } => x !== null);
      const lines = picks.filter((x, i) => picks.findIndex((y) => y.itemId === x.itemId) === i);
      if (!lines.length) return;
      dlc += 1;
      const { id } = await createChallanTx(tx, {
        partyId: gearboxes, date: day, challanType: "NON_RETURNABLE", purpose: "SUPPLY", warehouseId: whFg,
        referenceNo: "Their PO SG/PUR/0912 (telephonic)",
        transportMode: "ROAD", transporterName: "Vaitarna Road Lines", vehicleNo: "MH15GV7720", lrNo: "LR-558812", ewayBillNo: "331009876543",
        driverName: "Ramesh Yadav", driverPhone: "9890011223",
        notes: "Urgent supply for line stoppage — tax invoice to follow.",
        terms: DEFAULT_NON_RETURNABLE_TERMS,
        lines,
        issueNow: true,
      }, manager, no(dlc));
      await backdate(tx, id, { CREATE: at(day, "09:40"), ISSUE: at(day, "09:55") }, at(day, "09:55"));
    });
  }

  // ── DLC-4: flanges on approval to a customer — still a draft ──
  {
    const day = iso(ctx.daysAgo(0));
    await prisma.$transaction(async (tx) => {
      dlc += 1;
      await createChallanTx(tx, {
        partyId: portFab, date: day, challanType: "RETURNABLE", purpose: "APPROVAL", expectedReturnDate: iso(ctx.daysAgo(-15)),
        warehouseId: whFg, transportMode: "COURIER", transporterName: "Pavana Express Couriers",
        notes: "Two flanges for fit-up trial at their yard; unused pieces come back.",
        terms: DEFAULT_RETURNABLE_TERMS,
        lines: [{ itemId: ctx.itemIds["FG-FLANGE-DN80-SS316"], qty: 2, remarks: "Trial fit-up" }],
      }, staff, no(dlc));
    });
  }

  await setSequence(ctx, "DLC", dlc);
  await setSequence(ctx, "DLR", dlr);
}
