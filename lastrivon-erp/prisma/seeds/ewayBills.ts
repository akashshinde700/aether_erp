import type { SessionUser } from "../../src/lib/auth";
import { EWB_NO_REGEX, istDay, normalizeEwbNo } from "../../src/lib/ewayBill";
import {
  cancelEwayBill, createEwayBill, extendEwayBill, generateEwayBill, updateEwbVehicle,
} from "../../src/server/api/ewayBills";
import { setSequence, type SeedCtx } from "./types";

/*
 * Demo e-way bills, made through the real e-way bill logic (prefill from the source document,
 * validation, numbering, Part-B history, source e-way bill numbers, audit). Nothing here moves stock
 * or posts journals. All names, numbers and vehicles are fictional.
 *
 *  1. Invoice to C-0011 (Pune): generated on the invoice day, delivered (validity over)
 *  2. Dispatch to C-0001 (the one carrying e-way bill 3810-8821-7703): generated, vehicle broke down
 *  3. Supply challan to C-0010 (Nashik): first bill cancelled (wrong vehicle), second generated,
 *     breakdown on the way and an extension → expires tonight ("expiring within 24 h")
 *  4. Invoice to C-0012 (Mumbai): draft, ready for the portal's bulk upload
 *  5. Machine sent to C-0009 (Rajkot) for repair: validity ended while on the road ("expired in transit")
 *  6. Gauges sent for calibration: generated without a vehicle ("Part-B pending")
 * The invoice to C-0010 and the repair challan sent by hand stay without e-way bills, so the
 * "documents above the limit without an e-way bill" list has entries.
 */

const ENTITY = "EwayBill";
const HOUR = 3_600_000;

/** A business time in IST, never later than a minute ago (the API refuses future times). */
function ist(day: string, hhmm: string): Date {
  const t = new Date(`${day}T${hhmm}:00+05:30`).getTime();
  return new Date(Math.min(t, Date.now() - 60_000));
}

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser | null> {
  const u = await ctx.prisma.user.findUnique({ where: { email } });
  return u ? { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null } : null;
}

/** Audit rows carry the business time of each step rather than the moment the seed ran. */
async function stamp(ctx: SeedCtx, id: number, action: string, at: Date) {
  const row = await ctx.prisma.auditLog.findFirst({ where: { entity: ENTITY, entityId: id, action }, orderBy: { id: "desc" }, select: { id: true } });
  if (row) await ctx.prisma.auditLog.update({ where: { id: row.id }, data: { createdAt: at } });
}

async function finish(ctx: SeedCtx, id: number, createdAt: Date, lastAt: Date) {
  await ctx.prisma.$transaction(async (tx) => {
    await tx.ewayBill.update({ where: { id }, data: { createdAt, updatedAt: lastAt } });
    const rows = await tx.ewayBillVehicleUpdate.findMany({ where: { ewbId: id }, select: { id: true, date: true } });
    for (const r of rows) await tx.ewayBillVehicleUpdate.update({ where: { id: r.id }, data: { createdAt: r.date } });
  });
}

function twelveDigits(raw: string | null | undefined, fallback: string): string {
  const n = normalizeEwbNo(raw);
  return EWB_NO_REGEX.test(n) ? n : fallback;
}

