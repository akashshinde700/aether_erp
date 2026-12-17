#!/usr/bin/env python3
"""Patch route.ts: RBAC gating + expenses + payment allocations + dispatch flow."""
import re

path = "/home/z/my-project/lastrivon-erp/src/app/api/[...path]/route.ts"
src = open(path, encoding="utf-8").read()

# ── 1. imports ──
old = 'import { isManager } from "@/lib/auth";'
new = 'import { isManager } from "@/lib/auth";\nimport { can, accessOf } from "@/lib/permissions";'
assert old in src; src = src.replace(old, new, 1)

# ── 2. LISTS: expenses + RBAC wrapper ──
old = '''  jobwork: () => P.jobworkChallan.findMany({ orderBy: { id: "desc" }, include: { party: true, lines: { include: { item: true } } } }),
};'''
new = '''  jobwork: () => P.jobworkChallan.findMany({ orderBy: { id: "desc" }, include: { party: true, lines: { include: { item: true } } } }),
  expenses: () => P.expense.findMany({ orderBy: { id: "desc" }, include: { party: { select: { id: true, name: true } } } }),
};

// modules where a read of the list means the module key itself
const LIST_MODULE: Record<string, string> = {
  "sales-orders": "sales-orders", "purchase-orders": "purchase-orders", "purchase-returns": "purchase-returns",
  "sales-returns": "sales-returns", "stock-entries": "stock-entries", "reports": "reports",
  dispatch: "dispatch", grn: "grn", jobcards: "jobcards", jobwork: "jobwork", jobcardFlow: "jobcardFlow",
};

/** OPERATOR/PE row-scope on jobcards (UTech list() semantics). */
async function scopeJobcardsFor(user: any) {
  let where: any = {};
  if (user.role === "OPERATOR") {
    const asg = await P.assignment.findMany({
      where: { assignedToId: user.id, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a: any) => a.attachment.refId))];
    where = { OR: [{ assignedOperatorId: user.id }, ...(ids.length ? [{ id: { in: ids } }] : [])] };
  } else if (user.role === "PROJECT_ENGINEER") {
    const asg = await P.assignment.findMany({
      where: { assignedToId: user.id, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a: any) => a.attachment.refId))];
    where = { OR: [{ projectEngineerId: user.id }, { assignedOperatorId: user.id }, ...(ids.length ? [{ id: { in: ids } }] : [])] };
  }
  return where;
}'''
assert old in src; src = src.replace(old, new, 1)

# ── 3. GET handler: RBAC + jobcard row-scope ──
old = '''    if (a === "attachments" && b && b !== "file" && c) return listAttachments(user, b, num(c));
    if (a === "attachments" && b === "file" && c) return downloadAttachment(user, num(c), req);
    if (a === "assignments" && !b) return listAssignments(req, user);
    const lister = LISTS[a ?? ""];
    if (!b && lister) return ok(await lister());
    return bad(`Unknown resource: /${path.join("/")}`, 404);'''
new = '''    if (a === "attachments" && b && b !== "file" && c) return listAttachments(user, b, num(c));
    if (a === "attachments" && b === "file" && c) return downloadAttachment(user, num(c), req);
    if (a === "assignments" && !b) return listAssignments(req, user);
    const lister = LISTS[a ?? ""];
    if (!b && lister) {
      // RBAC gate on every list read
      const mod = LIST_MODULE[a] ?? a;
      if (!can(user.role, mod, "read")) return bad(`Your role (${user.role}) cannot read ${mod}`, 403);
      if (a === "jobcards") {
        const where = await scopeJobcardsFor(user);
        const items = await P.jobcard.findMany({
          where, orderBy: { id: "desc" },
          include: { party: true, item: true, operations: { orderBy: { sequence: "asc" } },
            assignedOperator: { select: { id: true, name: true } },
            projectEngineer: { select: { id: true, name: true } } },
        });
        return ok(items);
      }
      return ok(await lister());
    }
    return bad(`Unknown resource: /${path.join("/")}`, 404);'''
assert old in src; src = src.replace(old, new, 1)

# ── 4. POST: expenses create + write gating in createDoc entry ──
old = '''        case "assignments": {
          return createAssignment(body, user);
        }'''
new = '''        case "assignments": {
          return createAssignment(body, user);
        }
        case "expenses": {
          return createExpense(body, user);
        }'''
assert old in src; src = src.replace(old, new, 1)

