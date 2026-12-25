import type { SessionUser } from "../../../src/lib/auth";
import { todayISO } from "../../../src/lib/format";
import { creditExposureBreakdown } from "../../../src/lib/creditExposure";
import {
  confirmSalesOrder, createQuotation, createSalesOrder, quotationAction,
} from "../../../src/server/api/salesFlow";
import type { SeedCtx } from "../types";

/*
 * Round 3 · B5 salesGates demo rows, created through the real sales logic (src/server/api/salesFlow.ts)
 * so numbers, GST, statuses, credit checks and audit rows match what the app writes. Every gate flag
 * is still off here (seedR3FlowControls runs last), so quotations start SENT as before.
 *  1. Nagpur Foundry Cluster (C-0014)   revision chain: QTN-…  and -R1 SUPERSEDED, -R2 APPROVED (customer LOI)
 *  2. Aurangabad Auto Ancillaries (C-0016)  CONFIRMED order with the customer's PO no. / date and a delivery promise
 *  3. Mumbai Port Fabricators (C-0012)  CONFIRMED order whose promised delivery date has passed (shows overdue)
 *  4. Rajkot Engineering Works (C-0009) order over the credit limit: refused, then confirmed by the manager
 *     with a recorded credit override (reason, who, when; audited and notified)
 *  5. Bavdhan Forge Equipment (C-0003)  SENT quotation past its validity (shows EXPIRED, can't convert)
 * Business dates are passed in; audit rows and timestamps are moved back to them afterwards.
 * Fictional data only.
 */

type Doc = { id: number; number: string };

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser> {
  const u = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null };
}

