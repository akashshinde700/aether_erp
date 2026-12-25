import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../../../src/lib/auth";
import { grantHolders } from "../../../src/lib/grants";
import { nextNumber } from "../../../src/lib/numbering";
import { postMovement } from "../../../src/lib/stock";
import { autoJournalGrn } from "../../../src/lib/journal";
import { createPurchaseOrderTx, shortClosePurchaseOrderTx } from "../../../src/server/api/purchaseFlow";
import { convertRequisitionTx } from "../../../src/server/api/requisitions";
import type { SeedCtx } from "../types";

/**
 * Round 3 · B1 purchaseControls demo rows (fictional data), written through the same transaction
 * functions the API uses so every quantity, audit row and journal matches what the app would write:
 *  - indent hygiene: lines of already ORDERED requisitions count as fully on order (orderedQty = qty);
 *  - an approved indent ordered in part (one DRAFT → PENDING_APPROVAL PO for part of one line, the
 *    rest still open), approved by the Purchase Manager persona and raised by another buyer, so that
 *    persona (STAFF + APPROVE_INDENT + APPROVE_PO up to ₹5,00,000, granted by seedR3Controls) can
 *    approve it;
 *  - a PO above that limit pending approval (needs a manager);
 *  - a short-closed PO: approved, part received on an accepted GRN (stock + GRN journal), the
 *    balance short-closed by the manager.
 */
const DAY = 86_400_000;
const istDay = (d: Date) => new Date(`${new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10)}T00:00:00.000Z`);
const at = (d: Date, hhmm: string) => new Date(`${istDay(d).toISOString().slice(0, 10)}T${hhmm}:00+05:30`);

