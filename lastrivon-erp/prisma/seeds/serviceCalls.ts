import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../../src/lib/auth";
import { todayISO } from "../../src/lib/format";
import {
  addSpareTx, addVisitTx, billServiceCall, callTransitionTx, createContractTx, createServiceCallTx, issueSparesTx,
} from "../../src/server/api/serviceCalls";
import { setSequence, type SeedCtx } from "./types";

/*
 * Service desk demo data, written through the real service-call logic (src/server/api/serviceCalls.ts)
 * so coverage, SLA clocks, statuses, stock (StockLedger "SVC" via lib/stock postMovement), the cost
 * journals (Dr 5050 / Cr 1300) and the audit trail match what the app itself records.
 *
 * Contracts
 *  AMC-1  Vikrant Pumps & Valves (C-0005) — AMC on all equipment (labour free, spares billed)
 *  AMC-2  Deccan Thermal Systems (C-0011) — comprehensive AMC on the pipe spools, ends in 20 days
 *  AMC-3  Shakti Gearboxes (C-0010) — extended warranty on the gear blanks
 *  AMC-4  Koyna Hydraulics (C-0002) — AMC that lapsed 15 days ago and is not renewed yet
 *
 * Calls (numbered in the order they were logged)
 *  SC-1  Vikrant flange joint leak — closed: visit, bolts and nuts issued and billed (draft invoice), rated 5
 *  SC-2  Vikrant actuator noise — cancelled (customer fixed it)
 *  SC-3  Deccan CAMC inspection — resolved, waiting for the customer's sign-off (free spares issued)
 *  SC-4  Koyna seized shaft — on hold for the plant shutdown, chargeable, SLA overdue, spares waiting
 *  SC-5  Gujarat Forge DN80 flange pitting — warranty on the dispatched serial, closed, rated 4
 *        (only when the lots seed stamped serials on a dispatch)
 *  SC-6  Precision Auto run-out complaint — assigned, chargeable
 *  SC-7  Shakti cracked gear blank — urgent warranty call in progress, SLA breached
 *  SC-8  Mumbai Port flange fit-up supervision — open, not assigned yet
 */

type Tx = Prisma.TransactionClient;
const TX = { timeout: 60_000, maxWait: 20_000 };
const HOUR = 3_600_000;

/** An IST wall-clock time on a calendar day. */
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser | null> {
  const u = await ctx.prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, role: true, departmentId: true, isActive: true },
  });
  return u && u.isActive ? { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null } : null;
}

/**
 * Largest quantity that can leave `itemId@warehouseId` on `day` without any later running balance going
 * negative (the rule postMovement enforces for a backdated movement).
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

/** The first store that can spare `qty` on `day` (keeping a comfortable margin), else null. */
async function storeWith(tx: Tx, ctx: SeedCtx, itemId: number, qty: number, day: string, codes: string[]): Promise<number | null> {
  for (const code of codes) {
    const wh = ctx.whIds[code];
    if (wh && (await issuableOn(tx, itemId, wh, day)) >= qty * 2) return wh;
  }
  return null;
}

