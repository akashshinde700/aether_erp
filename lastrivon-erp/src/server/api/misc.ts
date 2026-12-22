import type { NextRequest } from "next/server";
import type { CmKind, NoteKind, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { HttpError, audit, bad, dateOf, isRecord, num, ok, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { ACC, postJournal, type JLine } from "@/lib/journal";
import { postMovement } from "@/lib/stock";
import { notifyRoles, notifyUsers } from "@/lib/notify";
import { hsnApproverIds, isJobcardScopedRole, jobcardAccessError, jobcardWhereForUser } from "@/lib/scoping";
import { cmKindSchema, expenseCategorySchema, noteRefTypeSchema, paymentModeSchema } from "@/lib/validation";
import { createNoteRecord, r2, r3, requireWarehouse } from "./helpers";
import { jobworkPendingQty } from "@/lib/jobworkQuantities";
import { materialIdentityMatches, normalizeMaterialDescription, normalizeMaterialUom } from "@/lib/materialIdentity";

const EXPENSE_ACCOUNT: Record<string, string> = {
  Material: "5100",
  Travel: "5500",
  Salary: "5200",
  Utility: "5400",
  Office: "5600",
  Tax: "5900",
  Other: "5700",
};

export async function createExpense(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const description = optionalStr(body.description);
  if (!description) return bad("Description is required");
  const amount = r2(num(body.amount));
  if (amount <= 0) return bad("Amount must be greater than 0");
  const taxAmount = r2(num(body.taxAmount));
  if (taxAmount < 0) return bad("Tax amount cannot be negative");

  const catParsed = expenseCategorySchema.safeParse(body.category ?? "Other");
  const category = catParsed.success ? catParsed.data : "Other";
  // Accept both `paymentMode` (EntityForm field) and legacy `mode`
  const modeParsed = paymentModeSchema.safeParse(body.paymentMode ?? body.mode ?? "CASH");
  if (!modeParsed.success) return bad("Invalid payment mode");
  const mode = modeParsed.data;
  const date = dateOf(body.date);
  const expCode = EXPENSE_ACCOUNT[category] ?? "5700";
  const liquidityCode = mode === "CASH" ? ACC.Cash : ACC.Bank;

  const expense = await prisma.$transaction(async (tx) => {
    const number = await nextNumber("EXP", tx);
    const created = await tx.expense.create({
      data: {
        number,
        date,
        category,
        description,
        amount,
        taxAmount,
        paymentMode: mode,
        partyId: posInt(body.partyId),
        reference: optionalStr(body.reference),
        notes: optionalStr(body.notes),
        createdById: user.id,
      },
    });
    const lines: JLine[] = [
      { accountCode: expCode, debit: amount, notes: `${category} expense ${number}` },
      ...(taxAmount > 0 ? [{ accountCode: ACC.InputGST, debit: taxAmount, notes: `Input GST ${number}` }] : []),
      { accountCode: liquidityCode, credit: r2(amount + taxAmount), notes: `${mode} ${number}` },
    ];
    await postJournal(date, `Expense ${number} — ${description}`, lines, tx);
    await audit(user.email, "CREATE", "Expense", created.id, tx);
    return created;
  });
  return ok({ id: expense.id }, 201);
}

type SearchResult = { id: number; title: string; sub?: string; href: string };
type SearchGroup = { label: string; results: SearchResult[] };

/** Global search strictly filtered by each module's read permission and jobcard row-scope. */
export async function searchAll(req: NextRequest, user: SessionUser): Promise<Response> {
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  if (q.length < 2) return ok({ groups: [] });

  const groups: SearchGroup[] = [];
  const push = (label: string, results: SearchResult[]) => {
    if (results.length) groups.push({ label, results });
  };

  if (can(user.role, "parties", "read")) {
    const rows = await prisma.party.findMany({
      where: { OR: [{ code: { contains: q } }, { name: { contains: q } }, { gstin: { contains: q } }, { city: { contains: q } }] },
      select: { id: true, code: true, name: true },
      take: 6,
    });
    push("Party", rows.map((r) => ({ id: r.id, title: r.code, sub: r.name !== r.code ? r.name : undefined, href: `/parties/${r.id}` })));
  }

  if (can(user.role, "items", "read")) {
    const rows = await prisma.item.findMany({
      where: { OR: [{ code: { contains: q } }, { name: { contains: q } }, { hsnCode: { contains: q } }, { metal: { contains: q } }] },
      select: { id: true, code: true, name: true },
      take: 6,
    });
    push("Item", rows.map((r) => ({ id: r.id, title: r.code, sub: r.name !== r.code ? r.name : undefined, href: `/items/${r.id}` })));
  }

  if (can(user.role, "invoices", "read")) {
    const rows = await prisma.salesInvoice.findMany({ where: { number: { contains: q } }, select: { id: true, number: true }, take: 6 });
    push("Invoice", rows.map((r) => ({ id: r.id, title: r.number, href: `/invoices/${r.id}` })));
  }

  if (can(user.role, "sales-orders", "read")) {
    const rows = await prisma.salesOrder.findMany({ where: { number: { contains: q } }, select: { id: true, number: true }, take: 6 });
    push("Sales order", rows.map((r) => ({ id: r.id, title: r.number, href: `/sales-orders/${r.id}` })));
  }

  if (can(user.role, "quotations", "read")) {
    const rows = await prisma.quotation.findMany({ where: { number: { contains: q } }, select: { id: true, number: true }, take: 6 });
    push("Quotation", rows.map((r) => ({ id: r.id, title: r.number, href: `/quotations/${r.id}` })));
  }

  if (can(user.role, "purchase-orders", "read")) {
    const rows = await prisma.purchaseOrder.findMany({ where: { number: { contains: q } }, select: { id: true, number: true }, take: 6 });
    push("Purchase order", rows.map((r) => ({ id: r.id, title: r.number, href: `/purchase-orders/${r.id}` })));
  }

  if (can(user.role, "jobcards", "read")) {
    const scope = await jobcardWhereForUser(user);
    const rows = await prisma.jobcard.findMany({
      where: {
        AND: [
          scope,
          {
            OR: [
              { number: { contains: q } },
              { projectNumber: { contains: q } },
              { itemDescription: { contains: q } },
              { assemblyNumber: { contains: q } },
              { drawingNumber: { contains: q } },
            ],
          },
        ],
      },
      select: { id: true, number: true, itemDescription: true },
      take: 6,
    });
    push("Jobcard", rows.map((r) => ({ id: r.id, title: r.number, sub: r.itemDescription, href: `/jobcards/${r.id}` })));
  }

  if (can(user.role, "grn", "read")) {
    const rows = await prisma.gRN.findMany({ where: { number: { contains: q } }, select: { id: true, number: true }, take: 6 });
    push("GRN", rows.map((r) => ({ id: r.id, title: r.number, href: `/grn/${r.id}` })));
  }

  if (can(user.role, "vendor-bills", "read")) {
    const rows = await prisma.vendorBill.findMany({ where: { number: { contains: q } }, select: { id: true, number: true }, take: 6 });
    push("Vendor bill", rows.map((r) => ({ id: r.id, title: r.number, href: `/vendor-bills/${r.id}` })));
  }

  if (can(user.role, "machines", "read")) {
    const rows = await prisma.machine.findMany({
      where: { OR: [{ code: { contains: q } }, { name: { contains: q } }] },
      select: { id: true, code: true, name: true },
      take: 6,
    });
    // Machines has no /machines/[id] detail page — link to the directory
    push("Machine", rows.map((r) => ({ id: r.id, title: r.code, sub: r.name, href: "/machines" })));
  }

  return ok({ groups });
}

const WEEK_MS = 7 * 86_400_000;
let lastSweepAt = 0;

/**
 * Atomic, throttled reminder engine:
 * Claims each due task/challan with a conditional `updateMany` BEFORE emitting
 * notifications so concurrent GET /notifications polls never duplicate alerts.
 */
export async function runReminderEngine(now = new Date()): Promise<void> {
  if (now.getTime() - lastSweepAt < 60_000) return;
  lastSweepAt = now.getTime();
  const weekAgo = new Date(now.getTime() - WEEK_MS);

  const dueTasks = await prisma.hsnTask.findMany({
    where: {
      status: { in: ["PENDING", "SUBMITTED"] },
      dueAt: { lte: now },
      OR: [{ notifiedAt: null }, { notifiedAt: { lt: weekAgo } }],
    },
    include: { item: { select: { code: true, name: true } } },
  });
  for (const t of dueTasks) {
    const claim = await prisma.hsnTask.updateMany({
      where: {
        id: t.id,
        status: { in: ["PENDING", "SUBMITTED"] },
        OR: [{ notifiedAt: null }, { notifiedAt: { lt: weekAgo } }],
      },
      data: { notifiedAt: now },
    });
    if (claim.count !== 1) continue;
    const urgent = t.urgency === "URGENT";
    const [adminsManagers, approvers] = await Promise.all([
      prisma.user.findMany({
        where: { isActive: true, role: { in: ["ADMIN", "MANAGER"] } },
        select: { id: true },
      }),
      hsnApproverIds(),
    ]);
    const recipients = [...new Set([...adminsManagers.map((u) => u.id), ...approvers])];
    await notifyUsers(recipients, {
      type: urgent ? "APPROVAL" : "INFO",
      title: urgent
        ? `URGENT: HSN code still missing — ${t.item.code} · ${t.item.name}`
        : `Optional: HSN code still missing — ${t.item.name}`,
      body: "Send the HSN code from the dropdown on the HSN Approvals screen and approve it.",
      link: "/hsn-approvals",
    });
  }

  // Refresh time-based OVERDUE so persisted status matches effectiveInvoiceStatus.
  await prisma.salesInvoice.updateMany({
    where: { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, dueDate: { lt: now } },
    data: { status: "OVERDUE" },
  });

  const threeDaysAgo = new Date(now.getTime() - 3 * 86_400_000);
  const openChallans = await prisma.jobworkChallan.findMany({
    where: {
      status: { in: ["ISSUED", "PARTIAL_RECEIVED"] },
      expectedReturnDate: { lte: threeDaysAgo },
      OR: [{ returnNotifiedAt: null }, { returnNotifiedAt: { lt: weekAgo } }],
    },
    include: { party: { select: { name: true } }, lines: true },
  });
  for (const j of openChallans) {
    const pending = j.lines.reduce((sum, line) => sum + jobworkPendingQty(line), 0);
    if (pending <= 0.001) continue;
    const claim = await prisma.jobworkChallan.updateMany({
      where: {
        id: j.id,
        status: { in: ["ISSUED", "PARTIAL_RECEIVED"] },
        OR: [{ returnNotifiedAt: null }, { returnNotifiedAt: { lt: weekAgo } }],
      },
      data: { returnNotifiedAt: now },
    });
    if (claim.count !== 1) continue;
    await notifyRoles(["ADMIN", "MANAGER"], {
      type: "STOCK",
      title: `Return pending at ${j.party.name} — ${j.number}`,
      body: `${pending} unaccounted (sent - used - good - rejected). Expected by ${new Date(j.expectedReturnDate!).toDateString()}.`,
      link: `/jobwork/${j.id}`,
    });
  }
}

export async function listNotifications(user: SessionUser): Promise<Response> {
  await runReminderEngine().catch((err) => console.error("[reminders] sweep failed:", err));
  const rows = await prisma.notification.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return ok(rows);
}

export async function unreadCount(user: SessionUser): Promise<Response> {
  const count = await prisma.notification.count({ where: { userId: user.id, isRead: false } });
  return ok({ count });
}

export async function markNotificationsRead(user: SessionUser, id: number | null): Promise<Response> {
  if (id) {
    const existing = await prisma.notification.findFirst({
      where: { id, userId: user.id },
      select: { id: true, isRead: true },
    });
    if (!existing) return bad("Notification not found", 404);
    if (!existing.isRead) {
      await prisma.notification.updateMany({
        where: { id, userId: user.id, isRead: false },
        data: { isRead: true },
      });
    }
  } else {
    await prisma.notification.updateMany({ where: { userId: user.id, isRead: false }, data: { isRead: true } });
  }
  return ok({ ok: true });
}

/** Customer material ledger — tracks balances per (party, normalized item description, UoM). */
export async function createCustomerMaterial(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const partyId = posInt(body.partyId);
  if (!partyId) return bad("Select the customer who owns the material");
  const kindParsed = cmKindSchema.safeParse(body.kind);
  if (!kindParsed.success) return bad("Kind must be IN, OUT or RETURN");
  const kind: CmKind = kindParsed.data;
  const qty = r3(num(body.qty));
  if (qty <= 0) return bad("Quantity must be positive");
  const itemDescription = optionalStr(body.itemDescription);
  if (!itemDescription) return bad("Describe the material");
  const uom = (optionalStr(body.uom) || "KG").toUpperCase();
  const date = dateOf(body.date);

  const jobcardId = posInt(body.jobcardId);
  const transactionId = posInt(body.transactionId);
  const inwardMovementId = posInt(body.inwardMovementId);
  const itemId = posInt(body.itemId);
  const lotBatchNo = optionalStr(body.lotBatchNo);
  const row = await prisma.$transaction(async (tx) => {
    const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, name: true } });
    if (!party) throw new HttpError("Customer not found", 404);
    if (jobcardId) {
      const jc = await tx.jobcard.findUnique({
        where: { id: jobcardId },
        select: { id: true, status: true, assignedOperatorId: true, projectEngineerId: true, transactionId: true, inwardMovementId: true },
      });
      if (!jc) throw new HttpError("Jobcard not found", 404);
      const denied = await jobcardAccessError(user, jc, tx);
      if (denied) throw denied;
      if (jc.status === "CANCELLED") throw new HttpError("Cannot post customer material against a cancelled jobcard", 409);
    }
    let linkedInward: Prisma.CustomerMaterialMovementGetPayload<{ include: { transaction: true } }> | null = null;
    let linkedTransactionId: number | null = null;
    if (itemId) {
      const item = await tx.item.findUnique({ where: { id: itemId }, select: { id: true } });
      if (!item) throw new HttpError("Material Item not found", 404);
    }

    if (kind === "IN" && (transactionId || inwardMovementId)) {
      if (inwardMovementId) throw new HttpError("An IN row is the root inward entry; it cannot reference another Inward ID", 422);
      if (!transactionId) throw new HttpError("transactionId is required for a linked IN row", 422);
      if (jobcardId) throw new HttpError("Create the IN row first, then link its Jobcard by inwardMovementId", 422);
      const transaction = await tx.jobworkTransaction.findUnique({ where: { id: transactionId } });
      if (!transaction) throw new HttpError("Jobwork transaction not found", 404);
      if (transaction.cancelledAt) throw new HttpError("This jobwork transaction is cancelled", 409);
      if (partyId !== transaction.inwardPartyId) {
        throw new HttpError("Linked IN party must be the transaction Inward Party", 422);
      }
      linkedTransactionId = transaction.id;
    } else if (kind !== "IN" && (transactionId || inwardMovementId)) {
      if (!inwardMovementId) {
        throw new HttpError("Linked OUT/RETURN requires inwardMovementId; party-name matching is not allowed", 422);
      }
      linkedInward = await tx.customerMaterialMovement.findUnique({
        where: { id: inwardMovementId },
        include: { transaction: true },
      });
      if (!linkedInward || linkedInward.kind !== "IN") throw new HttpError("Select a valid root IN row", 422);
      if (!linkedInward.transaction || !linkedInward.transactionId) {
        throw new HttpError("The selected IN row is not linked to a jobwork transaction", 422);
      }
      if (transactionId && linkedInward.transactionId !== transactionId) {
        throw new HttpError("The Inward ID does not belong to the selected transaction", 422);
      }
      if (linkedInward.transaction.cancelledAt) throw new HttpError("This jobwork transaction is cancelled", 409);
      if (partyId !== linkedInward.partyId) {
        throw new HttpError("OUT/RETURN party must remain the original Inward Party; use transaction Outward Party for dispatch", 422);
      }
      if (!materialIdentityMatches(
        { itemId, itemDescription, uom, lotBatchNo },
        linkedInward,
      )) {
        throw new HttpError("OUT/RETURN Material ID, normalized description/UoM or Lot/Batch does not match its Inward ID", 422);
      }
      if (jobcardId) {
        const jcLink = await tx.jobcard.findUnique({ where: { id: jobcardId }, select: { transactionId: true, inwardMovementId: true } });
        if (!jcLink || jcLink.inwardMovementId !== linkedInward.id || jcLink.transactionId !== linkedInward.transactionId) {
          throw new HttpError("Customer material Jobcard must link to the same Inward ID and transaction", 422);
        }
      }
      const rows = await tx.customerMaterialMovement.findMany({
        where: { OR: [{ id: linkedInward.id }, { inwardMovementId: linkedInward.id }] },
      });
      const balance = r3(rows.reduce((sum, movement) => {
        if (movement.id === linkedInward!.id) return sum + Number(movement.qty);
        return movement.kind === "IN" ? sum : sum - Number(movement.qty);
      }, 0));
      if (balance - qty < -0.001) {
        throw new HttpError(`Inward ID ${linkedInward.id} has only ${balance} ${uom} available; requested ${qty}. Party-name balance cannot be used.`, 409);
      }
      linkedTransactionId = linkedInward.transactionId;
    }

    // Legacy unlinked rows retain their original party+description+UoM rule.
    if (kind !== "IN" && !linkedInward) {
      const rows = await tx.customerMaterialMovement.findMany({ where: { partyId } });
      const targetDesc = normalizeMaterialDescription(itemDescription);
      const targetUom = normalizeMaterialUom(uom);
      const matching = rows.filter(
        (r) => normalizeMaterialDescription(r.itemDescription) === targetDesc && normalizeMaterialUom(r.uom) === targetUom,
      );
      const balance = r3(matching.reduce((s, r) => s + (r.kind === "IN" ? Number(r.qty) : -Number(r.qty)), 0));
      if (balance - qty < -0.001) {
        throw new HttpError(
          `Customer material balance for ${party.name} (${itemDescription}, ${uom}) would go negative: available ${balance}, issuing ${qty}`,
          400,
        );
      }
    }
    const created = await tx.customerMaterialMovement.create({
      data: {
        partyId,
        jobcardId,
        transactionId: linkedTransactionId,
        inwardMovementId: linkedInward?.id ?? null,
        itemId: itemId ?? linkedInward?.itemId ?? null,
        lotBatchNo: lotBatchNo ?? linkedInward?.lotBatchNo ?? null,
        date,
        kind,
        itemDescription,
        qty,
        uom,
        refNo: optionalStr(body.refNo),
        remarks: optionalStr(body.remarks),
      },
    });
    await audit(user.email, `${kind} MATERIAL`, "CustomerMaterialMovement", created.id, tx);
    return created;
  });
  return ok({ id: row.id }, 201);
}