async function bodyOf(res: Response | null, what: string, expectStatus?: number): Promise<Record<string, unknown>> {
  if (!res) throw new Error(`${what}: no response`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (expectStatus !== undefined ? res.status !== expectStatus : !res.ok) {
    throw new Error(`${what}: ${res.status} ${String(body.error ?? "")}`);
  }
  return body;
}

const at = (day: string, hhmm = "11:00") => new Date(`${day}T${hhmm}:00+05:30`);

export async function seedR3Sales(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  const staff = await sessionUser(ctx, "staff@shreeforge.example.com");
  const manager = await sessionUser(ctx, "manager@shreeforge.example.com");
  /** IST calendar day `n` days ago (negative = ahead). */
  const day = (n: number) => todayISO(ctx.daysAgo(n));
  const item = (code: string) => {
    const id = ctx.itemIds[code];
    if (!id) throw new Error(`item ${code} is not seeded`);
    return id;
  };
  const party = (code: string) => {
    const id = ctx.partyIds[code];
    if (!id) throw new Error(`party ${code} is not seeded`);
    return id;
  };
  const scenario = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      console.warn(`  sales seed: skipped "${label}" — ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const backdateAudit = async (entity: string, id: number, events: Record<string, Date>) => {
    for (const [action, when] of Object.entries(events)) {
      await prisma.auditLog.updateMany({ where: { entity, entityId: id, action }, data: { createdAt: when } });
    }
  };
  const newQuote = async (body: Record<string, unknown>, user: SessionUser, what: string): Promise<Doc> => {
    const res = await bodyOf(await createQuotation(body, user), what);
    return { id: Number(res.id), number: String(res.number) };
  };
  const revise = async (q: Doc, body: Record<string, unknown>, user: SessionUser): Promise<Doc> => {
    const res = await bodyOf(await quotationAction(q.id, "revise", body, user), `revise ${q.number}`);
    return { id: Number(res.id), number: String(res.number) };
  };
  const newOrder = async (body: Record<string, unknown>, user: SessionUser, what: string): Promise<Doc> => {
    const res = await bodyOf(await createSalesOrder(body, user), what);
    return { id: Number(res.id), number: String(res.number) };
  };

  // 1. Revision chain: the customer negotiated twice, then sent a letter of intent for revision 2.
  await scenario("quotation revision chain", async () => {
    const partyId = party("C-0014");
    const base = await newQuote({
      partyId, date: day(14), validTill: day(-16), salespersonId: manager.id,
      notes: "Ex-works Pune. Freight and transit insurance extra. Delivery 3 weeks from PO.",
      lines: [
        { itemId: item("FG-PIPE-SPOOL-SS304"), description: "Pipe spool SS304, 2 m, flanged both ends, hydro-tested", qty: 6, rate: 7800 },
        { itemId: item("FG-FLANGE-DN80-SS316"), description: "Weld-neck flange DN80 SS316, PN16", qty: 12, rate: 3100 },
      ],
    }, staff, "quotation C-0014");
    const r1 = await revise(base, {
      date: day(8), validTill: day(-22),
      notes: "Revised spool price after the customer's counter-offer. Ex-works Pune; freight extra.",
      lines: [
        { itemId: item("FG-PIPE-SPOOL-SS304"), description: "Pipe spool SS304, 2 m, flanged both ends, hydro-tested", qty: 6, rate: 7450 },
        { itemId: item("FG-FLANGE-DN80-SS316"), description: "Weld-neck flange DN80 SS316, PN16", qty: 12, rate: 3100 },
      ],
    }, staff);
    const r2 = await revise(r1, {
      date: day(3), validTill: day(-18),
      notes: "Quantity raised to 8 spools; flange price held for the combined order. Ex-works Pune; freight extra.",
      lines: [
        { itemId: item("FG-PIPE-SPOOL-SS304"), description: "Pipe spool SS304, 2 m, flanged both ends, hydro-tested", qty: 8, rate: 7450 },
        { itemId: item("FG-FLANGE-DN80-SS316"), description: "Weld-neck flange DN80 SS316, PN16", qty: 12, rate: 3050 },
      ],
    }, manager);
    await bodyOf(await quotationAction(r2.id, "approve", { approvedOn: day(1), customerRef: "NFC/LOI/2026/118" }, staff), `approve ${r2.number}`);
    const timeline: { doc: Doc; created: Date; events: Record<string, Date> }[] = [
      { doc: base, created: at(day(14)), events: { CREATE: at(day(14)), REVISE: at(day(8), "10:30") } },
      { doc: r1, created: at(day(8), "10:30"), events: { CREATE: at(day(8), "10:30"), REVISE: at(day(3), "15:00") } },
      { doc: r2, created: at(day(3), "15:00"), events: { CREATE: at(day(3), "15:00"), APPROVE: at(day(1), "12:15") } },
    ];
    for (const t of timeline) {
      await prisma.quotation.update({ where: { id: t.doc.id }, data: { createdAt: t.created, sentAt: new Date(t.created.getTime() + 5 * 60_000) } });
      await backdateAudit("Quotation", t.doc.id, t.events);
    }
  });

  // 2. A customer purchase order with its PO number, PO date and the delivery date promised.
  await scenario("sales order with customer PO", async () => {
    const so = await newOrder({
      partyId: party("C-0016"), date: day(2),
      customerPoNo: "AAA/PO/2026/0457", customerPoDate: day(4), deliveryDate: day(-16),
      notes: "Supply against the customer's PO; test certificates (EN 10204 3.1) with each lot.",
      lines: [
        { itemId: item("FG-FLANGE-DN50-SS304"), description: "Slip-on flange DN50 SS304, PN16", qty: 80, rate: 1450 },
        { itemId: item("FG-STUD-BOLT-KIT"), description: "Stud bolt kit M16, B7 / 2H", qty: 20, rate: 1150 },
      ],
    }, staff, "sales order C-0016");
    await bodyOf(await confirmSalesOrder(so.id, {}, staff), `confirm ${so.number}`);
    await backdateAudit("SalesOrder", so.id, { CREATE: at(day(2), "12:00"), CONFIRM: at(day(2), "16:30") });
  });

  // 3. A confirmed order whose promised delivery date has already passed.
  await scenario("sales order past its delivery date", async () => {
    const so = await newOrder({
      partyId: party("C-0012"), date: day(25),
      customerPoNo: "MPF/4500031877", customerPoDate: day(26), deliveryDate: day(6),
      notes: "Shafts for the dock crane refurbishment; part delivery acceptable.",
      lines: [{ itemId: item("FG-SHAFT-EN8-40"), description: "Turned shaft EN8, 40 mm, 600 mm long", qty: 30, rate: 1650 }],
    }, staff, "sales order C-0012");
    await bodyOf(await confirmSalesOrder(so.id, {}, staff), `confirm ${so.number}`);
    await backdateAudit("SalesOrder", so.id, { CREATE: at(day(25), "11:30"), CONFIRM: at(day(25), "17:00") });
  });

  // 4. Over the credit limit: the confirmation is refused, then the manager overrides with a reason.
  await scenario("credit limit override", async () => {
    const partyId = party("C-0009");
    const row = await prisma.party.findUniqueOrThrow({ where: { id: partyId }, select: { creditLimit: true } });
    const limit = Number(row.creditLimit ?? 0);
    if (!(limit > 0)) throw new Error("C-0009 has no credit limit");
    const exposure = (await creditExposureBreakdown(partyId, prisma)).exposure;
    // Inter-state (IGST 18 %): size the order to land about ₹40,000 over what is left of the limit.
    const perUnit = 3100 * 1.18;
    const qty = Math.max(10, Math.ceil((Math.max(0, limit - exposure) + 40_000) / perUnit));
    const so = await newOrder({
      partyId, date: day(1),
      customerPoNo: "REW/PO/26/2291", customerPoDate: day(1), deliveryDate: day(-30),
      notes: "Flanges for the Rajkot pumping-station project.",
      lines: [{ itemId: item("FG-FLANGE-DN80-SS316"), description: "Weld-neck flange DN80 SS316, PN16", qty, rate: 3100 }],
    }, staff, "sales order C-0009");
    const refused = await bodyOf(await confirmSalesOrder(so.id, {}, staff), `confirm ${so.number} (expected refusal)`, 409);
    if (refused.code !== "CREDIT_LIMIT") throw new Error(`confirm ${so.number}: expected CREDIT_LIMIT, got ${String(refused.error ?? "")}`);
    await bodyOf(await confirmSalesOrder(so.id, {
      creditOverrideReason: "Repeat customer for the pumping-station project; their finance head committed to clear the open balance before dispatch — approved after a call",
    }, manager), `override ${so.number}`);
    const when = at(day(1), "17:45");
    await prisma.salesOrder.update({ where: { id: so.id }, data: { creditOverrideAt: when } });
    await backdateAudit("SalesOrder", so.id, { CREATE: at(day(1), "10:15"), CONFIRM: when, CREDIT_OVERRIDE: when });
    await prisma.notification.updateMany({ where: { link: `/sales-orders/${so.id}`, title: { startsWith: "Credit limit overridden" } }, data: { createdAt: when } });
  });

  // 5. An offer the customer never answered: its validity is over, so it shows as expired.
  await scenario("expired quotation", async () => {
    const q = await newQuote({
      partyId: party("C-0003"), date: day(40), validTill: day(10),
      notes: "Budgetary offer for the press-shop expansion.",
      lines: [{ itemId: item("FG-FLANGE-DN50-SS304"), description: "Slip-on flange DN50 SS304, PN16", qty: 50, rate: 1430 }],
    }, staff, "quotation C-0003");
    await prisma.quotation.update({ where: { id: q.id }, data: { createdAt: at(day(40)), sentAt: at(day(40), "11:05") } });
    await backdateAudit("Quotation", q.id, { CREATE: at(day(40)) });
  });
}