export async function seedR3Purchase(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  const email = (local: string) => `${local}@shreeforge.example.com`;
  const sessionUser = async (local: string): Promise<SessionUser | null> => {
    const id = ctx.users[email(local)];
    if (!id) return null;
    const u = await prisma.user.findUnique({ where: { id }, select: { id: true, email: true, name: true, role: true, departmentId: true, isActive: true } });
    return u && u.isActive ? { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId } : null;
  };
  const manager = await sessionUser("manager");
  if (!manager) return;
  // The buyer who raises the orders, and the Purchase Manager persona (staff@ with APPROVE_PO / APPROVE_INDENT).
  const buyer = (await sessionUser("hsn.staff")) ?? manager;
  const pmCandidate = await sessionUser("staff");
  const pmGrants = pmCandidate
    ? await prisma.userGrant.findMany({ where: { userId: pmCandidate.id }, select: { grant: true, limitAmount: true } })
    : [];
  const pm = pmCandidate && pmGrants.some((g) => g.grant === "APPROVE_INDENT") ? pmCandidate : manager;
  const pmLimit = Number(pmGrants.find((g) => g.grant === "APPROVE_PO")?.limitAmount ?? 500_000) || 500_000;

  const item = (code: string) => ctx.itemIds[code];
  const party = (code: string) => ctx.partyIds[code];

  /* ── 1. indent hygiene: an ORDERED requisition is fully on order ── */
  const orderedLines = await prisma.purchaseRequisitionLine.findMany({
    where: { requisition: { status: "ORDERED" }, orderedQty: 0 },
    select: { id: true, qty: true },
  });
  for (const l of orderedLines) await prisma.purchaseRequisitionLine.update({ where: { id: l.id }, data: { orderedQty: l.qty } });

  /* ── 1b. receipt hygiene: accepted GRN lines of the round-1 demo POs carry no poLineId and the PO
   *        lines show nothing received; link them by item so pending receipts and GRN caps see the
   *        quantity that really arrived (only lines still unlinked are touched). ── */
  const receivedPos = await prisma.purchaseOrder.findMany({
    where: { status: { in: ["PARTIALLY_RECEIVED", "RECEIVED"] } },
    select: {
      id: true,
      lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, qty: true, qtyReceived: true } },
      grns: { where: { status: "ACCEPTED" }, orderBy: { id: "asc" }, select: { lines: { where: { poLineId: null }, select: { id: true, itemId: true, qtyAccepted: true } } } },
    },
  });
  for (const po of receivedPos) {
    const left = new Map(po.lines.map((l) => [l.id, Math.max(0, Number(l.qty) - Number(l.qtyReceived))]));
    for (const gl of po.grns.flatMap((g) => g.lines)) {
      const accepted = Number(gl.qtyAccepted);
      const target = po.lines.find((l) => l.itemId === gl.itemId && (left.get(l.id) ?? 0) > 0.0005);
      if (!target || !(accepted > 0)) continue;
      const take = Math.round(Math.min(accepted, left.get(target.id) ?? 0) * 1000) / 1000;
      await prisma.grnLine.update({ where: { id: gl.id }, data: { poLineId: target.id } });
      await prisma.purchaseOrderLine.update({ where: { id: target.id }, data: { qtyReceived: { increment: take } } });
      left.set(target.id, (left.get(target.id) ?? 0) - take);
    }
  }

  /* ── 2. an approved indent, ordered in part ── */
  const bar = item("RB-20-SS304");
  const en8 = item("RB-25-EN8");
  const s1 = party("S-0001");
  if (bar && en8 && s1) {
    const raised = ctx.daysAgo(4);
    const approvedAt = at(ctx.daysAgo(3), "11:40");
    const requester = ctx.users[email("dh.prakash")] ?? ctx.users[email("dh.suresh")] ?? null;
    const req = await prisma.$transaction(async (tx) => {
      const number = await nextNumber("REQ", tx);
      const row = await tx.purchaseRequisition.create({
        data: {
          number,
          date: istDay(raised),
          requiredBy: istDay(new Date(Date.now() + 10 * DAY)),
          departmentId: ctx.deptIds.FAB ?? null,
          requestedById: requester,
          priority: "HIGH",
          purpose: "Bright bar for the shaft batch — first lot now, the rest after the drawing revision.",
          status: "APPROVED",
          approvedById: pm.id,
          approvedAt,
          createdAt: at(raised, "10:15"),
          lines: {
            create: [
              { itemId: bar, qty: 200, estRate: 210, vendorId: s1, remarks: "Mill test certificate with each lot" },
              { itemId: en8, qty: 150, estRate: 92, vendorId: s1 },
            ],
          },
        },
        include: { lines: { orderBy: { id: "asc" } } },
      });
      const by = requester ? (await tx.user.findUnique({ where: { id: requester }, select: { email: true } }))?.email ?? email("dh.prakash") : email("dh.prakash");
      for (const [action, who, when] of [
        ["CREATE", by, at(raised, "10:15")],
        ["SUBMIT", by, at(raised, "10:18")],
        ["APPROVE", pm.email, approvedAt],
      ] as const) {
        await tx.auditLog.create({ data: { userEmail: who, action, entity: "PurchaseRequisition", entityId: row.id, createdAt: when } });
      }
      return row;
    });
    // Purchasing orders 120 of the 200 bars now; the EN8 line waits for the drawing revision.
    const converted = await prisma.$transaction((tx) => convertRequisitionTx(tx, req.id, {
      lines: [{ lineId: req.lines[0].id, qty: 120 }, { lineId: req.lines[1].id, qty: 0 }],
    }, buyer));
    const partPo = converted.purchaseOrders[0];
    if (partPo) await submitTx(prisma, partPo.id, buyer, pm.id);
  }

  /* ── 3. a PO above the Purchase Manager's limit, pending approval (a manager signs it) ── */
  const plate = item("PL-25-SS316");
  const s3 = party("S-0003");
  if (plate && s3) {
    const qty = Math.ceil((pmLimit * 1.1) / (385 * 1.18) / 10) * 10;
    const big = await prisma.$transaction((tx) => createPurchaseOrderTx(tx, {
      partyId: s3,
      date: istDay(ctx.daysAgo(1)),
      expectedDate: istDay(new Date(Date.now() + 21 * DAY)),
      notes: "Annual SS 316 plate requirement — first call-off (above the purchase manager's approval limit).",
      receiptTolerancePct: 2,
      lines: [{ itemId: plate, description: "SS 316 plate 25 mm", qty, rate: 385 }],
    }, buyer));
    await submitTx(prisma, big.id, buyer, null);
  }

  /* ── 4. a short-closed PO: part received on an accepted GRN, the balance closed ── */
  const pipe = item("PP-50-SS304");
  const s2 = party("S-0002");
  const wh = ctx.whIds["WH-RM"];
  if (pipe && s2 && wh) {
    const poDate = istDay(ctx.daysAgo(26));
    const grnDate = istDay(ctx.daysAgo(12));
    await prisma.$transaction(async (tx) => {
      const po = await createPurchaseOrderTx(tx, {
        partyId: s2,
        date: poDate,
        expectedDate: istDay(ctx.daysAgo(14)),
        notes: "SS 304 pipe for the skid manifolds.",
        receiptTolerancePct: 0,
        lines: [{ itemId: pipe, description: "SS 304 pipe 50 NB", qty: 50, rate: 340 }],
      }, buyer);
      await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: "APPROVED", approvedById: manager.id, approvedAt: at(ctx.daysAgo(25), "15:30") } });
      await tx.auditLog.create({ data: { userEmail: buyer.email, action: "SUBMIT", entity: "PurchaseOrder", entityId: po.id, createdAt: at(ctx.daysAgo(26), "17:00") } });
      await tx.auditLog.create({ data: { userEmail: manager.email, action: "APPROVE", entity: "PurchaseOrder", entityId: po.id, createdAt: at(ctx.daysAgo(25), "15:30") } });
      const line = await tx.purchaseOrderLine.findFirstOrThrow({ where: { poId: po.id }, select: { id: true, itemId: true, rate: true, gstRate: true } });
      const received = 30;
      const number = await nextNumber("GRN", tx);
      const grn = await tx.gRN.create({
        data: {
          number, date: grnDate, poId: po.id, partyId: s2, status: "ACCEPTED", vehicleNo: "MH14 DM 2207",
          notes: "First lot; the supplier cannot make the balance this quarter.",
          lines: {
            create: [{
              itemId: line.itemId, qty: received, qtyAccepted: received, rate: line.rate, gstRate: line.gstRate, poLineId: line.id, warehouseId: wh,
            }],
          },
        },
      });
      await postMovement({ itemId: line.itemId, warehouseId: wh, date: grnDate, refType: "GRN", refId: grn.id, refNo: number, qtyIn: received }, tx);
      await autoJournalGrn({ number, date: grnDate, subtotal: received * Number(line.rate) }, tx);
      await tx.purchaseOrderLine.update({ where: { id: line.id }, data: { qtyReceived: received } });
      await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: "PARTIALLY_RECEIVED" } });
      await tx.auditLog.create({ data: { userEmail: buyer.email, action: "CREATE", entity: "GRN", entityId: grn.id, createdAt: at(grnDate, "12:20") } });
      await shortClosePurchaseOrderTx(tx, po.id, "Supplier cannot deliver the balance this quarter; re-order with the next indent.", manager);
    });
  }
}

