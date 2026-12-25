import type { RfqStatus, RfqSupplierStatus, SupplierQuoteStatus } from "@prisma/client";
import { todayISO } from "../../src/lib/format";
import { NOT_SELECTED_PREFIX, buildPoBody, netRate, priceQuote, r2 } from "../../src/lib/rfq";
import { setSequence, type SeedCtx } from "./types";

/*
 * Demo RFQs with invited suppliers, supplier quotes and the vendor price list. Everything here is
 * fictional demo data and matches what the RFQ API writes (statuses, totals, audit actions):
 *  RFQ-1 CLOSED    fasteners → Sunrise Hardware (L1), raised as the seeded PO-…-00004
 *  RFQ-2 AWARDED   coolant → Bhagwati Lubricants although not L1 (faster delivery), PO-…-00005
 *  RFQ-3 QUOTED    plates from approved requisition REQ-…-00003, three quotes to compare
 *  RFQ-4 SENT      round bars, one supplier declined, due in four days
 *  RFQ-5 DRAFT     gloves + a free-text line not yet linked to an item
 *  RFQ-6 CANCELLED SS 316 pipe, requirement deferred
 * No purchase orders or stock rows are created; awarded RFQs point at the core seed's POs.
 */

const DAY = 86_400_000;
const day = (d: Date) => new Date(`${todayISO(d)}T00:00:00.000Z`);
/** IST wall-clock time on the IST date of `d`, capped at now so a "today" event (RFQ-5 at 09:40) is never in the future. */
const at = (d: Date, hhmm: string) => new Date(Math.min(new Date(`${todayISO(d)}T${hhmm}:00+05:30`).getTime(), Date.now()));
const iso = (d: Date) => todayISO(d);

type LineSpec = { key: string; item?: string; description?: string; qty: number; uom?: string; specs?: string; requiredBy?: Date | null; reqLineId?: number | null };
type SupplierSpec = { party: string; status?: RfqSupplierStatus; sentAt?: Date | null; respondedAt?: Date | null; declineReason?: string };
type QuoteLineSpec = { line: string; rate: number; disc?: number; gst?: number; lead?: number; moq?: number; make?: string; remarks?: string; qty?: number };
type QuoteSpec = {
  party: string; ref: string; date: Date; validUntil: Date | null; deliveryDays: number | null; freight?: number; other?: number;
  payment?: string; delivery?: string; warranty?: string; notes?: string; lines: QuoteLineSpec[]; createdAt: Date;
};
type PriceRow = {
  itemId: number; partyId: number; lastRate: number | null; lastQuotedAt: Date | null; lastSource: string | null; lastRefNo: string | null;
  leadTimeDays: number | null; moq: number | null; validUntil: Date | null; vendorItemCode?: string | null; notes?: string | null;
};

