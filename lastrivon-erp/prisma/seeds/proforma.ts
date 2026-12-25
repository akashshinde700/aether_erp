import type { SessionUser } from "../../src/lib/auth";
import { todayISO } from "../../src/lib/format";
import { createProforma, proformaAction } from "../../src/server/api/proforma";
import { addDaysISO } from "../../src/components/proforma/meta";
import type { SeedCtx } from "./types";

/*
 * Demo proforma invoices, created through the real proforma logic (src/server/api/proforma.ts) so
 * numbers, the GST split, advances, statuses and the converted tax invoice match what the app writes:
 *  1. deal "Vikrant Pumps" (its quotation, C-0005, intra-state)   SENT, 50 % advance requested
 *  2. confirmed sales order of C-0008 (gear blanks)                ACCEPTED, 30 % advance, ready to convert
 *  3. blank, Gujarat Forge Works (C-0004, inter-state IGST)        DRAFT with a line discount
 *  4. confirmed sales order of C-0011 (DN50 flanges)               CONVERTED into a DRAFT tax invoice
 *  5. blank, Karnataka Machine Tools (C-0006, IGST)                CANCELLED with a reason
 *  6. blank, Tamil Nadu Agro Machinery (C-0013, IGST)              SENT, validity over (shows as EXPIRED)
 *  7. deal "Shakti Gearboxes" (its quotation, C-0010)              DRAFT, fixed advance amount
 * Timestamps and audit rows are moved back to the business dates afterwards.
 */

type Result = { id: number; number: string };

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser> {
  const u = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null };
}