export async function createCreditDebitNote(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!isManager(user)) return bad("Only Admin/Manager can raise credit/debit notes", 403);
  const partyId = posInt(body.partyId);
  if (!partyId) return bad("Select the party");
  const kind: NoteKind = body.kind === "DEBIT" ? "DEBIT" : "CREDIT";
  const amount = r2(num(body.amount));
  if (amount <= 0) return bad("Amount must be positive", 422);
  const qty = Math.max(0, r3(num(body.qty)));
  const refTypeRaw = optionalStr(body.refType) || "OTHER";
  const refTypeParsed = noteRefTypeSchema.safeParse(refTypeRaw);
  if (!refTypeParsed.success) {
    return bad("Reference type must be JOBWORK, INVOICE, VENDOR_BILL, SALES_RETURN, PURCHASE_RETURN, GRN, or OTHER", 400);
  }
  const refType = refTypeParsed.data;

  const number = await prisma.$transaction(async (tx) => {
    const numStr = await createNoteRecord(
      {
        kind,
        partyId,
        refType,
        refId: posInt(body.refId),
        refNo: optionalStr(body.refNo),
        qty,
        amount,
        reason: optionalStr(body.reason),
      },
      tx,
    );
    await audit(user.email, "CREATE", kind === "CREDIT" ? "CreditNote" : "DebitNote", undefined, tx);
    return numStr;
  });
  return ok({ number });
}