# ── 5. createDoc: RBAC write gate at fn head ──
old = '''async function createDoc(a: string, body: any, user: any): Promise<Response> {
  const lines = await linesOf(body);
  const partyId = num(body.partyId);
  const date = dateOf(body.date);
'''
new = '''async function createDoc(a: string, body: any, user: any): Promise<Response> {
  const mod = LIST_MODULE[a] ?? a;
  if (!can(user.role, mod, "write")) return bad(`Your role (${user.role}) cannot create ${mod}`, 403);
  const lines = await linesOf(body);
  const partyId = num(body.partyId);
  const date = dateOf(body.date);
'''
assert old in src; src = src.replace(old, new, 1)

# ── 6. dispatch create: new fields + customer guard ──
old = '''    case "dispatch": {
      const ls = lines.filter((l: any) => l.itemId && num(l.qty) > 0).map((l: any) => ({ itemId: num(l.itemId), qty: num(l.qty) }));
      const number = await nextNumber("DC");
      const doc = await P.dispatchChallan.create({ data: { number, date, partyId, salesOrderId: body.salesOrderId ? num(body.salesOrderId) : null, vehicleNo: body.vehicleNo || null, status: "DRAFT", notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "DispatchChallan", doc.id);
      return ok({ id: doc.id });
    }'''
new = '''    case "dispatch": {
      const party = await P.party.findUnique({ where: { id: partyId } });
      if (!party || party.type === "SUPPLIER") return bad("Select a customer for dispatch");
      const ls = lines.filter((l: any) => l.itemId && num(l.qty) > 0).map((l: any) => ({ itemId: num(l.itemId), qty: num(l.qty) }));
      const invoiceId = body.invoiceId ? num(body.invoiceId) : null;
      if (invoiceId) {
        // UTech assertInvoiceCoversDispatch: invoice must exist, be this
        // party's, be live, and shipped qty may never exceed invoiced qty.
        const inv = await P.salesInvoice.findUnique({ where: { id: invoiceId }, include: { lines: true } });
        if (!inv) return bad("Invoice not found");
        if (inv.status === "CANCELLED") return bad("Cannot dispatch against a cancelled invoice");
        if (inv.partyId !== partyId) return bad(`Invoice ${inv.number} belongs to another customer`);
        const invoiced = new Map<number, number>();
        for (const l of inv.lines) invoiced.set(l.itemId, (invoiced.get(l.itemId) ?? 0) + Number(l.qty));
        const prior = await P.dispatchChallan.findMany({ where: { invoiceId, status: { not: "CANCELLED" } }, include: { lines: true } });
        const shipped = new Map<number, number>();
        for (const ch of prior) for (const l of ch.lines) shipped.set(l.itemId, (shipped.get(l.itemId) ?? 0) + Number(l.qty));
        for (const l of ls) {
          const invoicedQty = invoiced.get(l.itemId);
          if (invoicedQty === undefined) return bad(`Item ${l.itemId} is not on invoice ${inv.number} — bill it before dispatching`);
          const already = shipped.get(l.itemId) ?? 0;
          if (l.qty > invoicedQty - already) {
            return bad(`Dispatch exceeds invoice ${inv.number} for item ${l.itemId}: invoiced ${invoicedQty}, already dispatched ${already}, requested ${l.qty}`);
          }
        }
      }
      const number = await nextNumber("DC");
      const doc = await P.dispatchChallan.create({ data: { number, date, partyId, salesOrderId: body.salesOrderId ? num(body.salesOrderId) : null, invoiceId, vehicleNo: body.vehicleNo || null, driverName: body.driverName || null, driverPhone: body.driverPhone || null, ewayBillNo: body.ewayBillNo || null, status: "DRAFT", notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "DispatchChallan", doc.id);
      return ok({ id: doc.id });
    }'''
assert old in src; src = src.replace(old, new, 1)

# ── 7. payments create: allocations (ERPNext Payment Entry) ──
old = '''      const doc = await P.payment.create({ data: { number, date, direction, partyId: invParty, invoiceId, amount: num(body.amount), mode: body.mode || "BANK", reference: body.reference || null, notes: body.notes || null } });
      if (invoiceId) {
        await P.invoicePayment.create({ data: { invoiceId, date, amount: num(body.amount), mode: body.mode || "BANK", reference: body.reference || null } });
        await autoJournalPayment({ number, date, direction, amount: num(body.amount) });
        await recalcInvoiceStatus(invoiceId);
      }
      await audit(user.email, "CREATE", "Payment", doc.id);
      return ok({ id: doc.id });'''