/** DRAFT → PENDING_APPROVAL as the submit action does: audit and notify the APPROVE_PO holders whose limit covers it. */
async function submitTx(db: SeedCtx["prisma"], poId: number, by: SessionUser, alsoNotify: number | null): Promise<void> {
  await db.$transaction(async (tx: Prisma.TransactionClient) => {
    const claim = await tx.purchaseOrder.updateMany({ where: { id: poId, status: "DRAFT" }, data: { status: "PENDING_APPROVAL" } });
    if (claim.count !== 1) return;
    const po = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, select: { number: true, total: true, party: { select: { name: true } } } });
    await tx.auditLog.create({ data: { userEmail: by.email, userId: by.id, action: "SUBMIT", entity: "PurchaseOrder", entityId: poId } });
    const holders = new Set(await grantHolders("APPROVE_PO", tx, { amount: Number(po.total) }));
    if (alsoNotify) holders.add(alsoNotify);
    holders.delete(by.id);
    for (const userId of holders) {
      await tx.notification.create({
        data: {
          userId, type: "APPROVAL", title: `Purchase order ${po.number} awaits approval`,
          body: `${po.party.name} · ₹${Number(po.total).toLocaleString("en-IN", { minimumFractionDigits: 2 })} · submitted by ${by.name}`,
          link: `/purchase-orders/${poId}`,
        },
      });
    }
  });
}