export async function createIssueSlip(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const warehouseId = posInt(body.warehouseId);
  if (!warehouseId) return bad("Select the issuing warehouse", 422);
  const bay = optionalStr(body.bay);
  if (!bay) return bad("Select the bay", 422);
  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  const ls = rawLines
    .filter((l): l is Record<string, unknown> => isRecord(l))
    .map((l) => ({ itemId: posInt(l.itemId), qty: r3(num(l.qty)), remarks: optionalStr(l.remarks) }))
    .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty > 0);
  if (!ls.length) return bad("An issue slip needs at least one line", 422);
  const date = dateOf(body.date);
  const equipment = optionalStr(body.equipment);
  const jobcardId = posInt(body.jobcardId);
  if (isJobcardScopedRole(user.role) && !jobcardId) {
    return bad("Link this issue slip to a Jobcard assigned to you", 400);
  }

  const doc = await prisma.$transaction(async (tx) => {
    const wh = await tx.warehouse.findUnique({ where: { id: warehouseId } });
    if (!wh || !wh.isActive) throw new HttpError("Issuing warehouse not found or inactive", 422);
    const bayWh = await requireWarehouse("WH-BAY", tx);
    if (wh.id === bayWh.id) {
      throw new HttpError("Cannot issue material from the bay warehouse into itself; choose a store warehouse", 422);
    }
    if (jobcardId) {
      const jc = await tx.jobcard.findUnique({
        where: { id: jobcardId },
        select: { id: true, status: true, assignedOperatorId: true, projectEngineerId: true },
      });
      if (!jc) throw new HttpError("Jobcard not found", 404);
      const denied = await jobcardAccessError(user, jc, tx);
      if (denied) throw denied;
      if (jc.status === "CANCELLED") throw new HttpError("Cannot issue material against a cancelled jobcard", 409);
    }
    const number = await nextNumber("IS", tx);
    const created = await tx.issueSlip.create({
      data: {
        number,
        date,
        warehouseId,
        bay,
        equipment,
        jobcardId,
        bomId: posInt(body.bomId),
        issuedTo: optionalStr(body.issuedTo),
        status: "ISSUED",
        notes: optionalStr(body.notes),
        lines: { create: ls },
      },
    });
    for (const l of ls) {
      await postMovement(
        { itemId: l.itemId, warehouseId: wh.id, date, refType: "ISSUE_SLIP_OUT", refId: created.id, refNo: number, qtyOut: l.qty, notes: `Issued to ${bay}` },
        tx,
      );
      await postMovement(
        { itemId: l.itemId, warehouseId: bayWh.id, date, refType: "ISSUE_SLIP_IN", refId: created.id, refNo: number, qtyIn: l.qty, notes: `Issued to ${bay}${equipment ? " · " + equipment : ""}` },
        tx,
      );
    }
    await audit(user.email, "CREATE", "IssueSlip", created.id, tx);
    return created;
  });
  return ok({ id: doc.id });
}