new = '''      const allocations = Array.isArray(body.allocations) ? body.allocations.filter((x: any) => x.invoiceId && num(x.amount) > 0) : [];
      const allocTotal = allocations.reduce((s: number, x: any) => s + num(x.amount), 0);
      const amount = num(body.amount) || allocTotal;
      const doc = await P.payment.create({ data: { number, date, direction, partyId: invParty, invoiceId, amount, mode: body.mode || "BANK", reference: body.reference || null, notes: body.notes || null } });
      if (allocations.length) {
        // ERPNext-style: one receipt, many invoices — each allocation gets its
        // own InvoicePayment row and drives its invoice's status independently.
        for (const al of allocations) {
          const inv = await P.salesInvoice.findUnique({ where: { id: num(al.invoiceId) } });
          if (!inv || inv.status === "CANCELLED") return bad(`Invoice ${al.invoiceId} is not payable`);
          if (inv.partyId !== invParty) return bad(`Invoice ${inv.number} belongs to another party`);
          const paidAlready = Number(inv.amountPaid);
          if (num(al.amount) > Number(inv.total) - paidAlready + 0.01) {
            return bad(`Allocation exceeds outstanding on ${inv.number}: outstanding ${Number(inv.total) - paidAlready}, allocated ${num(al.amount)}`);
          }
          await P.paymentAllocation.create({ data: { paymentId: doc.id, invoiceId: inv.id, amount: num(al.amount) } });
          await P.invoicePayment.create({ data: { invoiceId: inv.id, date, amount: num(al.amount), mode: body.mode || "BANK", reference: body.reference || null } });
          await recalcInvoiceStatus(inv.id);
        }
      } else if (invoiceId) {
        await P.invoicePayment.create({ data: { invoiceId, date, amount, mode: body.mode || "BANK", reference: body.reference || null } });
        await recalcInvoiceStatus(invoiceId);
      }
      if (invoiceId || allocations.length) {
        await autoJournalPayment({ number, date, direction, amount });
      }
      await audit(user.email, "CREATE", "Payment", doc.id);
      return ok({ id: doc.id });'''
assert old in src; src = src.replace(old, new, 1)

# ── 8. dispatch action: guard + deliver/cancel transitions ──
old = '''      case "dispatch/dispatch": {
        const dc = await P.dispatchChallan.findUnique({ where: { id }, include: { lines: true } });
        if (dc.status !== "DRAFT") return bad("Already dispatched", 409);
        const wh = await P.warehouse.findFirst({ where: { code: "WH-MAIN" } });
        for (const l of dc.lines) {
          await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: dateOf(dc.date), refType: "DISPATCH", refId: dc.id, refNo: dc.number, qtyOut: Number(l.qty) });
        }
        await P.dispatchChallan.update({ where: { id }, data: { status: "DISPATCHED" } });
        if (dc.salesOrderId) {
          for (const l of dc.lines) {
            await P.salesOrderLine.updateMany({ where: { salesOrderId: dc.salesOrderId, itemId: l.itemId }, data: { qtyDispatched: { increment: Number(l.qty) } } });
          }
        }
        await audit(user.email, "DISPATCH", "DispatchChallan", id);
        return ok({ id });
      }'''