export async function seedServiceCalls(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  if (await prisma.serviceCall.count()) {
    console.warn("seedServiceCalls: service calls already exist — skipped");
    return;
  }
  const manager = await sessionUser(ctx, "manager@shreeforge.example.com");
  const staff = await sessionUser(ctx, "staff@shreeforge.example.com");
  const rahul = await sessionUser(ctx, "pe.rahul@shreeforge.example.com");
  const suresh = await sessionUser(ctx, "dh.suresh@shreeforge.example.com");
  const prakash = await sessionUser(ctx, "dh.prakash@shreeforge.example.com");
  const party = (code: string) => ctx.partyIds[code];
  const item = (code: string) => ctx.itemIds[code];
  const needed = [party("C-0001"), party("C-0002"), party("C-0005"), party("C-0010"), party("C-0011"), party("C-0012"),
    item("HW-BOLT-M16"), item("HW-NUT-M16"), item("FG-FLANGE-DN50-SS304"), item("FG-PIPE-SPOOL-SS304"), item("FG-SHAFT-EN8-40"),
    item("FG-GEAR-BLANK-EN19"), item("FG-FLANGE-DN80-SS316")];
  if (!manager || !staff || !rahul || !suresh || !prakash || needed.some((v) => !v)) {
    console.warn("seedServiceCalls: core users, parties or items are missing — skipped");
    return;
  }
  const seedStart = new Date(Date.now() - 1000);
  const day = (n: number) => todayISO(ctx.daysAgo(n));

  // ── service items (SAC 9987: maintenance and repair of industrial machinery), used on the bills ──
  const category = await prisma.itemCategory.findFirst({ where: { name: "Services" }, select: { id: true } });
  const pcs = await prisma.uom.findFirst({ where: { code: "PCS" }, select: { id: true } });
  for (const [code, name, rate, description] of [
    ["SRV-FIELD-SERVICE", "Field service & repair charges", 1200, "On-site attendance, inspection and repair by our service engineer (per visit / as quoted)"],
    ["SRV-AMC", "Annual maintenance contract", 0, "AMC / CAMC contract value — preventive visits and breakdown attendance"],
  ] as const) {
    const row = await prisma.item.upsert({
      where: { code },
      update: {},
      create: {
        code, name, description, type: "SERVICE", hsnCode: "998717", gstRate: 18, saleRate: rate || null, purchaseRate: 0,
        categoryId: category?.id ?? null, uomId: pcs?.id ?? null,
      },
      select: { id: true },
    });
    ctx.itemIds[code] = row.id;
  }

  /**
   * Audit rows and notifications written by the last step carry its business time, not the seed run
   * (a visit is stamped when it started: it is what moves the call to in progress).
   */
  const stamp = async (tx: Tx, entity: string, id: number, when: Date) => {
    await tx.auditLog.updateMany({ where: { entity, entityId: id, createdAt: { gte: seedStart } }, data: { createdAt: when } });
    if (entity === "ServiceCall") {
      await tx.notification.updateMany({
        where: { link: `/service-calls/${id}`, createdAt: { gte: seedStart } },
        data: { createdAt: when, ...(when.getTime() < Date.now() - 2 * 24 * HOUR ? { isRead: true } : {}) },
      });
    }
  };
  const finish = async (tx: Tx, id: number, openedAt: Date, lastAt: Date) => {
    await tx.serviceCall.update({ where: { id }, data: { createdAt: openedAt, updatedAt: lastAt } });
    const visits = await tx.serviceVisit.findMany({ where: { callId: id }, select: { id: true, visitDate: true, endTime: true } });
    for (const v of visits) {
      await tx.serviceVisit.update({ where: { id: v.id }, data: { createdAt: v.endTime ?? at(todayISO(v.visitDate), "18:00") } });
    }
  };

  // ── contracts ──
  let amc = 0;
  const contractIds: Record<string, number> = {};
  const contracts: { key: string; signed: Date; body: Record<string, unknown> }[] = [
    {
      key: "vikrant", signed: at(day(82), "12:00"),
      body: {
        partyId: party("C-0005"), contractType: "AMC", startDate: day(80), visitsIncluded: 4, value: 36000,
        notes: "Quarterly preventive visit and breakdown attendance for all pumps and valve test benches we supplied; spares billed at actuals.",
      },
    },
    {
      key: "deccan", signed: at(day(347), "15:30"),
      body: {
        partyId: party("C-0011"), contractType: "CAMC", itemId: item("FG-PIPE-SPOOL-SS304"), startDate: day(345), endDate: day(-20),
        visitsIncluded: 6, value: 54000,
        notes: "Comprehensive AMC on the SS304 pipe spools of the thermal-oil skid — visits, labour and spares included.",
      },
    },
    {
      key: "shakti", signed: at(day(18), "11:00"),
      body: {
        partyId: party("C-0010"), contractType: "WARRANTY", itemId: item("FG-GEAR-BLANK-EN19"), startDate: day(18),
        notes: "Extended warranty on the EN19 gear blanks of the December lot — rework or replacement free of charge.",
      },
    },
    {
      key: "koyna", signed: at(day(382), "16:00"),
      body: {
        partyId: party("C-0002"), contractType: "AMC", startDate: day(380), endDate: day(15), visitsIncluded: 4, value: 28000,
        notes: "Customer is reviewing the renewal quote.",
      },
    },
  ];
  for (const c of contracts) {
    try {
      await prisma.$transaction(async (tx) => {
        const number = `AMC-${YY}-${String(amc + 1).padStart(5, "0")}`;
        const created = await createContractTx(tx, c.body, manager, { number });
        await tx.serviceContract.update({ where: { id: created.id }, data: { createdAt: c.signed, updatedAt: c.signed } });
        await stamp(tx, "ServiceContract", created.id, c.signed);
        contractIds[c.key] = created.id;
      }, TX);
      amc += 1;
    } catch (e) {
      console.warn(`seedServiceCalls: contract ${c.key} skipped — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (amc) await setSequence(ctx, "AMC", amc);

  // ── calls ──
  let sc = 0;
  const callNo = () => `SC-${YY}-${String(sc + 1).padStart(5, "0")}`;
  /** One call in its own transaction; a failure is logged and the rest of the seed carries on. */
  const scenario = async (name: string, fn: (tx: Tx, number: string) => Promise<number>): Promise<number | null> => {
    try {
      const id = await prisma.$transaction((tx) => fn(tx, callNo()), TX);
      sc += 1;
      return id;
    } catch (e) {
      console.warn(`seedServiceCalls: ${name} skipped — ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  };
  const bolt = item("HW-BOLT-M16");
  const nut = item("HW-NUT-M16");

  // SC-1 · Vikrant flange joint leak — covered by the AMC (labour free), spares billed; closed and rated.
  const vikrantOpened = at(day(20), "08:15");
  const sc1 = await scenario("Vikrant flange leak", async (tx, number) => {
    const c = await createServiceCallTx(tx, {
      partyId: party("C-0005"), itemId: item("FG-FLANGE-DN50-SS304"), callType: "BREAKDOWN", priority: "HIGH", source: "PHONE",
      contactName: "M. Deshpande (Maintenance)",
      issue: "Flange joint on the pump test-bench discharge line leaking after re-assembly; gasket face looks scored and two bolts appear stretched.",
      openedAt: vikrantOpened.toISOString(), assignedToId: rahul.id,
    }, staff, { number, now: vikrantOpened });
    await stamp(tx, "ServiceCall", c.id, vikrantOpened);
    await addVisitTx(tx, c.id, {
      visitDate: day(20), startTime: "10:00", endTime: "13:30",
      workDone: "Opened the joint, cleaned and checked the flange faces (scoring within limits), replaced the stretched bolts and nuts, fitted a new spiral-wound gasket and re-torqued in star pattern to 210 Nm. Hydro-tested at 16 bar — no leak.",
      nextAction: "Customer to re-check the torque after 48 hours of running",
    }, rahul);
    await stamp(tx, "ServiceCall", c.id, at(day(20), "10:00"));
    const boltStore = await storeWith(tx, ctx, bolt, 8, day(20), ["WH-MAIN", "WH-RM"]);
    const nutStore = await storeWith(tx, ctx, nut, 8, day(20), ["WH-MAIN", "WH-RM"]);
    if (boltStore && nutStore) {
      await addSpareTx(tx, c.id, { itemId: bolt, qty: 8, rate: 32, warehouseId: boltStore, remarks: "Stretched bolts replaced" }, staff);
      await addSpareTx(tx, c.id, { itemId: nut, qty: 8, rate: 12, warehouseId: nutStore }, staff);
      await issueSparesTx(tx, c.id, { date: day(20) }, staff, { now: at(day(20), "13:45") });
      await stamp(tx, "ServiceCall", c.id, at(day(20), "13:45"));
    }
    await callTransitionTx(tx, c.id, "resolve", {
      resolution: "Joint re-made with new fasteners and gasket; hydro-test passed at 16 bar.",
      rootCause: "Bolts over-torqued during the customer's previous maintenance — stretched beyond yield.",
    }, rahul, { now: at(day(20), "14:10") });
    await stamp(tx, "ServiceCall", c.id, at(day(20), "14:10"));
    await finish(tx, c.id, vikrantOpened, at(day(20), "14:10"));
    return c.id;
  });
  if (sc1) {
    // Billing raises the DRAFT invoice through documents.ts createDoc (its own transaction), then the call is closed.
    const res = await billServiceCall(sc1, { date: day(19) }, staff);
    const billed = (await res.json().catch(() => ({}))) as { invoiceId?: number; error?: string };
    if (res.ok && billed.invoiceId) {
      const billedAt = at(day(19), "10:15");
      await prisma.$transaction(async (tx) => {
        await stamp(tx, "ServiceCall", sc1, billedAt);
        await stamp(tx, "SalesInvoice", billed.invoiceId as number, billedAt);
        await callTransitionTx(tx, sc1, "close", {
          customerSignOffName: "M. Deshpande", rating: 5,
          feedback: "Engineer reached within two hours and explained the torque sequence to our fitter.",
        }, rahul, { now: at(day(19), "11:30") });
        await stamp(tx, "ServiceCall", sc1, at(day(19), "11:30"));
        await tx.serviceCall.update({ where: { id: sc1 }, data: { updatedAt: at(day(19), "11:30") } });
      }, TX).catch((e) => console.warn(`seedServiceCalls: closing SC-1 skipped — ${e instanceof Error ? e.message : String(e)}`));
    } else {
      console.warn(`seedServiceCalls: billing SC-1 skipped — ${billed.error ?? res.status}`);
    }
  }

  // SC-2 · Vikrant actuator noise — cancelled before anyone went.
  const sc2Opened = at(day(11), "16:20");
  await scenario("Vikrant actuator", async (tx, number) => {
    const c = await createServiceCallTx(tx, {
      partyId: party("C-0005"), callType: "COMPLAINT", priority: "LOW", source: "EMAIL",
      issue: "Valve actuator on test bench 2 makes a grinding noise while closing.",
      openedAt: sc2Opened.toISOString(),
    }, staff, { number, now: sc2Opened });
    await stamp(tx, "ServiceCall", c.id, sc2Opened);
    const cancelledAt = at(day(10), "10:05");
    await callTransitionTx(tx, c.id, "cancel", {
      reason: "Customer's maintenance team found a loose coupling and fixed it themselves — visit not needed.",
    }, staff, { now: cancelledAt });
    await stamp(tx, "ServiceCall", c.id, cancelledAt);
    await finish(tx, c.id, sc2Opened, cancelledAt);
    return c.id;
  });

  // SC-3 · Deccan CAMC inspection — resolved, free spares issued, waiting for the customer's sign-off.
  const sc3Opened = at(day(9), "10:00");
  await scenario("Deccan CAMC visit", async (tx, number) => {
    const c = await createServiceCallTx(tx, {
      partyId: party("C-0011"), itemId: item("FG-PIPE-SPOOL-SS304"), callType: "AMC_VISIT", priority: "MEDIUM", source: "EMAIL",
      issue: "Quarterly CAMC inspection of the SS304 pipe spools on the thermal-oil skid.",
      openedAt: sc3Opened.toISOString(), assignedToId: prakash.id,
    }, staff, { number, now: sc3Opened });
    await stamp(tx, "ServiceCall", c.id, sc3Opened);
    await addVisitTx(tx, c.id, {
      visitDate: day(8), startTime: "09:30", endTime: "12:00",
      workDone: "DP test on the spool welds — no indications. Checked flange faces and support clamps; re-tightened two clamps and replaced their bolts.",
      nextAction: "Last CAMC visit falls due before the contract renewal",
    }, prakash);
    await stamp(tx, "ServiceCall", c.id, at(day(8), "09:30"));
    const store = await storeWith(tx, ctx, bolt, 4, day(8), ["WH-MAIN", "WH-RM"]);
    if (store) {
      await addSpareTx(tx, c.id, { itemId: bolt, qty: 4, warehouseId: store, remarks: "Clamp bolts (covered by the CAMC)" }, staff);
      await issueSparesTx(tx, c.id, { date: day(8) }, staff, { now: at(day(8), "12:10") });
      await stamp(tx, "ServiceCall", c.id, at(day(8), "12:10"));
    }
    await callTransitionTx(tx, c.id, "resolve", {
      resolution: "Inspection complete — clamps re-tightened, no weld defects found.",
    }, prakash, { now: at(day(8), "12:30") });
    await stamp(tx, "ServiceCall", c.id, at(day(8), "12:30"));
    await finish(tx, c.id, sc3Opened, at(day(8), "12:30"));
    return c.id;
  });

  // SC-4 · Koyna seized shaft — the AMC lapsed, so it is chargeable; on hold until the plant shutdown.
  const sc4Opened = at(day(6), "11:15");
  await scenario("Koyna seized shaft", async (tx, number) => {
    const c = await createServiceCallTx(tx, {
      partyId: party("C-0002"), itemId: item("FG-SHAFT-EN8-40"), callType: "BREAKDOWN", priority: "HIGH", source: "PHONE",
      issue: "Pump shaft (EN8, 40 mm) supplied by us seized in the bearing housing; the line is running on the standby pump.",
      openedAt: sc4Opened.toISOString(), assignedToId: rahul.id, serviceCharge: 3500,
    }, staff, { number, now: sc4Opened });
    await stamp(tx, "ServiceCall", c.id, sc4Opened);
    await addVisitTx(tx, c.id, {
      visitDate: day(5), startTime: "10:30", endTime: "13:00",
      workDone: "Removed the shaft; the bush in the bearing housing is worn oval, the shaft journal is fine after polishing.",
      nextAction: "Fit the new bush and re-align during Saturday's shutdown",
    }, rahul);
    await stamp(tx, "ServiceCall", c.id, at(day(5), "10:30"));
    await addSpareTx(tx, c.id, { itemId: bolt, qty: 6, rate: 32, remarks: "Housing cover bolts — to be issued for the shutdown" }, staff);
    await stamp(tx, "ServiceCall", c.id, at(day(5), "13:10"));
    await callTransitionTx(tx, c.id, "hold", {
      reason: "Waiting for the customer's plant shutdown on Saturday to fit the new bush.",
    }, rahul, { now: at(day(5), "13:20") });
    await stamp(tx, "ServiceCall", c.id, at(day(5), "13:20"));
    await finish(tx, c.id, sc4Opened, at(day(5), "13:20"));
    return c.id;
  });

  // SC-5 · Gujarat Forge DN80 flange pitting — the dispatched serial is under warranty (lots seed).
  const serial = await prisma.serialNumber.findFirst({
    where: { itemId: item("FG-FLANGE-DN80-SS316"), partyId: { not: null }, status: "DISPATCHED", warrantyUntil: { gte: new Date() } },
    orderBy: [{ dispatchedAt: "asc" }, { serialNo: "asc" }],
    select: { id: true, serialNo: true, partyId: true, dispatchedAt: true },
  });
  if (serial?.partyId && (!serial.dispatchedAt || todayISO(serial.dispatchedAt) <= day(4))) {
    const sc5Opened = at(day(4), "15:00");
    await scenario("DN80 warranty claim", async (tx, number) => {
      const c = await createServiceCallTx(tx, {
        partyId: serial.partyId, serialId: serial.id, callType: "WARRANTY", priority: "MEDIUM", source: "WHATSAPP",
        issue: "Pitting on the raised face of a DN80 SS316 flange noticed during the customer's shutdown inspection.",
        openedAt: sc5Opened.toISOString(), assignedToId: suresh.id,
      }, staff, { number, now: sc5Opened });
      await stamp(tx, "ServiceCall", c.id, sc5Opened);
      await addVisitTx(tx, c.id, {
        visitDate: day(3), startTime: "11:00", endTime: "12:15",
        workDone: "Inspected the flange face: light pitting from chloride in the line water, inside the gasket seating area. Skimmed the face on site and passivated it.",
      }, suresh);
      await stamp(tx, "ServiceCall", c.id, at(day(3), "11:00"));
      await callTransitionTx(tx, c.id, "resolve", {
        resolution: "Face skimmed and passivated on site; flange fit for service.",
        rootCause: "Chloride pitting from untreated line water — not a material defect.",
      }, suresh, { now: at(day(3), "12:40") });
      await stamp(tx, "ServiceCall", c.id, at(day(3), "12:40"));
      await callTransitionTx(tx, c.id, "close", {
        customerSignOffName: "H. Patel", rating: 4,
        feedback: "Quick turnaround; please send the water-treatment recommendation in writing.",
      }, suresh, { now: at(day(2), "10:00") });
      await stamp(tx, "ServiceCall", c.id, at(day(2), "10:00"));
      await finish(tx, c.id, sc5Opened, at(day(2), "10:00"));
      return c.id;
    });
  }

  // SC-6 · Precision Auto run-out complaint — assigned, chargeable visit.
  const sc6Opened = at(day(1), "15:30");
  await scenario("Precision Auto complaint", async (tx, number) => {
    const c = await createServiceCallTx(tx, {
      partyId: party("C-0001"), itemId: item("FG-SHAFT-EN8-40"), callType: "COMPLAINT", priority: "MEDIUM", source: "EMAIL",
      issue: "Run-out above 0.05 mm on 6 of 40 shafts in the last lot; the customer wants a joint inspection on site before accepting the lot.",
      openedAt: sc6Opened.toISOString(), assignedToId: suresh.id, serviceCharge: 2500,
    }, staff, { number, now: sc6Opened });
    await stamp(tx, "ServiceCall", c.id, sc6Opened);
    await finish(tx, c.id, sc6Opened, sc6Opened);
    return c.id;
  });

  // SC-7 · Shakti cracked gear blank — urgent warranty call (extended warranty contract), SLA breached.
  const sc7Opened = new Date(Math.floor((Date.now() - 7 * HOUR) / 60_000) * 60_000);
  if (contractIds.shakti) {
    await scenario("Shakti urgent warranty", async (tx, number) => {
      const c = await createServiceCallTx(tx, {
        partyId: party("C-0010"), itemId: item("FG-GEAR-BLANK-EN19"), callType: "WARRANTY", priority: "URGENT", source: "PHONE",
        contactName: "V. Kale (Production)",
        issue: "Gear blank cracked at the keyway during hobbing at the customer's end — production line stopped.",
        openedAt: sc7Opened.toISOString(), assignedToId: rahul.id,
      }, manager, { number, now: sc7Opened });
      await stamp(tx, "ServiceCall", c.id, sc7Opened);
      const started = new Date(sc7Opened.getTime() + 50 * 60_000);
      await callTransitionTx(tx, c.id, "start", {}, rahul, { now: started });
      await stamp(tx, "ServiceCall", c.id, started);
      await finish(tx, c.id, sc7Opened, started);
      return c.id;
    });
  }

  // SC-8 · Mumbai Port flange fit-up supervision — just logged, not assigned yet.
  const sc8Opened = new Date(Math.floor((Date.now() - 2 * HOUR) / 60_000) * 60_000);
  await scenario("Mumbai Port installation", async (tx, number) => {
    const c = await createServiceCallTx(tx, {
      partyId: party("C-0012"), itemId: item("FG-FLANGE-DN80-SS316"), callType: "INSTALLATION", priority: "LOW", source: "PHONE",
      issue: "Customer wants our engineer present at the jetty pipeline fit-up of the DN80 flanges and during the hydro-test.",
      openedAt: sc8Opened.toISOString(), serviceCharge: 4500,
    }, staff, { number, now: sc8Opened });
    await stamp(tx, "ServiceCall", c.id, sc8Opened);
    await finish(tx, c.id, sc8Opened, sc8Opened);
    return c.id;
  });

  if (sc) await setSequence(ctx, "SC", sc);
  if (!sc) console.warn("seedServiceCalls: no service calls were created");
}