export async function seedEwayBills(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  const staff = await sessionUser(ctx, "staff@shreeforge.example.com");
  const manager = await sessionUser(ctx, "manager@shreeforge.example.com");
  if (!staff || !manager || !(await prisma.company.findFirst())) {
    console.warn("seedEwayBills: users or company profile missing — skipped");
    return;
  }

  const create = async (body: Record<string, unknown>, user: SessionUser, at: Date) => {
    const res = await createEwayBill(body, user);
    const row = (await res.json()) as { id: number; number: string };
    await stamp(ctx, row.id, "CREATE", at);
    return row;
  };
  const generate = async (id: number, ewbNo: string, at: Date, user: SessionUser) => {
    await generateEwayBill(id, { ewbNo, ewbDate: at.toISOString() }, user);
    await stamp(ctx, id, "GENERATE", at);
  };
  const scenario = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      console.warn(`seedEwayBills: ${name} skipped — ${(error as Error).message}`);
    }
  };
  const lastIssued = async (partyCode: string) => {
    const partyId = ctx.partyIds[partyCode];
    if (!partyId) return null;
    return prisma.salesInvoice.findFirst({
      where: { partyId, status: { notIn: ["DRAFT", "CANCELLED"] } }, orderBy: [{ date: "desc" }, { id: "desc" }],
      select: { id: true, number: true, date: true },
    });
  };

  // 1 ── invoice to a Pune customer, delivered the same day
  await scenario("invoice to C-0011", async () => {
    const inv = await lastIssued("C-0011");
    if (!inv) throw new Error("no issued invoice for C-0011");
    const day = istDay(inv.date);
    const made = ist(day, "10:30");
    const gen = ist(day, "10:45");
    const { id } = await create({
      refType: "INVOICE", refId: inv.id, distanceKm: 12, transMode: "ROAD", vehicleNo: "MH12 TR 4408", transporterName: "Own vehicle",
      notes: "Unload at their stores, gate 2.",
    }, staff, made);
    await generate(id, "391002345611", gen, staff);
    await finish(ctx, id, made, gen);
  });

  // 2 ── dispatch to C-0001 that already carries its e-way bill number; the truck broke down
  await scenario("dispatch to C-0001", async () => {
    const partyId = ctx.partyIds["C-0001"];
    const d = partyId
      ? await prisma.dispatchChallan.findFirst({
        where: { partyId, ewayBillNo: { not: null }, status: { not: "CANCELLED" } }, orderBy: { id: "desc" },
        select: { id: true, date: true, ewayBillNo: true },
      })
      : null;
    if (!d) throw new Error("no dispatch with an e-way bill number for C-0001");
    const day = istDay(d.date);
    const made = ist(day, "09:15");
    const gen = ist(day, "09:30");
    const swap = ist(day, "11:20");
    const { id } = await create({
      refType: "DISPATCH", refId: d.id, distanceKm: 18, transporterName: "Own vehicle",
      notes: "Values estimated from item rates; the tax invoice follows.",
    }, staff, made);
    await generate(id, twelveDigits(d.ewayBillNo, "381088217703"), gen, staff);
    await updateEwbVehicle(id, {
      vehicleNo: "MH14 KL 2290", reason: "BREAKDOWN", remarks: "Tyre burst at Nashik Phata; goods moved to a standby truck",
      fromPlace: "Kasarwadi", fromStateCode: 27, date: swap.toISOString(),
    }, staff);
    await stamp(ctx, id, "UPDATE_VEHICLE", swap);
    await finish(ctx, id, made, swap);
  });

  // 3 ── supply challan to Nashik: cancelled first attempt, breakdown, extension
  await scenario("delivery challan to C-0010", async () => {
    const partyId = ctx.partyIds["C-0010"];
    const c = partyId
      ? await prisma.deliveryChallan.findFirst({
        where: { partyId, purpose: "SUPPLY", status: { notIn: ["DRAFT", "CANCELLED"] } }, orderBy: { id: "desc" },
        select: { id: true, date: true, ewayBillNo: true },
      })
      : null;
    if (!c) throw new Error("no issued supply challan for C-0010");
    const day = istDay(c.date);
    const to = { toAddress1: "Plot D-21, MIDC Satpur", toPlace: "Nashik", toPincode: "422007", distanceKm: 212 };

    const wrong = await create({ refType: "DLC", refId: c.id, ...to, vehicleNo: "MH15GV7270" }, manager, ist(day, "10:05"));
    await generate(wrong.id, "331009876521", ist(day, "10:15"), manager);
    const cancelAt = ist(day, "10:32");
    await cancelEwayBill(wrong.id, {
      reason: "DATA_ENTRY_MISTAKE", remarks: "Vehicle keyed as MH15GV7270 instead of MH15GV7720", cancelledAt: cancelAt.toISOString(),
    }, manager);
    await stamp(ctx, wrong.id, "CANCEL", cancelAt);
    await finish(ctx, wrong.id, ist(day, "10:05"), cancelAt);

    const made = ist(day, "10:40");
    const { id } = await create({ refType: "DLC", refId: c.id, ...to, notes: "Urgent supply for a line stoppage." }, manager, made);
    await generate(id, twelveDigits(c.ewayBillNo, "331009876543"), ist(day, "10:50"), manager);
    let last = ist(day, "18:40");
    await updateEwbVehicle(id, {
      vehicleNo: "MH17 BY 6634", reason: "BREAKDOWN", remarks: "Clutch failure at Sangamner; load moved to a hired truck",
      fromPlace: "Sangamner", fromStateCode: 27, date: last.toISOString(),
    }, manager);
    await stamp(ctx, id, "UPDATE_VEHICLE", last);
    // 212 km = 2 days, ending at midnight; the extension window opens 8 hours before that
    const row = await prisma.ewayBill.findUniqueOrThrow({ where: { id }, select: { validUntil: true } });
    const extAt = row.validUntil ? new Date(Math.ceil((row.validUntil.getTime() - 6 * HOUR) / 60_000) * 60_000) : null;
    if (extAt && extAt.getTime() < Date.now() - 60_000) {
      await extendEwayBill(id, {
        remainingKm: 64, reason: "LAW_AND_ORDER", remarks: "Highway closed near Sinnar; truck held at the toll plaza",
        consignmentStatus: "IN_MOVEMENT", fromPlace: "Sinnar", fromPincode: "422103", fromStateCode: 27, extendedAt: extAt.toISOString(),
      }, manager);
      await stamp(ctx, id, "EXTEND", extAt);
      last = extAt;
    }
    await finish(ctx, id, made, last);
  });

  // 4 ── invoice to Mumbai: draft with Part-B, ready for the bulk-generation file
  await scenario("invoice to C-0012", async () => {
    const inv = await lastIssued("C-0012");
    if (!inv) throw new Error("no issued invoice for C-0012");
    const made = new Date(Date.now() - 2 * HOUR);
    const { id } = await create({
      refType: "INVOICE", refId: inv.id, distanceKm: 162, transMode: "ROAD", vehicleNo: "MH04 HY 8812", transporterName: "Konkan Cargo Movers",
      toAddress1: "Plot 7, MIDC Marol, Andheri East", toPlace: "Mumbai", toPincode: "400093",
      notes: "Upload with the next bulk file.",
    }, staff, made);
    await finish(ctx, id, made, made);
  });

  // 5 ── machine sent to Rajkot for repair; validity ended while the truck is still on the road
  await scenario("repair movement to C-0009", async () => {
    const partyId = ctx.partyIds["C-0009"];
    if (!partyId) throw new Error("party C-0009 missing");
    const sent = istDay(ctx.daysAgo(6));
    const made = ist(sent, "15:50");
    const gen = ist(sent, "16:30");
    const { id } = await create({
      refType: "OTHER", partyId, docType: "CHL", docNo: `RGP-${YY}-0041`, docDate: sent,
      supplyType: "OUTWARD", subSupplyType: "OTHERS", subSupplyDesc: "Repair",
      toAddress1: "Plot 214, Aji GIDC", toPlace: "Rajkot", toPincode: "360003",
      distanceKm: 812, transMode: "ROAD", vehicleNo: "GJ03 BW 7781", transporterName: "Saurashtra Roadlines",
      items: [{ productName: "Hydraulic indexing table HIT-250", description: "Own machine, returnable after repair", hsnCode: "8466", qty: 1, uom: "NOS", taxableValue: 185000 }],
      notes: "Returnable gate pass: spindle bearing and seal replacement.",
    }, staff, made);
    await generate(id, "391002345633", gen, staff);
    await finish(ctx, id, made, gen);
  });

  // 6 ── gauges sent for calibration: the transporter adds the vehicle (Part-B) at pickup
  await scenario("calibration movement", async () => {
    const day = istDay(new Date(Date.now() - 2 * HOUR));
    const made = new Date(Date.now() - 90 * 60_000);
    const gen = new Date(Date.now() - 60 * 60_000);
    const { id } = await create({
      refType: "OTHER", docType: "CHL", docNo: `RGP-${YY}-0044`, docDate: day,
      supplyType: "OUTWARD", subSupplyType: "OTHERS", subSupplyDesc: "Calibration",
      toGstin: "URP", toName: "Western Metrology Labs", toAddress1: "Unit 12, Wagle Industrial Estate", toPlace: "Thane", toPincode: "400604", toStateCode: 27,
      distanceKm: 152, transMode: "", transporterId: "27AAHCW3344K1ZZ", transporterName: "Swift Parcel Carriers",
      items: [{ productName: "Bore gauge set 50-160 mm", description: "Annual calibration", hsnCode: "9031", qty: 2, uom: "SET", taxableValue: 62000 }],
      notes: "Transporter enters the vehicle at pickup.",
    }, staff, made);
    await generate(id, "391002345655", gen, staff);
    await finish(ctx, id, made, gen);
  });

  const last = await prisma.ewayBill.findFirst({ where: { number: { startsWith: `EWB-${YY}-` } }, orderBy: { number: "desc" }, select: { number: true } });
  const seq = last ? Number(last.number.slice(-5)) : 0;
  if (seq) await setSequence(ctx, "EWB", seq);
}