new = '''      case "dispatch/dispatch": {
        const dc = await P.dispatchChallan.findUnique({ where: { id }, include: { lines: true } });
        if (dc.status !== "DRAFT") return bad("Already dispatched", 409);
        // UTech guard: a challan linked to a sales order may never ship more
        // than the order line carries
        if (dc.salesOrderId) {
          const so = await P.salesOrder.findUnique({ where: { id: dc.salesOrderId }, include: { lines: true } });
          const byItem = new Map<number, number>();
          for (const l of so.lines) byItem.set(l.itemId, Number(l.qty) - Number(l.qtyDispatched));
          for (const l of dc.lines) {
            const remaining = byItem.get(l.itemId) ?? 0;
            if (Number(l.qty) > remaining + 0.001) {
              return bad(`Dispatch exceeds sales order ${so.number} for item ${l.itemId}: remaining ${remaining}, shipping ${Number(l.qty)}`);
            }
          }
        }
        const wh = await P.warehouse.findFirst({ where: { code: "WH-MAIN" } });
        for (const l of dc.lines) {
          await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: dateOf(dc.date), refType: "DISPATCH", refId: dc.id, refNo: dc.number, qtyOut: Number(l.qty) });
        }
        const claim = await P.dispatchChallan.updateMany({ where: { id, status: "DRAFT" }, data: { status: "DISPATCHED" } });
        if (claim.count !== 1) return bad("Dispatch changed before this action completed; refresh and try again", 409);
        if (dc.salesOrderId) {
          for (const l of dc.lines) {
            await P.salesOrderLine.updateMany({ where: { salesOrderId: dc.salesOrderId, itemId: l.itemId }, data: { qtyDispatched: { increment: Number(l.qty) } } });
          }
        }
        await audit(user.email, "DISPATCH", "DispatchChallan", id);
        return ok({ id });
      }
      case "dispatch/deliver": {
        const dc = await P.dispatchChallan.findUnique({ where: { id } });
        if (dc.status !== "DISPATCHED") return bad(`Cannot mark a ${dc.status} challan as delivered`, 409);
        await P.dispatchChallan.update({ where: { id }, data: { status: "DELIVERED", deliveredAt: new Date() } });
        await audit(user.email, "DELIVER", "DispatchChallan", id);
        return ok({ id });
      }
      case "dispatch/cancel": {
        const dc = await P.dispatchChallan.findUnique({ where: { id }, include: { lines: true } });
        if (!["DRAFT", "DISPATCHED"].includes(dc.status)) return bad(`Cannot cancel a ${dc.status} challan`, 409);
        // UTech rule: cancelling gives the goods back — a dispatched challan's
        // quantities must return to stock and leave the sales order whole.
        if (dc.status === "DISPATCHED") {
          const wh = await P.warehouse.findFirst({ where: { code: "WH-MAIN" } });
          for (const l of dc.lines) {
            const qty = Number(l.qty);
            if (qty <= 0) continue;
            await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: new Date(), refType: "DISPATCH_CANCEL", refId: dc.id, refNo: dc.number, qtyIn: qty, notes: `Dispatch ${dc.number} cancelled` });
          }
          if (dc.salesOrderId) {
            for (const l of dc.lines) {
              await P.salesOrderLine.updateMany({ where: { salesOrderId: dc.salesOrderId, itemId: l.itemId }, data: { qtyDispatched: { decrement: Math.min(Number(l.qty), Number(l.qty)) } } });
            }
          }
        }
        await P.dispatchChallan.update({ where: { id }, data: { status: "CANCELLED" } });
        await audit(user.email, "CANCEL", "DispatchChallan", id, { restored: dc.status === "DISPATCHED" ? dc.lines.length : 0 });
        return ok({ id });
      }'''
assert old in src; src = src.replace(old, new, 1)

# ── 9. append createExpense helper ──
src += '''
/* ─────────────── expenses (UTech port) ─────────────── */

const EXPENSE_ACCOUNT: Record<string, string> = {
  Material: "5100", Travel: "5500", Salary: "5200", Utility: "5400",
  Office: "5600", Tax: "5900", Other: "5700",
};
const CASH_ACCOUNT = "1005";

/** UTech expense create + the ERPNext discipline UTech lacked: a balanced GL
 *  journal (Dr expense category account, Cr cash/bank by mode). */
async function createExpense(body: any, user: any): Promise<Response> {
  const description = String(body.description ?? "").trim();
  if (!description) return bad("Description is required");
  const amount = num(body.amount);
  if (amount <= 0) return bad("Amount must be greater than 0");
  const category = ["Material", "Travel", "Salary", "Utility", "Office", "Tax", "Other"].includes(body.category)
    ? body.category : "Other";
  const mode = ["CASH", "BANK", "UPI", "CHEQUE"].includes(body.mode) ? body.mode : "CASH";
  const date = dateOf(body.date);
  const number = await nextNumber("EXP");
  const taxAmount = num(body.taxAmount);

  const expCode = EXPENSE_ACCOUNT[category] ?? "5700";
  const acc = await P.account.findUnique({ where: { code: expCode } });
  const cashAcc = await P.account.findUnique({ where: { code: mode === "CASH" ? CASH_ACCOUNT : "1200" } });
  if (!acc || !cashAcc) return bad("Chart of accounts is missing expense/payment accounts — run the flow seed");

  const e = await P.expense.create({
    data: {
      number, date, category, description, amount, taxAmount,
      paymentMode: mode, partyId: body.partyId ? num(body.partyId) : null,
      reference: body.reference || null, notes: body.notes || null, createdById: user.id,
    },
  });

  // balanced GL posting: Dr expense (+input tax) / Cr cash-or-bank
  const debit = amount + taxAmount;
  await P.journalEntry.create({
    data: {
      number: await nextNumber("JE"),
      date, narration: `Expense ${number} — ${description}`,
      status: "POSTED", totalDebit: debit, totalCredit: debit,
      lines: {
        create: [
          { accountId: acc.id, debit, credit: 0, notes: `${category} expense ${number}` },
          { accountId: cashAcc.id, debit: 0, credit: debit, notes: `${mode} ${number}` },
        ],
      },
    },
  });
  await audit(user.email, "CREATE", "Expense", e.id);
  return ok({ id: e.id }, 201);
}
'''

open(path, "w", encoding="utf-8").write(src)
print("route.ts patched OK")
