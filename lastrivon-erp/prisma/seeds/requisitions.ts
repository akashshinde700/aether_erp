import type { Priority, RequisitionStatus } from "@prisma/client";
import { todayISO } from "../../src/lib/format";
import { setSequence, type SeedCtx } from "./types";

/*
 * Purchase requisition demo documents, one per status, with an approval history that matches
 * what the requisition API writes (status fields, AuditLog actions, notifications):
 *  REQ-1 ORDERED (linked to the seeded draft PO for SS 316 bar) · REQ-2 REJECTED · REQ-3 APPROVED
 *  (two vendors → two POs on convert) · REQ-4 PENDING_APPROVAL · REQ-5 DRAFT
 */

const DAY = 86_400_000;
const day = (d: Date) => new Date(`${todayISO(d)}T00:00:00.000Z`);
/** IST wall-clock time on the IST date of `d`, capped at now so a "today" event (REQ-5 at 09:15) is never in the future. */
const at = (d: Date, hhmm: string) => new Date(Math.min(new Date(`${todayISO(d)}T${hhmm}:00+05:30`).getTime(), Date.now()));

type LineSpec = { item: string; qty: number; vendor?: string | null; rate?: number; remarks?: string };
type Event = { action: "CREATE" | "SUBMIT" | "APPROVE" | "REJECT" | "CONVERT" | "CANCEL"; by: string; when: Date };

