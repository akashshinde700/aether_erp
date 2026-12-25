import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Round 3 · C4 salesDocsUi: the sales document detail pages' pure rules (stepper models, action
// flags), their data loaders against a migrated database, and the server-safe kit components.
// Page render and click-through are covered by the C10 browser render.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
async function call(promise: Promise<Response | null>): Promise<{ status: number; body: Json }> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}

const admin: SessionUser = { id: 1, email: "docs-admin@test", name: "Docs Admin", role: "ADMIN" };
const staff: SessionUser = { id: 2, email: "docs-staff@test", name: "Docs Staff", role: "STAFF" };
const engineer: SessionUser = { id: 3, email: "docs-pe@test", name: "Docs Engineer", role: "PROJECT_ENGINEER" };
const TODAY = "2026-12-20";
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

// One migrated database for the file: the app modules bind @/lib/db's client when first imported.
let db: TestDb;
before(async () => { db = await setupPrismaTestDb(); });
after(async () => { await db?.cleanup(); });

it("sales docs UI: stepper models, action rules and the kit components", async () => {
  {
    const steps = await import("../src/app/(dashboard)/sales-orders/[id]/_kit/steps");
    const { quotationActionFlags, approvalDateBounds, shiftedValidity } = await import("../src/app/(dashboard)/quotations/[id]/data");
    const { salesOrderActionFlags } = await import("../src/app/(dashboard)/sales-orders/[id]/data");
    const { invoiceActionFlags } = await import("../src/app/(dashboard)/invoices/[id]/data");
    const { dispatchActionFlags, DISPATCH_INVOICED_MESSAGE } = await import("../src/app/(dashboard)/dispatch/[id]/data");

    // ── steppers ──
    const qDraft = steps.quotationStepper({ status: "DRAFT", displayStatus: "DRAFT", requireApproval: false });
    assert.deepEqual(qDraft.steps.map((s) => s.key), ["DRAFT", "SENT", "CONVERTED"]);
    assert.equal(qDraft.reached, 0);
    const qGate = steps.quotationStepper({ status: "SENT", displayStatus: "SENT", requireApproval: true });
    assert.deepEqual(qGate.steps.map((s) => s.key), ["DRAFT", "SENT", "APPROVED", "CONVERTED"]);
    assert.equal(qGate.reached, 1);
    const qRejected = steps.quotationStepper({ status: "REJECTED", displayStatus: "REJECTED", requireApproval: false, rejectReason: "Price too high" });
    assert.equal(qRejected.terminal?.label, "Rejected");
    assert.equal(qRejected.terminal?.note, "Price too high");
    const qSuperseded = steps.quotationStepper({ status: "SUPERSEDED", displayStatus: "SUPERSEDED", requireApproval: false, supersededByNumber: "QT-26-00001-R1" });
    assert.match(qSuperseded.terminal?.note ?? "", /QT-26-00001-R1/);
    const qExpired = steps.quotationStepper({ status: "SENT", displayStatus: "EXPIRED", requireApproval: false, validTillText: "10 Dec 2026" });
    assert.equal(qExpired.terminal?.label, "Expired");
    assert.equal(steps.quotationStepper({ status: "CONVERTED", displayStatus: "CONVERTED", requireApproval: false }).reached, 2);

    assert.equal(steps.salesOrderStepper({ status: "PROCESSING" }).reached, 2);
    assert.equal(steps.salesOrderStepper({ status: "CANCELLED" }).terminal?.label, "Cancelled");
    assert.match(steps.salesOrderStepper({ status: "COMPLETED", closedAt: day(TODAY), closedText: "20 Dec 2026" }).note ?? "", /short-closed on 20 Dec 2026/);

    assert.equal(steps.invoiceStepper({ status: "ISSUED", amountPaid: 0 }).reached, 1);
    assert.equal(steps.invoiceStepper({ status: "PAID", amountPaid: 100 }).reached, 3);
    const overdue = steps.invoiceStepper({ status: "OVERDUE", amountPaid: 50 });
    assert.equal(overdue.reached, 2);
    assert.equal(overdue.terminal?.tone, "warning");

    const dcGate = steps.dispatchStepper({ status: "DRAFT", inspection: true, inspected: true });
    assert.deepEqual(dcGate.steps.map((s) => s.key), ["DRAFT", "INSPECTED", "DISPATCHED", "DELIVERED"]);
    assert.equal(dcGate.reached, 1);
    assert.deepEqual(steps.dispatchStepper({ status: "DELIVERED", inspection: false, inspected: false }).steps.map((s) => s.key), ["DRAFT", "DISPATCHED", "DELIVERED"]);
    assert.equal(steps.dispatchStepper({ status: "DELIVERED", inspection: false, inspected: false }).reached, 2);

    // ── quotation action rules ──
    const qBase = { status: "DRAFT", displayStatus: "DRAFT", requireApproval: false, canWrite: true, canConvert: true, canProforma: true, partyActive: true, lineCount: 1, linesWithoutItem: 0 };
    const draft = quotationActionFlags(qBase);
    assert.equal(draft.edit, true);
    assert.equal(draft.send, true);
    assert.equal(draft.approve, false);
    assert.equal(draft.revise, false, "a draft is edited, not revised");
    assert.equal(draft.convert, true, "approval control off: a draft converts as before");
    assert.equal(draft.convertBlocked, null);
    const gatedDraft = quotationActionFlags({ ...qBase, requireApproval: true });
    assert.equal(gatedDraft.convert, false);
    assert.match(gatedDraft.convertBlocked ?? "", /record the customer's approval/);
    const sent = quotationActionFlags({ ...qBase, status: "SENT", displayStatus: "SENT" });
    assert.equal(sent.convert, true);
    assert.equal(sent.approve, true);
    assert.equal(sent.revise, true);
    assert.equal(sent.edit, false);
    const gated = quotationActionFlags({ ...qBase, status: "SENT", displayStatus: "SENT", requireApproval: true });
    assert.equal(gated.convert, false);
    assert.match(gated.convertBlocked ?? "", /approval/);
    assert.equal(quotationActionFlags({ ...qBase, status: "APPROVED", displayStatus: "APPROVED", requireApproval: true }).convert, true);
    const expired = quotationActionFlags({ ...qBase, status: "SENT", displayStatus: "EXPIRED", validTillText: "10 Dec 2026" });
    assert.equal(expired.convert, false);
    assert.match(expired.convertBlocked ?? "", /expired on 10 Dec 2026/);
    assert.match(quotationActionFlags({ ...qBase, status: "SENT", displayStatus: "SENT", linesWithoutItem: 1 }).convertBlocked ?? "", /no item linked/);
    assert.match(quotationActionFlags({ ...qBase, status: "SENT", displayStatus: "SENT", partyActive: false }).convertBlocked ?? "", /inactive/);
    const readOnly = quotationActionFlags({ ...qBase, status: "SENT", displayStatus: "SENT", canWrite: false, canConvert: false, canProforma: false });
    assert.deepEqual(readOnly, { edit: false, send: false, approve: false, reject: false, revise: false, convert: false, convertBlocked: null, proforma: false });
    assert.equal(quotationActionFlags({ ...qBase, status: "SUPERSEDED", displayStatus: "SUPERSEDED" }).proforma, false);

    assert.deepEqual(approvalDateBounds({ date: day("2026-12-01"), validTill: day("2026-12-10") }, TODAY), { min: "2026-12-01", max: "2026-12-10", defaultValue: "2026-12-10" });
    assert.deepEqual(approvalDateBounds({ date: day("2026-12-01"), validTill: day("2026-12-31") }, TODAY), { min: "2026-12-01", max: TODAY, defaultValue: TODAY });
    assert.equal(shiftedValidity({ date: day("2026-12-01"), validTill: day("2026-12-16") }, TODAY), "2027-01-04");
    assert.equal(shiftedValidity({ date: day("2026-12-01"), validTill: null }, TODAY), "");

    // ── quotation editor: changing a line's item ──
    const { lineForPickedItem } = await import("../src/app/(dashboard)/quotations/[id]/editorLine");
    const gearbox = { id: 1, code: "GB", name: "Gearbox", saleRate: 100, gstRate: 18 };
    const coupling = { id: 2, code: "CP", name: "Coupling", saleRate: 40, gstRate: 12 };
    const stored = { itemId: "1", description: "Gearbox", qty: "10", rate: "100", gstRate: "18" };
    assert.deepEqual(lineForPickedItem(stored, gearbox, coupling, "2"), { itemId: "2", description: "Coupling", qty: "10", rate: "40", gstRate: "" },
      "the old item's name, rate and stored GST % follow the new item (GST from its HSN)");
    assert.deepEqual(lineForPickedItem({ ...stored, description: "Gearbox, painted blue", rate: "95", gstRate: "5" }, gearbox, coupling, "2"),
      { itemId: "2", description: "Gearbox, painted blue", qty: "10", rate: "95", gstRate: "" }, "typed text and a negotiated rate stay");
    assert.deepEqual(lineForPickedItem({ itemId: "", description: "", qty: "1", rate: "", gstRate: "" }, undefined, coupling, "2"),
      { itemId: "2", description: "Coupling", qty: "1", rate: "40", gstRate: "" });
    assert.deepEqual(lineForPickedItem(stored, gearbox, undefined, ""), { ...stored, itemId: "" }, "unlinked to free text: the line keeps its text, rate and GST %");
    assert.deepEqual(lineForPickedItem(stored, gearbox, { ...coupling, saleRate: null }, "2"), { ...stored, itemId: "2", description: "Coupling", rate: "", gstRate: "" },
      "the old item's rate never prices an item without a sale rate");
    assert.equal(lineForPickedItem(stored, gearbox, gearbox, "1"), stored);

    // ── sales order action rules ──
    const soBase = {
      status: "CONFIRMED", closed: false, canWrite: true, canInvoice: true, canDispatch: true, canDeliveryChallan: true,
      canProforma: true, canAdvance: true, canProject: true, pendingGoodsQty: 6, uninvoicedQty: 10, hasProject: false, draftDispatchNumber: null,
    };
    const confirmed = salesOrderActionFlags(soBase);
    assert.equal(confirmed.process, true);
    assert.equal(confirmed.confirm, false);
    assert.equal(confirmed.createInvoice, true);
    assert.equal(confirmed.createDispatch, true);
    assert.equal(confirmed.deliveryChallan, true);
    assert.equal(confirmed.close, true);
    assert.equal(confirmed.project, true);
    const withDraft = salesOrderActionFlags({ ...soBase, draftDispatchNumber: "DC-26-00009" });
    assert.equal(withDraft.close, false);
    assert.match(withDraft.closeBlocked ?? "", /DC-26-00009 is still a draft/);
    assert.equal(salesOrderActionFlags({ ...soBase, status: "DRAFT" }).confirm, true);
    assert.equal(salesOrderActionFlags({ ...soBase, status: "DRAFT" }).createInvoice, false);
    const dispatched = salesOrderActionFlags({ ...soBase, status: "DISPATCHED", pendingGoodsQty: 0, uninvoicedQty: 4 });
    assert.equal(dispatched.createInvoice, true, "a dispatched order with goods still to bill keeps Create Invoice");
    assert.equal(dispatched.createDispatch, false);
    assert.equal(salesOrderActionFlags({ ...soBase, status: "DISPATCHED", pendingGoodsQty: 0, uninvoicedQty: 0 }).createInvoice, false);
    // A short-closed order ships nothing more but stays billable for what was dispatched (the close
    // dialog's promise, invoices/new's closed-order prefill and salesFlow assertClosedOrderBillable).
    const closed = salesOrderActionFlags({ ...soBase, status: "COMPLETED", closed: true, pendingGoodsQty: 0, uninvoicedQty: 4 });
    assert.equal(closed.createInvoice, true, "dispatched but unbilled goods of a closed order can still be invoiced");
    assert.equal(closed.createDispatch || closed.close || closed.proforma || closed.project || closed.deliveryChallan, false);
    assert.equal(salesOrderActionFlags({ ...soBase, status: "COMPLETED", closed: true, pendingGoodsQty: 0, uninvoicedQty: 0 }).createInvoice, false);
    assert.equal(salesOrderActionFlags({ ...soBase, status: "COMPLETED", closed: true, pendingGoodsQty: 0, uninvoicedQty: 4, canInvoice: false }).createInvoice, false);
    assert.equal(salesOrderActionFlags({ ...soBase, status: "CANCELLED", uninvoicedQty: 4 }).createInvoice, false);
    assert.equal(salesOrderActionFlags({ ...soBase, hasProject: true }).project, false);

    // ── invoice action rules ──
    const invBase = {
      status: "ISSUED", effectiveStatus: "ISSUED", outstanding: 1180, billedFromDispatch: false, dispatchableQty: 6,
      hasOpenAdvance: true, canDispatch: true, canAdvance: true, canTds: true,
    };
    assert.deepEqual(invoiceActionFlags(invBase), { createDispatch: true, applyAdvance: true, recordTds: true });
    assert.equal(invoiceActionFlags({ ...invBase, dispatchableQty: 0 }).createDispatch, false);
    assert.equal(invoiceActionFlags({ ...invBase, billedFromDispatch: true }).createDispatch, false);
    assert.equal(invoiceActionFlags({ ...invBase, status: "DRAFT", effectiveStatus: "DRAFT" }).createDispatch, false);
    assert.equal(invoiceActionFlags({ ...invBase, status: "PAID", effectiveStatus: "PAID", outstanding: 0 }).applyAdvance, false);
    assert.equal(invoiceActionFlags({ ...invBase, status: "PAID", effectiveStatus: "PAID", outstanding: 0 }).recordTds, false);
    assert.equal(invoiceActionFlags({ ...invBase, effectiveStatus: "OVERDUE" }).recordTds, true);
    assert.equal(invoiceActionFlags({ ...invBase, canTds: false }).recordTds, false);

    // ── dispatch action rules ──
    const dcBase = {
      status: "DRAFT", canWrite: true, canInvoice: true, canSignOff: true, inspectionRequired: true, inspectionApplies: true,
      pendingQcNumber: "QC-26-00003", inspectionRecorded: false, invoiced: false, billableLines: 0, billingBlocked: null,
    };
    const waiting = dispatchActionFlags(dcBase);
    assert.equal(waiting.dispatch, true);
    assert.match(waiting.dispatchBlocked ?? "", /QC-26-00003 is not recorded yet/);
    assert.equal(waiting.inspect, true);
    assert.equal(waiting.cancel, true);
    assert.equal(dispatchActionFlags({ ...dcBase, canSignOff: false }).inspect, false);
    assert.equal(dispatchActionFlags({ ...dcBase, inspectionRecorded: true, pendingQcNumber: null }).dispatchBlocked, null);
    assert.equal(dispatchActionFlags({ ...dcBase, inspectionRequired: false, pendingQcNumber: null, inspectionApplies: false }).inspect, false);
    const shippedBilled = dispatchActionFlags({ ...dcBase, status: "DISPATCHED", invoiced: true, billableLines: 1 });
    assert.equal(shippedBilled.deliver, true);
    assert.equal(shippedBilled.cancel, false);
    assert.equal(shippedBilled.cancelBlocked, DISPATCH_INVOICED_MESSAGE);
    assert.equal(shippedBilled.createInvoice, true);
    assert.equal(dispatchActionFlags({ ...dcBase, status: "DELIVERED", billableLines: 1, billingBlocked: "blocked" }).createInvoice, false);
    assert.equal(dispatchActionFlags({ ...dcBase, status: "DELIVERED", billableLines: 1, canInvoice: false }).createInvoice, false);

    // ── kit components (server-safe) ──
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { DocStepper } = await import("../src/app/(dashboard)/sales-orders/[id]/_kit/DocStepper");
    const { CreditPanel } = await import("../src/app/(dashboard)/sales-orders/[id]/_kit/CreditPanel");
    const stepperHtml = renderToStaticMarkup(React.createElement(DocStepper, { model: steps.salesOrderStepper({ status: "PROCESSING" }), label: "Sales order progress" }));
    assert.match(stepperHtml, /data-testid="doc-stepper"/);
    assert.match(stepperHtml, /aria-current="step"[^>]*>.*Processing/);
    assert.doesNotMatch(stepperHtml, /<span[^>]*ring-/, "the stepper never renders ringed span chips (the e2e status badge fallback)");
    assert.doesNotMatch(stepperHtml, />Status</);
    const credit = { limit: 1000, unlimited: false, receivable: 300, openOrderValue: 200, exposure: 500, orderTotal: 1180, projected: 1680, available: 500, over: true, excess: 680 };
    const panelHtml = renderToStaticMarkup(React.createElement(CreditPanel, { credit, docLabel: "This order", pending: true, canOverride: true, override: null }));
    assert.match(panelHtml, /data-testid="credit-panel"/);
    assert.match(panelHtml, /This order/);
    const overriddenHtml = renderToStaticMarkup(React.createElement(CreditPanel, {
      credit, docLabel: "Still to invoice here", pending: false, canOverride: false,
      override: { reason: "Long-standing customer, cheque in hand", byName: "Docs Admin", at: day(TODAY) },
    }));
    assert.match(overriddenHtml, /credit-override-note/);
    assert.match(overriddenHtml, /cheque in hand/);
  }
});

it("sales docs UI: quotation, sales order, invoice and dispatch page loaders", async () => {
  const { prisma } = db;
  {
    const { loadQuotationView, loadQuotationEditor, revisionChain } = await import("../src/app/(dashboard)/quotations/[id]/data");
    const { loadSalesOrderView } = await import("../src/app/(dashboard)/sales-orders/[id]/data");
    const { loadInvoiceLinks } = await import("../src/app/(dashboard)/invoices/[id]/data");
    const { loadDispatchView, DISPATCH_INVOICED_MESSAGE } = await import("../src/app/(dashboard)/dispatch/[id]/data");
    const { runAction } = await import("../src/server/api/actions");

    // Fictional data only.
    await prisma.company.create({ data: { name: "Docs Test Works", gstin: "27AAAAA0000A1Z5", stateCode: 27, requireDispatchInspection: true } });
    for (const u of [admin, staff, engineer]) {
      await prisma.user.create({ data: { id: u.id, email: u.email, name: u.name, role: u.role, passwordHash: "x" } });
    }
    const party = await prisma.party.create({ data: { code: "C-DOCS", name: "Docs Customer Pvt Ltd", type: "CUSTOMER", stateCode: 27, creditLimit: 1000 } });
    const fg = await prisma.item.create({ data: { code: "DOC-FG", name: "Docs gearbox", type: "FINISHED", gstRate: 18, saleRate: 100 } });

    // ── quotation revision chain + credit ──
    const q0 = await prisma.quotation.create({
      data: { number: "QT-26-00001", date: day("2026-12-01"), validTill: day("2026-12-15"), partyId: party.id, status: "SUPERSEDED", subtotal: 1000, cgst: 90, sgst: 90, total: 1180, createdById: admin.id,
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox", qty: 10, rate: 100, gstRate: 18, amount: 1000 }] } },
    });
    const q1 = await prisma.quotation.create({
      data: { number: "QT-26-00001-R1", revisionNo: 1, supersedesId: q0.id, date: day("2026-12-18"), validTill: day("2027-01-02"), partyId: party.id, status: "SENT", sentAt: day("2026-12-18"),
        subtotal: 1000, cgst: 90, sgst: 90, total: 1180, salespersonId: staff.id, createdById: staff.id,
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox", qty: 10, rate: 100, gstRate: 18, amount: 1000 }] } },
    });
    const chain = await revisionChain(prisma, q0.id, TODAY);
    assert.deepEqual(chain.map((r) => [r.number, r.current]), [["QT-26-00001", true], ["QT-26-00001-R1", false]]);
    const qv = await loadQuotationView(q1.id, admin, prisma, TODAY);
    assert.ok(qv);
    assert.deepEqual(qv.chain.map((r) => r.number), ["QT-26-00001", "QT-26-00001-R1"]);
    assert.equal(qv.displayStatus, "SENT");
    assert.equal(qv.flags.convert, true);
    assert.equal(qv.flags.approve, true);
    assert.equal(qv.flags.edit, false);
    assert.equal(qv.createdByName, staff.name);
    assert.ok(qv.credit?.over, "1 180 against a 1 000 limit is over");
    assert.equal(qv.canOverride, true, "ADMIN holds CREDIT_OVERRIDE implicitly");
    assert.deepEqual(qv.approvalBounds, { min: "2026-12-18", max: TODAY, defaultValue: TODAY });
    const qvStaff = await loadQuotationView(q1.id, staff, prisma, TODAY);
    assert.equal(qvStaff?.canOverride, false, "STAFF needs an explicit CREDIT_OVERRIDE grant");
    const qvEngineer = await loadQuotationView(q1.id, engineer, prisma, TODAY);
    assert.equal(qvEngineer?.flags.convert, false, "converting needs sales-orders write");
    assert.equal(qvEngineer?.flags.convertBlocked, null);
    const qvLate = await loadQuotationView(q1.id, admin, prisma, "2027-01-10");
    assert.equal(qvLate?.displayStatus, "EXPIRED");
    assert.match(qvLate?.flags.convertBlocked ?? "", /expired/);
    const editor = await loadQuotationEditor(q1.id, prisma);
    assert.ok(editor);
    assert.equal(editor.initial.lines.length, 1);
    assert.equal(editor.initial.lines[0].qty, "10");
    assert.equal(await loadQuotationView(999_999, admin, prisma, TODAY), null);

    // ── sales order: fulfilment, credit, advances, projects, draft-dispatch close guard ──
    const so = await prisma.salesOrder.create({
      data: { number: "SO-26-00001", date: day("2026-12-19"), partyId: party.id, status: "CONFIRMED", quotationId: q1.id, customerPoNo: "PO-DOCS-77", customerPoDate: day("2026-12-19"),
        deliveryDate: day("2026-12-10"), salespersonId: staff.id, subtotal: 1000, cgst: 90, sgst: 90, total: 1180,
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox", qty: 10, rate: 100, gstRate: 18, amount: 1000, qtyDispatched: 4 }] } },
      include: { lines: true },
    });
    const soLine = so.lines[0];
    const dc1 = await prisma.dispatchChallan.create({
      data: { number: "DC-26-00001", date: day("2026-12-19"), partyId: party.id, salesOrderId: so.id, status: "DISPATCHED",
        lines: { create: [{ itemId: fg.id, qty: 4, salesOrderLineId: soLine.id }] } },
      include: { lines: true },
    });
    const dc2 = await prisma.dispatchChallan.create({
      data: { number: "DC-26-00002", date: day("2026-12-20"), partyId: party.id, salesOrderId: so.id, status: "DRAFT",
        lines: { create: [{ itemId: fg.id, qty: 2, salesOrderLineId: soLine.id }] } },
    });
    const advance = await prisma.partyAdvance.create({
      data: { number: "ADV-26-00001", date: day("2026-12-19"), partyId: party.id, direction: "RECEIVED", accountCode: "1200", amount: 500, adjustedAmount: 100, salesOrderId: so.id, status: "PARTIALLY_ADJUSTED" },
    });
    await prisma.partyAdvance.create({
      data: { number: "ADV-26-00002", date: day("2026-12-19"), partyId: party.id, direction: "RECEIVED", accountCode: "1200", amount: 50, salesOrderId: so.id, status: "CANCELLED" },
    });

    const sov = await loadSalesOrderView(so.id, admin, prisma, TODAY);
    assert.ok(sov);
    assert.equal(sov.o.customerPoNo, "PO-DOCS-77");
    assert.equal(sov.o.salesperson?.name, staff.name);
    assert.equal(sov.deliveryOverdue, true);
    assert.equal(sov.pendingGoodsQty, 6);
    assert.equal(sov.draftDispatch?.number, dc2.number);
    assert.equal(sov.flags.close, false);
    assert.match(sov.flags.closeBlocked ?? "", /DC-26-00002/);
    assert.equal(sov.flags.process, true);
    assert.equal(sov.flags.createInvoice, true);
    assert.equal(sov.flags.createDispatch, true);
    assert.equal(sov.flags.project, true);
    assert.equal(sov.creditBasis, "OPEN_VALUE");
    assert.equal(sov.credit?.orderTotal, 1180, "nothing invoiced yet: the whole order is still to bill");
    assert.equal(sov.canOverride, false, "only a draft order's confirm can be overridden");
    assert.deepEqual(sov.advances.map((a) => [a.number, a.amount, a.balance]), [[advance.number, 500, 400]]);
    const fl = sov.fulfilment?.lines[0];
    assert.equal(fl?.ordered, 10);
    assert.equal(fl?.onDrafts, 2);
    const sovEngineer = await loadSalesOrderView(so.id, engineer, prisma, TODAY);
    assert.equal(sovEngineer?.flags.createInvoice, false);
    assert.equal(sovEngineer?.flags.process, false);
    assert.equal(sovEngineer?.flags.close || sovEngineer?.flags.closeBlocked !== null, false);
    await prisma.project.create({ data: { code: "PRJ-DOCS", name: "Docs gearbox install", salesOrderId: so.id } });
    const sovProject = await loadSalesOrderView(so.id, admin, prisma, TODAY);
    assert.equal(sovProject?.flags.project, false, "one live project per order");
    assert.deepEqual(sovProject?.o.projects.map((p) => p.code), ["PRJ-DOCS"]);

    // ── invoice: dispatchable qty, proforma, advances, service-call spares, billed-from-dispatch ──
    const inv = await prisma.salesInvoice.create({
      data: { number: "INV-26-00001", date: day("2026-12-19"), dueDate: day("2027-01-18"), partyId: party.id, salesOrderId: so.id, status: "ISSUED",
        subtotal: 1000, cgst: 90, sgst: 90, total: 1180, salespersonId: staff.id, customerPoNo: "PO-DOCS-77",
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox", qty: 10, rate: 100, gstRate: 18, amount: 1000 }] } },
      include: { lines: true },
    });
    await prisma.proformaInvoice.create({ data: { number: "PI-26-00001", date: day("2026-12-18"), partyId: party.id, salesOrderId: so.id, invoiceId: inv.id } });
    await prisma.advanceAdjustment.create({ data: { advanceId: advance.id, date: day("2026-12-19"), invoiceId: inv.id, amount: 100 } });
    await prisma.advanceAdjustment.create({ data: { advanceId: advance.id, date: day("2026-12-19"), invoiceId: inv.id, amount: 30, reversedAt: day("2026-12-20") } });
    const links = await loadInvoiceLinks(inv, admin, prisma);
    assert.equal(links.dispatchableQty, 6, "capped by what the order still has to ship (10 ordered − 4 dispatched)");
    assert.equal(links.flags.createDispatch, true);
    assert.deepEqual(links.proformas.map((p) => p.number), ["PI-26-00001"]);
    assert.deepEqual(links.adjustments.map((a) => [a.advanceNumber, a.amount]), [["ADV-26-00001", 100]]);
    assert.equal(links.adjustedTotal, 100);
    assert.equal(links.flags.applyAdvance, true, "the customer still holds an open RECEIVED advance");
    assert.equal(links.flags.recordTds, true);
    assert.equal(links.billedFrom, null);
    const staffLinks = await loadInvoiceLinks(inv, staff, prisma);
    assert.equal(staffLinks.flags.recordTds, false, "TDS receivable needs tds write");
    const engineerLinks = await loadInvoiceLinks(inv, engineer, prisma);
    assert.equal(engineerLinks.flags.createDispatch, false);
    assert.equal(engineerLinks.proformas.length, 0, "no proforma-invoices read");

    // Every line covered by issued chargeable spares of the service call: no Create dispatch.
    const svcInv = await prisma.salesInvoice.create({
      data: { number: "INV-26-00002", date: day("2026-12-19"), partyId: party.id, status: "ISSUED", subtotal: 300, total: 354,
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox (spare)", qty: 3, rate: 100, gstRate: 18, amount: 300 }] } },
      include: { lines: true },
    });
    const call1 = await prisma.serviceCall.create({ data: { number: "SC-26-00001", partyId: party.id, issue: "Noisy bearing", invoiceId: svcInv.id } });
    await prisma.serviceSparePart.create({ data: { callId: call1.id, itemId: fg.id, qty: 3, isChargeable: true, issuedAt: day("2026-12-19") } });
    const svcLinks = await loadInvoiceLinks(svcInv, admin, prisma);
    assert.equal(svcLinks.serviceCall?.number, "SC-26-00001");
    assert.equal(svcLinks.dispatchableQty, 0);
    assert.equal(svcLinks.flags.createDispatch, false);

    // Billed from a dispatch challan: back-link, challan per line, never dispatched again.
    const fromDc = await prisma.salesInvoice.create({
      data: { number: "INV-26-00003", date: day("2026-12-20"), partyId: party.id, salesOrderId: so.id, status: "DRAFT", dispatchId: dc1.id, subtotal: 400, total: 472,
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox", qty: 4, rate: 100, gstRate: 18, amount: 400, dispatchLineId: dc1.lines[0].id }] } },
      include: { lines: true },
    });
    const dcLinks = await loadInvoiceLinks(fromDc, admin, prisma);
    assert.equal(dcLinks.billedFrom?.number, dc1.number);
    assert.equal(dcLinks.challanByLine.get(dc1.lines[0].id)?.number, dc1.number);
    assert.equal(dcLinks.flags.createDispatch, false);

    // ── dispatch: inspection gate, order lines, cancel guard (same words as the server) ──
    const qc = await prisma.qualityCheck.create({
      data: { number: "QC-26-00001", date: day("2026-12-20"), refType: "DISPATCH", refNo: dc2.number, stage: "PRE_DISPATCH", dispatchId: dc2.id },
    });
    const draftView = await loadDispatchView(dc2.id, admin, prisma);
    assert.ok(draftView);
    assert.equal(draftView.inspection.applies, true);
    assert.equal(draftView.inspection.recorded, false);
    assert.equal(draftView.flags.inspect, true, "ADMIN signs off QC implicitly");
    assert.match(draftView.flags.dispatchBlocked ?? "", new RegExp(`${qc.number} is not recorded yet`));
    assert.equal(draftView.flags.cancel, true);
    assert.equal(draftView.orderLine.get(soLine.id)?.no, 1);
    assert.equal(draftView.billing, null, "a draft challan has no billing position yet");
    const staffDraftView = await loadDispatchView(dc2.id, staff, prisma);
    assert.equal(staffDraftView?.flags.inspect, false, "STAFF needs the QC_SIGNOFF grant");
    assert.equal(staffDraftView?.flags.dispatch, true);

    const shippedView = await loadDispatchView(dc1.id, admin, prisma);
    assert.ok(shippedView);
    assert.deepEqual(shippedView.billedInvoices.map((i) => i.number), [fromDc.number]);
    assert.equal(shippedView.invoiced, true);
    assert.equal(shippedView.flags.cancel, false);
    assert.equal(shippedView.flags.cancelBlocked, DISPATCH_INVOICED_MESSAGE);
    assert.equal(shippedView.flags.deliver, true);
    assert.ok(shippedView.billing, "invoices read: the billing position is shown");
    const refused = await call(runAction("dispatch", dc1.id, "cancel", undefined, {}, admin));
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, DISPATCH_INVOICED_MESSAGE, "the page explains the guard in the server's own words");
    assert.equal(await loadDispatchView(999_999, admin, prisma), null);

    // ── a short-closed order keeps Create Invoice while dispatched goods are unbilled ──
    const closedSo = await prisma.salesOrder.create({
      data: { number: "SO-26-00002", date: day("2026-12-19"), partyId: party.id, status: "COMPLETED", closedAt: day(TODAY), closeReason: "Customer dropped the rest",
        subtotal: 1000, cgst: 90, sgst: 90, total: 1180,
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox", qty: 10, rate: 100, gstRate: 18, amount: 1000, qtyDispatched: 4 }] } },
    });
    const billClosed = (number: string, status: "DRAFT" | "ISSUED" | "CANCELLED", qty: number) => prisma.salesInvoice.create({
      data: { number, date: day(TODAY), partyId: party.id, salesOrderId: closedSo.id, status, subtotal: qty * 100, total: qty * 118,
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox", qty, rate: 100, gstRate: 18, amount: qty * 100 }] } },
    });
    await billClosed("INV-26-00004", "CANCELLED", 4);
    await billClosed("INV-26-00005", "DRAFT", 1);
    const closedView = await loadSalesOrderView(closedSo.id, admin, prisma, TODAY);
    assert.equal(closedView?.flags.createInvoice, true, "4 dispatched − 1 on a draft invoice (the cancelled one does not count) leaves 3 to bill");
    assert.equal(closedView?.flags.close, false);
    assert.equal(closedView?.flags.createDispatch, false);
    assert.equal(closedView?.creditBasis, "NONE");
    await billClosed("INV-26-00006", "ISSUED", 3);
    const billedClosedView = await loadSalesOrderView(closedSo.id, admin, prisma, TODAY);
    assert.equal(billedClosedView?.flags.createInvoice, false, "everything dispatched is billed: nothing left on a closed order");

    // A dispatched order whose remaining quantity sits on a draft invoice offers no second invoice.
    const shippedSo = await prisma.salesOrder.create({
      data: { number: "SO-26-00003", date: day("2026-12-19"), partyId: party.id, status: "DISPATCHED", subtotal: 500, cgst: 45, sgst: 45, total: 590,
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox", qty: 5, rate: 100, gstRate: 18, amount: 500, qtyDispatched: 5 }] } },
    });
    const shippedView2 = await loadSalesOrderView(shippedSo.id, admin, prisma, TODAY);
    assert.equal(shippedView2?.flags.createInvoice, true);
    await prisma.salesInvoice.create({
      data: { number: "INV-26-00007", date: day(TODAY), partyId: party.id, salesOrderId: shippedSo.id, status: "DRAFT", subtotal: 500, total: 590,
        lines: { create: [{ itemId: fg.id, description: "Docs gearbox", qty: 5, rate: 100, gstRate: 18, amount: 500 }] } },
    });
    assert.equal((await loadSalesOrderView(shippedSo.id, admin, prisma, TODAY))?.flags.createInvoice, false, "a draft invoice already bills it");
  }
});