export async function seedRfqs(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  const email = (local: string) => `${local}@shreeforge.example.com`;
  const uid = (local: string): number | null => ctx.users[email(local)] ?? null;
  const pid = (code: string): number | undefined => ctx.partyIds[code];

  const items = await prisma.item.findMany({
    where: { id: { in: Object.values(ctx.itemIds) } },
    select: { id: true, code: true, name: true, gstRate: true, purchaseRate: true, leadTimeDays: true, preferredVendorId: true, uom: { select: { code: true } } },
  });
  const itemByCode = new Map(items.map((i) => [i.code, i]));
  const parties = await prisma.party.findMany({
    where: { id: { in: Object.values(ctx.partyIds) } },
    select: { id: true, code: true, name: true, email: true, type: true },
  });
  const partyByCode = new Map(parties.map((p) => [p.code, p]));
  const isSupplier = (code: string) => {
    const p = partyByCode.get(code);
    return Boolean(p && p.type !== "CUSTOMER");
  };

  let rfqSeq = 0;
  let quoteSeq = 0;
  const log = (by: string, action: string, entity: string, entityId: number, when: Date) =>
    prisma.auditLog.create({ data: { userEmail: email(by), action, entity, entityId, createdAt: when } });

  // Vendor price list, keyed by item:party — later (newer) prices win.
  const prices = new Map<string, PriceRow>();
  const price = (row: PriceRow) => {
    const key = `${row.itemId}:${row.partyId}`;
    const prev = prices.get(key);
    if (prev && prev.lastQuotedAt && row.lastQuotedAt && prev.lastQuotedAt.getTime() > row.lastQuotedAt.getTime()) {
      prices.set(key, { ...row, ...prev, leadTimeDays: prev.leadTimeDays ?? row.leadTimeDays, moq: prev.moq ?? row.moq });
      return;
    }
    prices.set(key, { ...prev, ...row, leadTimeDays: row.leadTimeDays ?? prev?.leadTimeDays ?? null, moq: row.moq ?? prev?.moq ?? null });
  };

  type Built = { id: number; number: string; lineIds: Map<string, number>; lineNo: Map<string, number>; supplierIds: Map<string, number> };

  async function rfq(spec: {
    date: Date; dueDate: Date | null; status: RfqStatus; requisitionId?: number | null; terms: string; notes?: string;
    by: string; createdAt: Date; sentAt?: Date | null; lines: LineSpec[]; suppliers: SupplierSpec[];
    awardedAt?: Date | null; awardedBy?: string; awardReason?: string; closedAt?: Date | null; cancelReason?: string;
  }): Promise<Built | null> {
    const lines = spec.lines.map((l, i) => {
      const it = l.item ? itemByCode.get(l.item) : undefined;
      if (l.item && !it) return null;
      return {
        key: l.key,
        data: {
          sequence: i + 1,
          itemId: it?.id ?? null,
          description: l.description ?? it?.name ?? "",
          qty: l.qty,
          uom: l.uom ?? it?.uom?.code ?? null,
          requiredBy: l.requiredBy ?? null,
          specs: l.specs ?? null,
          requisitionLineId: l.reqLineId ?? null,
        },
      };
    });
    if (lines.some((l) => !l)) return null;
    const suppliers = spec.suppliers.filter((s) => isSupplier(s.party));
    if (!suppliers.length) return null;
    rfqSeq += 1;
    const number = `RFQ-${YY}-${String(rfqSeq).padStart(5, "0")}`;
    const row = await prisma.rfq.create({
      data: {
        number,
        date: spec.date,
        dueDate: spec.dueDate,
        requisitionId: spec.requisitionId ?? null,
        status: spec.status,
        terms: spec.terms,
        notes: spec.notes ?? null,
        sentAt: spec.sentAt ?? null,
        awardedAt: spec.awardedAt ?? null,
        awardedById: spec.awardedBy ? uid(spec.awardedBy) : null,
        awardReason: spec.awardReason ?? null,
        closedAt: spec.closedAt ?? null,
        cancelReason: spec.cancelReason ?? null,
        createdById: uid(spec.by),
        createdAt: spec.createdAt,
        lines: { create: lines.map((l) => l!.data) },
        suppliers: {
          create: suppliers.map((s) => ({
            partyId: pid(s.party)!,
            status: s.status ?? "INVITED",
            contactEmail: partyByCode.get(s.party)?.email ?? null,
            sentAt: s.sentAt ?? null,
            respondedAt: s.respondedAt ?? null,
            declineReason: s.declineReason ?? null,
          })),
        },
      },
      include: { lines: { orderBy: { sequence: "asc" } }, suppliers: true },
    });
    await log(spec.by, "CREATE", "Rfq", row.id, spec.createdAt);
    if (spec.sentAt) {
      await log(spec.by, "SEND", "Rfq", row.id, spec.sentAt);
      for (const s of row.suppliers) if (s.sentAt) await log(spec.by, "SEND", "RfqSupplier", s.id, s.sentAt);
    }
    for (const s of row.suppliers) if (s.status === "DECLINED" && s.respondedAt) await log(spec.by, "DECLINE", "RfqSupplier", s.id, s.respondedAt);
    const lineIds = new Map<string, number>();
    const lineNo = new Map<string, number>();
    row.lines.forEach((l, i) => { lineIds.set(spec.lines[i].key, l.id); lineNo.set(spec.lines[i].key, i + 1); });
    const supplierIds = new Map<string, number>();
    for (const s of row.suppliers) {
      const code = parties.find((p) => p.id === s.partyId)?.code;
      if (code) supplierIds.set(code, s.id);
    }
    return { id: row.id, number, lineIds, lineNo, supplierIds };
  }

  async function quote(r: Built, spec: QuoteSpec, status: SupplierQuoteStatus = "RECEIVED", rejectionReason: string | null = null, awarded: Record<string, number> = {}, awardReasons: Record<string, string> = {}) {
    const partyId = pid(spec.party);
    if (!partyId) return null;
    const rfqLines = await prisma.rfqLine.findMany({ where: { rfqId: r.id }, select: { id: true, qty: true, itemId: true } });
    const ls = spec.lines.map((l) => {
      const lineId = r.lineIds.get(l.line)!;
      const rl = rfqLines.find((x) => x.id === lineId)!;
      const item = items.find((i) => i.id === rl.itemId);
      return { spec: l, lineId, rfqQty: Number(rl.qty), itemId: rl.itemId, gst: l.gst ?? (item ? Number(item.gstRate) : 18) };
    });
    const priced = priceQuote(ls.map((l) => ({ key: l.lineId, qty: l.spec.qty ?? l.rfqQty, rate: l.spec.rate, discountPct: l.spec.disc ?? 0, gstRate: l.gst })), spec.freight ?? 0, spec.other ?? 0);
    quoteSeq += 1;
    const number = `SQ-${YY}-${String(quoteSeq).padStart(5, "0")}`;
    const q = await prisma.supplierQuote.create({
      data: {
        number,
        rfqId: r.id,
        partyId,
        quoteRef: spec.ref,
        quoteDate: spec.date,
        validUntil: spec.validUntil,
        deliveryDays: spec.deliveryDays,
        freight: spec.freight ?? 0,
        otherCharges: spec.other ?? 0,
        subtotal: priced.subtotal,
        taxAmount: priced.taxAmount,
        landedTotal: priced.landedTotal,
        paymentTerms: spec.payment ?? null,
        deliveryTerms: spec.delivery ?? null,
        warranty: spec.warranty ?? null,
        status,
        rejectionReason,
        notes: spec.notes ?? null,
        createdById: uid("staff"),
        createdAt: spec.createdAt,
        lines: {
          create: ls.map((l) => ({
            rfqLineId: l.lineId,
            qty: l.spec.qty ?? null,
            rate: l.spec.rate,
            discountPct: l.spec.disc ?? 0,
            gstRate: l.gst,
            amount: priced.lines.find((p) => p.key === l.lineId)?.amount ?? 0,
            make: l.spec.make ?? null,
            leadTimeDays: l.spec.lead ?? null,
            moq: l.spec.moq ?? null,
            remarks: l.spec.remarks ?? null,
            awarded: awarded[l.spec.line] !== undefined,
            awardedQty: awarded[l.spec.line] ?? null,
            awardReason: awardReasons[l.spec.line] ?? null,
          })),
        },
      },
    });
    await log("staff", "CREATE", "SupplierQuote", q.id, spec.createdAt);
    for (const l of ls) {
      if (!l.itemId) continue;
      price({
        itemId: l.itemId, partyId, lastRate: r2(netRate(l.spec.rate, l.spec.disc ?? 0)), lastQuotedAt: spec.date, lastSource: "QUOTE", lastRefNo: number,
        leadTimeDays: l.spec.lead ?? spec.deliveryDays, moq: l.spec.moq ?? null, validUntil: spec.validUntil,
      });
    }
    return { id: q.id, number, partyId, spec, ls };
  }

  const terms = [
    "Quote the unit rate exclusive of GST and mention the GST rate and HSN code for each item.",
    "Mention freight, packing and any other charges separately; quote delivery to our works at Bhosari MIDC.",
    "State the delivery period, minimum order quantity, payment terms and warranty. Keep the quote valid for 30 days.",
  ].join("\n");

  /* ── RFQ-1 · CLOSED — fasteners, awarded to L1 Sunrise Hardware, PO-…-00004 ── */
  const po4 = await prisma.purchaseOrder.findFirst({ where: { number: `PO-${YY}-00004`, partyId: pid("S-0006") }, select: { id: true, number: true, date: true } });
  {
    const d = ctx.D("2026-11-24");
    const awardedAt = po4 ? at(po4.date, "11:40") : null;
    const r = await rfq({
      date: d, dueDate: ctx.D("2026-11-29"), status: po4 ? "CLOSED" : "QUOTED", terms, by: "staff", createdAt: at(d, "10:15"), sentAt: at(d, "10:40"),
      notes: "Quarterly fastener requirement for flange assembly.",
      lines: [
        { key: "bolt", item: "HW-BOLT-M16", qty: 1000, specs: "M16 x 60, grade 8.8, zinc plated" },
        { key: "nut", item: "HW-NUT-M16", qty: 1200, specs: "M16 hex nut, grade 8" },
      ],
      suppliers: [
        { party: "S-0006", status: po4 ? "AWARDED" : "RESPONDED", sentAt: at(d, "10:40"), respondedAt: at(ctx.D("2026-11-27"), "15:10") },
        { party: "S-0004", status: "RESPONDED", sentAt: at(d, "10:40"), respondedAt: at(ctx.D("2026-11-28"), "12:30") },
        { party: "S-0005", status: "DECLINED", sentAt: at(d, "10:40"), respondedAt: at(ctx.D("2026-11-25"), "11:05"), declineReason: "We do not stock fasteners — steel sections only." },
      ],
      awardedAt, awardedBy: "manager", awardReason: po4 ? "Awarded to L1 (lowest landed cost)" : undefined,
      closedAt: po4 ? at(new Date(po4.date.getTime() + DAY), "10:00") : null,
    });
    if (r) {
      const winSpec: QuoteSpec = {
        party: "S-0006", ref: "SHF/Q/1127", date: ctx.D("2026-11-27"), validUntil: ctx.D("2026-12-28"), deliveryDays: 7,
        payment: "30 days from invoice", delivery: "Door delivery to works", createdAt: at(ctx.D("2026-11-27"), "15:10"),
        lines: [{ line: "bolt", rate: 18, make: "Sunrise 12.9 grade" }, { line: "nut", rate: 7 }],
      };
      const win = await quote(r, winSpec, po4 ? "AWARDED" : "RECEIVED", null, po4 ? { bolt: 1000, nut: 1200 } : {});
      const lose = await quote(r, {
        party: "S-0004", ref: "VS/2611/88", date: ctx.D("2026-11-28"), validUntil: ctx.D("2026-12-15"), deliveryDays: 10, freight: 600,
        payment: "15 days", delivery: "Ex-godown Pune", createdAt: at(ctx.D("2026-11-28"), "12:30"),
        lines: [{ line: "bolt", rate: 18.5 }, { line: "nut", rate: 7.4 }],
      }, po4 ? "REJECTED" : "RECEIVED", po4 ? `${NOT_SELECTED_PREFIX} — awarded to ${partyByCode.get("S-0006")?.name ?? "the L1 supplier"}` : null);
      if (po4 && win && awardedAt) {
        await prisma.rfqSupplier.update({ where: { id: r.supplierIds.get("S-0006")! }, data: { purchaseOrderId: po4.id } });
        const body = buildPoBody({
          rfqNumber: r.number,
          quote: { number: win.number, quoteRef: winSpec.ref, partyId: win.partyId, deliveryDays: 7, freight: 0, otherCharges: 0, paymentTerms: winSpec.payment ?? null, deliveryTerms: winSpec.delivery ?? null, warranty: null },
          lines: [],
          today: iso(po4.date),
        });
        await prisma.purchaseOrder.update({ where: { id: po4.id }, data: { notes: body.notes } });
        for (const l of win.ls) if (l.itemId) price({ itemId: l.itemId, partyId: win.partyId, lastRate: r2(l.spec.rate), lastQuotedAt: winSpec.date, lastSource: "PO", lastRefNo: po4.number, leadTimeDays: 7, moq: null, validUntil: winSpec.validUntil });
        await log("manager", "AWARD", "SupplierQuote", win.id, awardedAt);
        if (lose) await log("manager", "NOT_SELECTED", "SupplierQuote", lose.id, awardedAt);
        await log("manager", "AWARD", "Rfq", r.id, awardedAt);
        await log("manager", "CREATE_PO", "RfqSupplier", r.supplierIds.get("S-0006")!, awardedAt);
        await log("staff", "CLOSE", "Rfq", r.id, at(new Date(po4.date.getTime() + DAY), "10:00"));
      }
    }
  }

  /* ── RFQ-2 · AWARDED — coolant to Bhagwati (not L1: 5 days against 15), PO-…-00005 ── */
  const po5 = await prisma.purchaseOrder.findFirst({ where: { number: `PO-${YY}-00005`, partyId: pid("S-0007") }, select: { id: true, number: true, date: true } });
  {
    const d = ctx.D("2026-11-26");
    const awardedAt = po5 ? at(po5.date, "12:20") : null;
    const reason = "Sunrise needs 15 days; Bhagwati delivers in 5 and the CNC bay runs out of coolant this week.";
    const r = await rfq({
      date: d, dueDate: ctx.D("2026-12-01"), status: po5 ? "AWARDED" : "QUOTED", terms, by: "staff", createdAt: at(d, "11:00"), sentAt: at(d, "11:20"),
      lines: [{ key: "coolant", item: "CON-COOLANT", qty: 30, specs: "Semi-synthetic soluble cutting oil, 20 L can" }],
      suppliers: [
        { party: "S-0007", status: po5 ? "AWARDED" : "RESPONDED", sentAt: at(d, "11:20"), respondedAt: at(ctx.D("2026-11-29"), "16:00") },
        { party: "S-0006", status: "RESPONDED", sentAt: at(d, "11:20"), respondedAt: at(ctx.D("2026-12-01"), "10:45") },
      ],
      awardedAt, awardedBy: "manager", awardReason: po5 ? `Line-wise award: line 1 — ${reason}` : undefined,
    });
    if (r) {
      const winSpec: QuoteSpec = {
        party: "S-0007", ref: "BL/Q/559", date: ctx.D("2026-11-29"), validUntil: ctx.D("2026-12-31"), deliveryDays: 5,
        payment: "30 days", delivery: "Door delivery", warranty: "Shelf life 24 months", createdAt: at(ctx.D("2026-11-29"), "16:00"),
        lines: [{ line: "coolant", rate: 1400, make: "Panchganga CoolCut 20" }],
      };
      const win = await quote(r, winSpec, po5 ? "AWARDED" : "RECEIVED", null, po5 ? { coolant: 30 } : {}, po5 ? { coolant: reason } : {});
      const lose = await quote(r, {
        party: "S-0006", ref: "SHF/Q/1201", date: ctx.D("2026-12-01"), validUntil: ctx.D("2026-12-20"), deliveryDays: 15,
        payment: "30 days from invoice", delivery: "Door delivery to works", createdAt: at(ctx.D("2026-12-01"), "10:45"),
        lines: [{ line: "coolant", rate: 1380, make: "Generic semi-synthetic" }],
      }, po5 ? "REJECTED" : "RECEIVED", po5 ? `${NOT_SELECTED_PREFIX} — awarded to ${partyByCode.get("S-0007")?.name ?? "another supplier"}` : null);
      if (po5 && win && awardedAt) {
        await prisma.rfqSupplier.update({ where: { id: r.supplierIds.get("S-0007")! }, data: { purchaseOrderId: po5.id } });
        const body = buildPoBody({
          rfqNumber: r.number,
          quote: { number: win.number, quoteRef: winSpec.ref, partyId: win.partyId, deliveryDays: 5, freight: 0, otherCharges: 0, paymentTerms: winSpec.payment ?? null, deliveryTerms: winSpec.delivery ?? null, warranty: winSpec.warranty ?? null },
          lines: [{ lineNo: 1, itemId: 0, description: "", make: null, qty: 0, rate: 0, discountPct: 0, gstRate: 0, leadTimeDays: null, requiredBy: null, reason }],
          today: iso(po5.date),
        });
        await prisma.purchaseOrder.update({ where: { id: po5.id }, data: { notes: body.notes } });
        for (const l of win.ls) if (l.itemId) price({ itemId: l.itemId, partyId: win.partyId, lastRate: 1400, lastQuotedAt: winSpec.date, lastSource: "PO", lastRefNo: po5.number, leadTimeDays: 5, moq: null, validUntil: winSpec.validUntil });
        await log("manager", "AWARD", "SupplierQuote", win.id, awardedAt);
        if (lose) await log("manager", "NOT_SELECTED", "SupplierQuote", lose.id, awardedAt);
        await log("manager", "AWARD", "Rfq", r.id, awardedAt);
        await log("manager", "CREATE_PO", "RfqSupplier", r.supplierIds.get("S-0007")!, awardedAt);
      }
    }
  }

  /* ── RFQ-3 · QUOTED — plates from approved requisition REQ-…-00003 ── */
  {
    const req = await prisma.purchaseRequisition.findFirst({
      where: { number: `REQ-${YY}-00003`, status: "APPROVED" },
      select: { id: true, number: true, purpose: true, requiredBy: true, approvedAt: true, lines: { select: { id: true, itemId: true, qty: true } } },
    });
    const reqLine = (code: string) => req?.lines.find((l) => l.itemId === itemByCode.get(code)?.id);
    const ms = reqLine("PL-20-MS");
    const ss = reqLine("PL-12-SS304");
    const d = day(ctx.daysAgo(4));
    const sent = at(d, "12:00");
    const requiredBy = req?.requiredBy && req.requiredBy.getTime() >= d.getTime() ? req.requiredBy : day(ctx.daysAgo(-6));
    const r = await rfq({
      date: d, dueDate: day(ctx.daysAgo(-3)), status: "QUOTED", requisitionId: req?.id ?? null, terms, by: "staff", createdAt: at(d, "11:30"), sentAt: sent,
      notes: req ? `Against requisition ${req.number}${req.purpose ? ` — ${req.purpose}` : ""}` : "Plates for base-frame fabrication.",
      lines: [
        { key: "ms", item: "PL-20-MS", qty: ms ? Number(ms.qty) : 10, requiredBy, specs: "IS 2062 E250, cut to 1250 x 2500", reqLineId: ms?.id ?? null },
        { key: "ss", item: "PL-12-SS304", qty: ss ? Number(ss.qty) : 8, requiredBy, specs: "SS 304, 2B finish, mill test certificate", reqLineId: ss?.id ?? null },
      ],
      suppliers: [
        { party: "S-0002", status: "RESPONDED", sentAt: sent, respondedAt: at(ctx.daysAgo(2), "14:20") },
        { party: "S-0003", status: "RESPONDED", sentAt: sent, respondedAt: at(ctx.daysAgo(2), "17:05") },
        { party: "S-0005", status: "RESPONDED", sentAt: sent, respondedAt: at(ctx.daysAgo(1), "11:30") },
      ],
    });
    if (r) {
      const validUntil = day(ctx.daysAgo(-20));
      await quote(r, {
        party: "S-0002", ref: "JSD/QT/4471", date: day(ctx.daysAgo(2)), validUntil, deliveryDays: 10, freight: 450,
        payment: "30 days from invoice", delivery: "Door delivery, unloading by us", createdAt: at(ctx.daysAgo(2), "14:20"),
        lines: [{ line: "ms", rate: 60, disc: 2, make: "Bhima Rolling Mills" }, { line: "ss", rate: 300, disc: 2, make: "Indrayani Stainless" }],
      });
      await quote(r, {
        party: "S-0003", ref: "SAR/2026/318", date: day(ctx.daysAgo(2)), validUntil: day(ctx.daysAgo(-12)), deliveryDays: 14, freight: 1200,
        payment: "50% advance, balance before dispatch", delivery: "Ex-works Rajkot (freight extra as quoted)", createdAt: at(ctx.daysAgo(2), "17:05"),
        notes: "Inter-state supply — IGST.",
        lines: [{ line: "ms", rate: 57 }, { line: "ss", rate: 289, make: "Sorath Alloys" }],
      });
      await quote(r, {
        party: "S-0005", ref: "KIL-Q-9921", date: day(ctx.daysAgo(1)), validUntil: day(ctx.daysAgo(-15)), deliveryDays: 5,
        payment: "15 days", delivery: "Door delivery", createdAt: at(ctx.daysAgo(1), "11:30"),
        lines: [{ line: "ms", rate: 61.5, moq: 5, remarks: "SS plate not offered — mild steel only" }],
      });
      const manager = uid("manager");
      if (manager) {
        await prisma.notification.create({
          data: { userId: manager, type: "INFO", title: `${r.number}: 3 of 3 suppliers quoted`, body: "Plates for base-frame fabrication — ready to compare and award", link: `/rfqs/${r.id}/compare`, createdAt: at(ctx.daysAgo(1), "11:31") },
        });
      }
    }
  }

  /* ── RFQ-4 · SENT — round bars, one supplier declined, due in four days ── */
  {
    const d = day(ctx.daysAgo(2));
    const sent = at(d, "15:30");
    await rfq({
      date: d, dueDate: day(ctx.daysAgo(-4)), status: "SENT", terms, by: "staff", createdAt: at(d, "15:00"), sentAt: sent,
      notes: "Stock replenishment for shaft and pin jobs.",
      lines: [
        { key: "en8", item: "RB-25-EN8", qty: 200, specs: "EN8 bright bar, h9 tolerance", requiredBy: day(ctx.daysAgo(-14)) },
        { key: "en8b", item: "RB-50-EN8", qty: 60, specs: "EN8 black bar", requiredBy: day(ctx.daysAgo(-14)) },
        { key: "en19", item: "RB-30-EN19", qty: 40, specs: "EN19 hardened & tempered, UT tested", requiredBy: day(ctx.daysAgo(-21)) },
      ],
      suppliers: [
        { party: "S-0001", status: "DECLINED", sentAt: sent, respondedAt: at(ctx.daysAgo(1), "10:10"), declineReason: "EN19 not in stock this month; cannot quote part quantities." },
        { party: "S-0004", sentAt: sent },
        { party: "S-0005", sentAt: sent },
      ],
    });
  }

  /* ── RFQ-5 · DRAFT — gloves plus a free-text line ── */
  {
    const d = day(ctx.daysAgo(0));
    await rfq({
      date: d, dueDate: day(ctx.daysAgo(-7)), status: "DRAFT", terms, by: "staff", createdAt: at(d, "09:40"),
      lines: [
        { key: "gloves", item: "CON-GLOVES", qty: 100, specs: "Cut-resistant, level 5, size L" },
        { key: "brush", description: "Wire cup brush 100 mm, twisted knot, M14 thread", qty: 24, uom: "NOS", specs: "For angle grinder deburring — not yet in the item master" },
      ],
      suppliers: [{ party: "S-0006" }, { party: "S-0007" }],
    });
  }

  /* ── RFQ-6 · CANCELLED — SS 316 pipe, requirement deferred ── */
  {
    const d = day(ctx.daysAgo(15));
    const sent = at(d, "16:00");
    const r = await rfq({
      date: d, dueDate: day(ctx.daysAgo(10)), status: "CANCELLED", terms, by: "staff", createdAt: at(d, "15:45"), sentAt: sent,
      cancelReason: "Customer deferred the SS 316 flange order to next quarter — re-tender later.",
      lines: [{ key: "pipe", item: "PP-80-SS316", qty: 20, specs: "Seamless, schedule 40" }],
      suppliers: [{ party: "S-0002", sentAt: sent }, { party: "S-0003", sentAt: sent }],
    });
    if (r) await log("manager", "CANCEL", "Rfq", r.id, at(ctx.daysAgo(12), "11:00"));
  }

  /* ── vendor price list: history from receipts / POs, plus each item's preferred vendor ── */
  const hist: [string, string, number, string, string, string, number | null][] = [
    // item, vendor, rate, date, source, ref, lead days
    ["RB-20-SS304", "S-0001", 210, "2026-10-05", "PO", `PO-${YY}-00001`, 13],
    ["RB-25-EN8", "S-0001", 92, "2026-10-05", "PO", `PO-${YY}-00001`, 13],
    ["PL-12-SS304", "S-0003", 295, "2026-10-12", "PO", `PO-${YY}-00002`, 20],
    ["PL-25-SS316", "S-0003", 385, "2026-10-12", "PO", `PO-${YY}-00002`, 20],
    ["PP-50-SS304", "S-0002", 340, "2026-11-10", "PO", `PO-${YY}-00003`, 15],
    ["PP-80-SS316", "S-0002", 480, "2026-11-10", "PO", `PO-${YY}-00003`, 15],
    ["RB-40-SS316", "S-0004", 320, "2026-12-08", "PO", `PO-${YY}-00006`, 20],
    ["CON-COOLANT", "S-0005", 1400, "2026-11-28", "GRN", `GRN-${YY}-00004`, null],
  ];
  for (const [code, vendor, rate, date, source, ref, lead] of hist) {
    const it = itemByCode.get(code);
    const partyId = pid(vendor);
    if (!it || !partyId) continue;
    price({ itemId: it.id, partyId, lastRate: rate, lastQuotedAt: ctx.D(date), lastSource: source, lastRefNo: ref, leadTimeDays: lead, moq: null, validUntil: null });
  }
  for (const it of items) {
    if (!it.preferredVendorId) continue;
    const key = `${it.id}:${it.preferredVendorId}`;
    if (prices.has(key)) {
      const row = prices.get(key)!;
      if (row.leadTimeDays === null && it.leadTimeDays !== null) row.leadTimeDays = it.leadTimeDays;
      continue;
    }
    const rate = it.purchaseRate === null ? null : Number(it.purchaseRate);
    price({
      itemId: it.id, partyId: it.preferredVendorId, lastRate: rate, lastQuotedAt: rate === null ? null : ctx.D("2026-10-01"),
      lastSource: rate === null ? null : "MANUAL", lastRefNo: null, leadTimeDays: it.leadTimeDays, moq: null, validUntil: null,
      notes: "Item-master preferred vendor",
    });
  }
  const preferredOf = new Map(items.map((i) => [i.id, i.preferredVendorId]));
  for (const row of prices.values()) {
    await prisma.itemVendor.create({
      data: {
        itemId: row.itemId,
        partyId: row.partyId,
        vendorItemCode: row.vendorItemCode ?? null,
        lastRate: row.lastRate,
        lastQuotedAt: row.lastQuotedAt,
        lastSource: row.lastSource,
        lastRefNo: row.lastRefNo,
        leadTimeDays: row.leadTimeDays,
        moq: row.moq,
        validUntil: row.validUntil,
        notes: row.notes ?? null,
        isPreferred: preferredOf.get(row.itemId) === row.partyId,
        isActive: true,
      },
    });
  }

  await setSequence(ctx, "RFQ", rfqSeq);
  await setSequence(ctx, "SQ", quoteSeq);
  console.log(`  rfqs: ${rfqSeq} RFQs, ${quoteSeq} supplier quotes, ${prices.size} vendor prices`);
}