async function expectOk(res: Response | null, what: string): Promise<Record<string, unknown>> {
  if (!res) throw new Error(`${what}: no response`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${what}: ${res.status} ${String(body.error ?? "")}`);
  return body;
}

const at = (day: string, hhmm = "11:00") => new Date(`${day}T${hhmm}:00+05:30`);

export async function seedProforma(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  const staff = await sessionUser(ctx, "staff@shreeforge.example.com");
  const manager = await sessionUser(ctx, "manager@shreeforge.example.com");
  const day = (n: number) => todayISO(ctx.daysAgo(n));
  const item = (code: string) => ctx.itemIds[code];
  const party = (code: string) => ctx.partyIds[code];

  /** Run one scenario; a data drift in the core seed skips it with a warning instead of failing the seed. */
  const scenario = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      console.warn(`  proforma seed: skipped "${label}" — ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const create = async (body: Record<string, unknown>, user: SessionUser, what: string): Promise<Result> => {
    const res = await expectOk(await createProforma(body, user), what);
    return { id: Number(res.id), number: String(res.number) };
  };
  const act = async (pi: Result, action: string, user: SessionUser, body: Record<string, unknown> = {}) =>
    expectOk(await proformaAction(pi.id, action, body, user), `${action} ${pi.number}`);

  /** Business-date timestamps on the proforma, its audit rows and its CRM timeline notes. */
  const backdate = async (pi: Result, events: Partial<Record<"CREATE" | "SEND" | "ACCEPT" | "CONVERT" | "CANCEL", Date>>) => {
    for (const [action, when] of Object.entries(events)) {
      if (when) await prisma.auditLog.updateMany({ where: { entity: "ProformaInvoice", entityId: pi.id, action }, data: { createdAt: when } });
    }
    await prisma.proformaInvoice.update({
      where: { id: pi.id },
      data: {
        ...(events.CREATE ? { createdAt: events.CREATE } : {}),
        ...(events.SEND ? { sentAt: events.SEND } : {}),
        ...(events.ACCEPT ? { acceptedAt: events.ACCEPT } : {}),
        ...(events.CONVERT ? { convertedAt: events.CONVERT } : {}),
        ...(events.CANCEL ? { cancelledAt: events.CANCEL } : {}),
      },
    });
    const notes = await prisma.crmActivity.findMany({ where: { subject: { contains: `Proforma ${pi.number} ` } }, select: { id: true, subject: true } });
    for (const n of notes) {
      const when = /cancelled/.test(n.subject) ? events.CANCEL
        : /converted/.test(n.subject) ? events.CONVERT
          : /accepted/.test(n.subject) ? events.ACCEPT
            : /sent/.test(n.subject) ? events.SEND ?? events.CREATE
              : events.CREATE;
      if (when) await prisma.crmActivity.update({ where: { id: n.id }, data: { at: when, createdAt: when } });
    }
  };

  const vikrantDeal = await prisma.deal.findFirst({ where: { partyId: party("C-0005"), stage: { notIn: ["LOST", "LOST_TO_COMPETITION", "WON"] }, quotationId: { not: null } }, orderBy: { id: "asc" } });
  const shaktiDeal = await prisma.deal.findFirst({ where: { partyId: party("C-0010"), stage: { notIn: ["LOST", "LOST_TO_COMPETITION", "WON"] }, quotationId: { not: null } }, orderBy: { id: "asc" } });
  const openOrder = (code: string) => prisma.salesOrder.findFirst({ where: { partyId: party(code), status: { in: ["CONFIRMED", "PROCESSING"] } }, orderBy: { id: "asc" } });

  // 1. Deal → quotation → proforma, sent with a 50 % advance request.
  await scenario("Vikrant Pumps deal", async () => {
    const quotation = vikrantDeal?.quotationId ? null : await prisma.quotation.findFirst({ where: { partyId: party("C-0005"), status: "SENT" }, orderBy: { id: "desc" } });
    if (!vikrantDeal && !quotation) throw new Error("no open deal or sent quotation for C-0005");
    const pi = await create({
      ...(vikrantDeal ? { dealId: vikrantDeal.id } : { quotationId: quotation?.id }),
      date: day(6), customerRef: "VPV/PUR/2026/118", advanceMode: "PCT", advanceRequestedPct: 50, sendNow: true,
    }, staff, "proforma from the Vikrant deal");
    await backdate(pi, { CREATE: at(day(6), "10:15"), SEND: at(day(6), "10:20") });
  });

  // 2. Sales order balance → accepted, 30 % advance before production.
  await scenario("C-0008 sales order", async () => {
    const so = await openOrder("C-0008");
    if (!so) throw new Error("no confirmed sales order for C-0008");
    const pi = await create({
      salesOrderId: so.id, date: day(10), validUntil: addDaysISO(day(10), 30), customerRef: "AME/PO/7781",
      advanceMode: "PCT", advanceRequestedPct: 30,
    }, staff, "proforma from the C-0008 order");
    await act(pi, "send", staff);
    await act(pi, "accept", manager);
    await backdate(pi, { CREATE: at(day(10), "12:00"), SEND: at(day(10), "12:30"), ACCEPT: at(day(4), "16:45") });
  });

  // 3. Blank inter-state draft with a line discount (IGST).
  await scenario("Gujarat Forge draft", async () => {
    const pi = await create({
      partyId: party("C-0004"), date: day(1), customerRef: "GFW/ENQ/2611",
      lines: [
        { itemId: item("FG-FLANGE-DN80-SS316"), qty: 20, rate: 3100, discountPct: 5 },
        { itemId: item("FG-STUD-BOLT-KIT"), qty: 20, rate: 1150 },
      ],
      advanceMode: "PCT", advanceRequestedPct: 25,
    }, staff, "Gujarat Forge draft");
    await backdate(pi, { CREATE: at(day(1), "15:10") });
  });

  // 4. Sales order → accepted → converted into a draft tax invoice (through the invoice API).
  await scenario("C-0011 converted", async () => {
    const so = await openOrder("C-0011");
    if (!so) throw new Error("no confirmed sales order for C-0011");
    const pi = await create({ salesOrderId: so.id, date: day(12), customerRef: "DTE/PO/2026/045" }, staff, "proforma from the C-0011 order");
    await act(pi, "send", staff);
    await act(pi, "accept", manager);
    const converted = await act(pi, "convert", manager, { date: day(2) });
    await backdate(pi, { CREATE: at(day(12), "11:30"), SEND: at(day(12), "11:40"), ACCEPT: at(day(8), "10:05"), CONVERT: at(day(2), "17:20") });
    const invoiceId = Number(converted.invoiceId);
    if (invoiceId) await prisma.auditLog.updateMany({ where: { entity: "SalesInvoice", entityId: invoiceId, action: "CREATE" }, data: { createdAt: at(day(2), "17:20") } });
  });

  // 5. Sent, then cancelled by the customer.
  await scenario("Karnataka cancelled", async () => {
    const pi = await create({
      partyId: party("C-0006"), date: day(20), validUntil: addDaysISO(day(20), 30), customerRef: "KMT/RFQ/0932",
      lines: [{ itemId: item("FG-GEAR-BLANK-EN19"), qty: 12, rate: 2350 }],
      advanceMode: "AMOUNT", advanceRequestedAmount: 10000, sendNow: true,
    }, staff, "Karnataka proforma");
    await act(pi, "cancel", staff, { reason: "Customer placed the order with another supplier at a lower price" });
    await backdate(pi, { CREATE: at(day(20), "09:50"), SEND: at(day(20), "10:00"), CANCEL: at(day(9), "14:30") });
  });

  // 6. Sent a month ago; its 15-day validity is over, so it lists as expired.
  await scenario("Tamil Nadu expired", async () => {
    const date = day(30);
    const pi = await create({
      partyId: party("C-0013"), date, validUntil: day(-5), customerRef: "TNAM/ENQ/552",
      lines: [{ itemId: item("FG-PIPE-SPOOL-SS304"), qty: 3, rate: 7800 }],
      advanceMode: "PCT", advanceRequestedPct: 40, sendNow: true,
    }, staff, "Tamil Nadu proforma");
    await prisma.proformaInvoice.update({ where: { id: pi.id }, data: { validUntil: new Date(`${addDaysISO(date, 15)}T00:00:00.000Z`) } });
    await backdate(pi, { CREATE: at(date, "13:00"), SEND: at(date, "13:05") });
  });

  // 7. Draft from the Shakti deal with a fixed advance.
  await scenario("Shakti draft", async () => {
    const quotation = shaktiDeal?.quotationId ? null : await prisma.quotation.findFirst({ where: { partyId: party("C-0010"), status: "APPROVED" }, orderBy: { id: "desc" } });
    if (!shaktiDeal && !quotation) throw new Error("no open deal or approved quotation for C-0010");
    const pi = await create({
      ...(shaktiDeal ? { dealId: shaktiDeal.id } : { quotationId: quotation?.id }),
      date: day(2), advanceMode: "AMOUNT", advanceRequestedAmount: 100000,
    }, manager, "proforma from the Shakti deal");
    await backdate(pi, { CREATE: at(day(2), "18:10") });
  });
}