export async function seedRequisitions(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  const email = (local: string) => `${local}@shreeforge.example.com`;
  const uid = (local: string): number | undefined => ctx.users[email(local)];
  const items = await prisma.item.findMany({
    where: { id: { in: Object.values(ctx.itemIds) } },
    select: { id: true, code: true, purchaseRate: true, standardCost: true, preferredVendorId: true },
  });
  const itemByCode = new Map(items.map((i) => [i.code, i]));
  let seq = 0;

  async function requisition(spec: {
    date: Date; requiredBy: Date | null; dept: string | null; requester: string; priority: Priority; purpose: string;
    status: RequisitionStatus; lines: LineSpec[]; events: Event[];
    approvedBy?: string; approvedAt?: Date; rejectReason?: string; purchaseOrderId?: number | null;
  }): Promise<{ id: number; number: string }> {
    seq += 1;
    const number = `REQ-${YY}-${String(seq).padStart(5, "0")}`;
    const lines = spec.lines.map((l) => {
      const it = itemByCode.get(l.item);
      if (!it) throw new Error(`seedRequisitions: unknown item ${l.item}`);
      const fallback = Number(it.purchaseRate ?? 0) || Number(it.standardCost ?? 0);
      const estRate = l.rate ?? (fallback > 0 ? fallback : null);
      // Same default as the API: an explicit vendor, else the item's preferred vendor (null = leave unchosen).
      const vendorId = l.vendor === null ? null : l.vendor ? ctx.partyIds[l.vendor] ?? null : it.preferredVendorId ?? null;
      return { itemId: it.id, qty: l.qty, estRate, vendorId, remarks: l.remarks ?? null };
    });
    const row = await prisma.purchaseRequisition.create({
      data: {
        number,
        date: spec.date,
        requiredBy: spec.requiredBy,
        departmentId: spec.dept ? ctx.deptIds[spec.dept] ?? null : null,
        requestedById: uid(spec.requester) ?? null,
        priority: spec.priority,
        purpose: spec.purpose,
        status: spec.status,
        approvedById: spec.approvedBy ? uid(spec.approvedBy) ?? null : null,
        approvedAt: spec.approvedAt ?? null,
        rejectReason: spec.rejectReason ?? null,
        purchaseOrderId: spec.purchaseOrderId ?? null,
        createdAt: spec.events[0]?.when ?? spec.date,
        lines: { create: lines },
      },
    });
    for (const e of spec.events) {
      await prisma.auditLog.create({ data: { userEmail: email(e.by), action: e.action, entity: "PurchaseRequisition", entityId: row.id, createdAt: e.when } });
    }
    return { id: row.id, number };
  }

  async function notify(local: string, type: string, title: string, body: string | null, link: string, createdAt: Date) {
    const userId = uid(local);
    if (userId) await prisma.notification.create({ data: { userId, type, title, body, link, createdAt } });
  }

  // REQ-1 · ORDERED — SS 316 bar for the DN80 flange lot, raised as the seeded draft PO (PO-…-00006, S-0004).
  const po = await prisma.purchaseOrder.findFirst({
    where: { number: `PO-${YY}-00006`, status: "DRAFT", lines: { some: { itemId: ctx.itemIds["RB-40-SS316"] } } },
    select: { id: true, number: true, date: true },
  });
  const d1 = po ? new Date(po.date.getTime() - 3 * DAY) : day(ctx.daysAgo(19));
  const approved1 = at(new Date(d1.getTime() + DAY), "11:15");
  const r1 = await requisition({
    date: d1, requiredBy: new Date(d1.getTime() + 21 * DAY),
    dept: "MCH", requester: "dh.suresh", priority: "HIGH",
    purpose: "SS 316 round bar for the Flange DN80 lot (urgent customer order, Mumbai Port Fabricators).",
    status: po ? "ORDERED" : "APPROVED",
    lines: [{ item: "RB-40-SS316", qty: 80, rate: 320, vendor: "S-0004", remarks: "Mill test certificate required" }],
    approvedBy: "manager", approvedAt: approved1,
    purchaseOrderId: po?.id ?? null,
    events: [
      { action: "CREATE", by: "dh.suresh", when: at(d1, "09:50") },
      { action: "SUBMIT", by: "dh.suresh", when: at(d1, "09:52") },
      { action: "APPROVE", by: "manager", when: approved1 },
      ...(po ? [{ action: "CONVERT" as const, by: "staff", when: at(po.date, "16:05") }] : []),
    ],
  });
  if (po) {
    // Same note the convert action writes, so the requisition page lists the PO under "Purchase orders raised".
    await prisma.purchaseOrder.update({
      where: { id: po.id },
      data: { notes: `Against requisition ${r1.number} — SS 316 round bar for the Flange DN80 lot` },
    });
    await notify("dh.suresh", "INFO", `Requisition ${r1.number} ordered`, `${po.number} (Venkateswara Steels)`, `/requisitions/${r1.id}`, at(po.date, "16:05"));
  }

  // REQ-2 · REJECTED — consumables top-up; the manager asks for a smaller quantity.
  const d2 = ctx.daysAgo(9);
  const r2 = await requisition({
    date: day(d2), requiredBy: day(ctx.daysAgo(2)), dept: "MCH", requester: "staff", priority: "LOW",
    purpose: "Monthly consumables top-up for the machining shop.",
    status: "REJECTED",
    lines: [{ item: "CON-GLOVES", qty: 300, vendor: "S-0006" }, { item: "CON-COOLANT", qty: 20, vendor: "S-0007" }],
    rejectReason: `Coolant is already on PO-${YY}-00005 (pending approval). Reduce gloves to 100 and resubmit.`,
    events: [
      { action: "CREATE", by: "staff", when: at(d2, "12:10") },
      { action: "SUBMIT", by: "staff", when: at(d2, "12:12") },
      { action: "REJECT", by: "manager", when: at(ctx.daysAgo(8), "10:40") },
    ],
  });
  await notify("staff", "INFO", `Requisition ${r2.number} rejected`, "Meera Joshi (Manager): coolant is already on order — reduce gloves to 100 and resubmit.", `/requisitions/${r2.id}`, at(ctx.daysAgo(8), "10:40"));

  // REQ-3 · APPROVED — plates for fabrication from two vendors (convert creates two draft POs).
  const d3 = ctx.daysAgo(6);
  const approved3 = at(ctx.daysAgo(5), "15:20");
  const r3 = await requisition({
    date: day(d3), requiredBy: day(ctx.daysAgo(-6)), dept: "FAB", requester: "dh.prakash", priority: "MEDIUM",
    purpose: "Plates for base-frame fabrication, PRJ-2026-015.",
    status: "APPROVED",
    lines: [
      { item: "PL-20-MS", qty: 10, vendor: "S-0005", remarks: "Cut to 1250 x 2500" },
      { item: "PL-12-SS304", qty: 8, vendor: "S-0003" },
    ],
    approvedBy: "manager", approvedAt: approved3,
    events: [
      { action: "CREATE", by: "dh.prakash", when: at(d3, "10:00") },
      { action: "SUBMIT", by: "dh.prakash", when: at(d3, "10:05") },
      { action: "APPROVE", by: "manager", when: approved3 },
    ],
  });
  await notify("dh.prakash", "INFO", `Requisition ${r3.number} approved`, "Approved by Meera Joshi (Manager)", `/requisitions/${r3.id}`, approved3);

  // REQ-4 · PENDING_APPROVAL — a project engineer's request; one line still has no vendor.
  const d4 = ctx.daysAgo(2);
  const r4 = await requisition({
    date: day(d4), requiredBy: day(ctx.daysAgo(-7)), dept: null, requester: "pe.rahul", priority: "URGENT",
    purpose: `Fixture material for gear blanks JC-${YY}-00007 (hobbing fixture rework).`,
    status: "PENDING_APPROVAL",
    lines: [
      { item: "HW-BOLT-M16", qty: 400, vendor: "S-0006" },
      { item: "HW-NUT-M16", qty: 400, vendor: "S-0006" },
      { item: "RB-30-EN19", qty: 25, vendor: null, remarks: "Any mill — EN19 hardened & tempered" },
    ],
    events: [
      { action: "CREATE", by: "pe.rahul", when: at(d4, "17:30") },
      { action: "SUBMIT", by: "pe.rahul", when: at(d4, "17:34") },
    ],
  });
  for (const approver of ["admin", "manager"]) {
    await notify(approver, "APPROVAL", `Requisition ${r4.number} awaits approval`, `Rahul Deshmukh — fixture material for gear blanks JC-${YY}-00007`, `/requisitions/${r4.id}`, at(d4, "17:34"));
  }

  // REQ-5 · DRAFT — being prepared by the machining head.
  const d5 = ctx.daysAgo(0);
  await requisition({
    date: day(d5), requiredBy: day(ctx.daysAgo(-10)), dept: "MCH", requester: "dh.suresh", priority: "MEDIUM",
    purpose: "Cutting coolant and gloves for the CNC bay.",
    status: "DRAFT",
    lines: [{ item: "CON-COOLANT", qty: 6, vendor: "S-0007" }, { item: "CON-GLOVES", qty: 60 }],
    events: [{ action: "CREATE", by: "dh.suresh", when: at(d5, "09:15") }],
  });

  await setSequence(ctx, "REQ", seq);
}
