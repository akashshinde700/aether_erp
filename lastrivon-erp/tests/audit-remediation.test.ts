import assert from "node:assert/strict";
import { it } from "node:test";
import type { NextRequest } from "next/server";
import { PDFDocument } from "pdf-lib";
import type { SessionUser } from "../src/lib/auth";
import { buildPartyLedgerReceiptRows } from "../src/lib/partyLedger";
import { materialIdentityMatches } from "../src/lib/materialIdentity";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status?: number): void {
  if (status) assert.equal(result.status, status, JSON.stringify(result.body));
  else assert.ok(result.status >= 400, `Expected rejection: ${JSON.stringify(result.body)}`);
  assert.ok(result.body.error, "Expected a useful domain error");
}

it("material identity uses Item ID first and normalized description/UoM only as fallback", () => {
  assert.equal(materialIdentityMatches(
    { itemId: 7, itemDescription: "different text", uom: "KG", lotBatchNo: "lot-a" },
    { itemId: 7, itemDescription: "original text", uom: "NOS", lotBatchNo: "LOT-A" },
  ), true);
  assert.equal(materialIdentityMatches(
    { itemId: 8, itemDescription: "same", uom: "KG" },
    { itemId: 7, itemDescription: "same", uom: "KG" },
  ), false);
  assert.equal(materialIdentityMatches(
    { itemDescription: "  MS   Sheet ", uom: " kg " },
    { itemDescription: "ms sheet", uom: "KG" },
  ), true);
  assert.equal(materialIdentityMatches(
    { itemDescription: "MS Sheet", uom: "KG", lotBatchNo: "A" },
    { itemDescription: "MS Sheet", uom: "KG", lotBatchNo: "B" },
  ), false);
});

it("P0/P1 audit remediations preserve attachment, GRN, production and payment invariants", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const storedNames: string[] = [];
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { updateMaster } = await import("../src/server/api/masters");
    const { runAction } = await import("../src/server/api/actions");
    const { listAttachments, downloadAttachment, uploadAttachments, deleteAttachment } = await import("../src/server/api/attachments");
    const { saveUpload, readStored } = await import("../src/lib/attachments");
    const { currentBalance } = await import("../src/lib/stock");

    const date = new Date("2026-12-18T09:00:00.000Z");
    const passwordHash = "unused";
    const department = await prisma.department.create({ data: { code: "AUDIT", name: "Audit department" } });
    const supplier = await prisma.party.create({ data: { code: "AUD-SUP", name: "Audit Supplier", type: "SUPPLIER" } });
    const customer = await prisma.party.create({ data: { code: "AUD-CUS", name: "Audit Customer", type: "CUSTOMER", stateCode: 27 } });
    const adminRow = await prisma.user.create({ data: { email: "audit-admin@test", name: "Audit Admin", role: "ADMIN", passwordHash } });
    const peRow = await prisma.user.create({ data: { email: "audit-pe@test", name: "Audit PE", role: "PROJECT_ENGINEER", passwordHash } });
    const operatorRow = await prisma.user.create({ data: { email: "audit-op@test", name: "Audit Operator", role: "OPERATOR", departmentId: department.id, passwordHash } });
    const vendorRow = await prisma.user.create({ data: { email: "audit-vendor@test", name: "Audit Vendor", role: "VENDOR", partyId: supplier.id, passwordHash } });
    const asUser = (row: { id: number; email: string; name: string; role: string; departmentId?: number | null; partyId?: number | null }): SessionUser => ({
      id: row.id, email: row.email, name: row.name, role: row.role as SessionUser["role"], departmentId: row.departmentId, partyId: row.partyId,
    });
    const admin = asUser(adminRow);
    const pe = asUser(peRow);
    const operator = asUser(operatorRow);
    const vendor = asUser(vendorRow);
    const unknown = { ...admin, role: "UNKNOWN" } as unknown as SessionUser;

    const raw = await prisma.item.create({ data: { code: "AUD-RAW", name: "Audit raw material", type: "RAW_MATERIAL", purchaseRate: 5 } });
    const finished = await prisma.item.create({ data: { code: "AUD-FG", name: "Audit finished good", type: "FINISHED" } });
    const rm = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material" } });
    const fg = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"],
      ["2110", "GRN Clearing", "LIABILITY"],
    ] as const) await prisma.account.create({ data: { code, name, type } });

    // F01: a real three-page PDF, with page-specific dimensions, is filtered on
    // the server. VENDOR and unknown roles are denied before file access.
    const jobcard = await prisma.jobcard.create({
      data: { number: "JC-AUDIT-1", date, itemDescription: "Audit drawing", qtyOrdered: 1, status: "IN_PROGRESS" },
    });
    const pdf = await PDFDocument.create();
    for (const [index, size] of [200, 300, 400].entries()) {
      const page = pdf.addPage([size, size]);
      page.drawText(`AUDIT PAGE ${index + 1}`, { x: 20, y: size / 2, size: 12 });
    }
    const pdfBytes = await pdf.save();
    const stored = await saveUpload("audit-drawing.pdf", "application/pdf", pdfBytes);
    storedNames.push(stored.storedName);
    const firstAttachment = await prisma.attachment.create({
      data: { refType: "JOBCARD", refId: jobcard.id, filename: "audit-drawing.pdf", storedName: stored.storedName, mimeType: "application/pdf", size: pdfBytes.length },
    });
    const otherStored = await saveUpload("other-drawing.pdf", "application/pdf", pdfBytes);
    storedNames.push(otherStored.storedName);
    const otherAttachment = await prisma.attachment.create({
      data: { refType: "JOBCARD", refId: jobcard.id, filename: "other-drawing.pdf", storedName: otherStored.storedName, mimeType: "application/pdf", size: pdfBytes.length },
    });
    await prisma.assignment.create({
      data: { attachmentId: firstAttachment.id, assignedById: admin.id, assignedToId: operator.id, departmentId: department.id, pageNumbers: JSON.stringify([2]) },
    });
    await prisma.assignment.create({
      data: { attachmentId: firstAttachment.id, assignedById: admin.id, assignedToId: pe.id, departmentId: department.id, pageNumbers: JSON.stringify([1]) },
    });
    const request = { nextUrl: new URL("http://test.local/api/attachments/file/1") } as unknown as NextRequest;
    const uploadRequest = { formData: async () => { throw new Error("VENDOR upload reached multipart parsing"); } } as unknown as NextRequest;
    rejected(await call(listAttachments(vendor, "JOBCARD", jobcard.id)), 403);
    rejected(await call(listAttachments(unknown, "JOBCARD", jobcard.id)), 403);
    rejected(await call(downloadAttachment(vendor, firstAttachment.id, request)), 403);
    rejected(await call(uploadAttachments(uploadRequest, vendor, "JOBCARD", jobcard.id)), 403);
    rejected(await call(deleteAttachment(vendor, firstAttachment.id)), 403);
    assert.ok(await readStored(stored.storedName), "denied delete must not remove the file");

    const operatorList = ok(await call(listAttachments(operator, "JOBCARD", jobcard.id)));
    assert.deepEqual(operatorList.map((row: Json) => row.id), [firstAttachment.id]);
    const peList = ok(await call(listAttachments(pe, "JOBCARD", jobcard.id)));
    assert.deepEqual(peList.map((row: Json) => row.id), [firstAttachment.id], "PE metadata is attachment-scoped");
    rejected(await call(downloadAttachment(operator, otherAttachment.id, request)), 403);
    rejected(await call(downloadAttachment(pe, otherAttachment.id, request)), 403);

    const operatorDownload = await downloadAttachment(operator, firstAttachment.id, request);
    assert.equal(operatorDownload.status, 200);
    assert.match(operatorDownload.headers.get("content-disposition") ?? "", /-pages-2\.pdf/);
    const operatorPdf = await PDFDocument.load(await operatorDownload.arrayBuffer());
    assert.equal(operatorPdf.getPageCount(), 1);
    assert.deepEqual(operatorPdf.getPage(0).getSize(), { width: 300, height: 300 });
    const peDownload = await downloadAttachment(pe, firstAttachment.id, request);
    const pePdf = await PDFDocument.load(await peDownload.arrayBuffer());
    assert.equal(pePdf.getPageCount(), 1);
    assert.deepEqual(pePdf.getPage(0).getSize(), { width: 200, height: 200 });
    const adminDownload = await downloadAttachment(admin, firstAttachment.id, request);
    assert.equal((await PDFDocument.load(await adminDownload.arrayBuffer())).getPageCount(), 3);

    // F04: pending-approval POs and over-receipt are rejected before stock or
    // journals change; new GRN rows retain their explicit PO-line lineage.
    const po = await prisma.purchaseOrder.create({
      data: {
        number: "PO-AUDIT-1", date, partyId: supplier.id, status: "PENDING_APPROVAL",
        lines: { create: { itemId: raw.id, description: "Raw material", qty: 10, rate: 5, gstRate: 0, amount: 50 } },
      },
      include: { lines: true },
    });
    const poLine = po.lines[0];
    rejected(await call(createDoc("grn", {
      partyId: supplier.id, poId: po.id, date, lines: [{ itemId: raw.id, qty: 1, rate: 5 }],
    }, admin)), 409);
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { status: "APPROVED" } });
    const grnResult = ok(await call(createDoc("grn", {
      partyId: supplier.id, poId: po.id, date, lines: [{ itemId: raw.id, qty: 6, rate: 5 }],
    }, admin)));
    const grn = await prisma.gRN.findUniqueOrThrow({ where: { id: Number(grnResult.id) }, include: { lines: true } });
    assert.equal(grn.lines[0].poLineId, poLine.id, "single-line legacy payload is linked unambiguously");
    rejected(await call(createDoc("grn", {
      partyId: supplier.id, poId: po.id, date, lines: [{ itemId: raw.id, qty: 5, rate: 5 }],
    }, admin)), 422);
    ok(await call(runAction("grn", grn.id, "accept", undefined, { accepted: { [grn.lines[0].id]: 6 } }, admin)));
    assert.equal(Number((await prisma.purchaseOrderLine.findUniqueOrThrow({ where: { id: poLine.id } })).qtyReceived), 6);
    assert.equal(await currentBalance(raw.id, rm.id, prisma), 6);

    const secondResult = ok(await call(createDoc("grn", {
      partyId: supplier.id, poId: po.id, date, lines: [{ itemId: raw.id, qty: 4, rate: 5, poLineId: poLine.id }],
    }, admin)));
    const second = await prisma.gRN.findUniqueOrThrow({ where: { id: Number(secondResult.id) }, include: { lines: true } });
    // Simulate a legacy/direct-DB bad row to prove accept-time validation rolls
    // back the status claim, stock and PO update as one transaction.
    await prisma.grnLine.update({ where: { id: second.lines[0].id }, data: { qty: 10 } });
    const stockBeforeBadAccept = await currentBalance(raw.id, rm.id, prisma);
    const journalsBeforeBadAccept = await prisma.journalEntry.count();
    rejected(await call(runAction("grn", second.id, "accept", undefined, { accepted: { [second.lines[0].id]: 10 } }, admin)), 422);
    assert.equal((await prisma.gRN.findUniqueOrThrow({ where: { id: second.id } })).status, "PENDING");
    assert.equal(await currentBalance(raw.id, rm.id, prisma), stockBeforeBadAccept);
    assert.equal(await prisma.journalEntry.count(), journalsBeforeBadAccept);
    assert.equal(Number((await prisma.purchaseOrderLine.findUniqueOrThrow({ where: { id: poLine.id } })).qtyReceived), 6);

    const racePo = await prisma.purchaseOrder.create({
      data: {
        number: "PO-AUDIT-RACE", date, partyId: supplier.id, status: "APPROVED",
        lines: { create: { itemId: raw.id, description: "Race material", qty: 10, rate: 5, gstRate: 0, amount: 50 } },
      },
    });
    const raceResults = await Promise.all([6, 6].map((qty) => call(createDoc("grn", {
      partyId: supplier.id, poId: racePo.id, date, lines: [{ itemId: raw.id, qty, rate: 5 }],
    }, admin))));
    assert.equal(raceResults.filter((result) => result.status >= 200 && result.status < 300).length, 1, JSON.stringify(raceResults));
    assert.equal(raceResults.filter((result) => result.status === 409 || result.status === 422).length, 1, JSON.stringify(raceResults));

    // F08: an empty-material batch cannot produce output or post any rows.
    const emptyBatch = await prisma.productionBatch.create({
      data: { number: "PB-AUDIT-EMPTY", date, itemId: finished.id, qtyPlanned: 1, status: "PLANNED", finishedWarehouseId: fg.id },
    });
    const stockBeforeEmpty = await prisma.stockLedger.count();
    const journalsBeforeEmpty = await prisma.journalEntry.count();
    rejected(await call(runAction("production", emptyBatch.id, "complete", undefined, { qtyProduced: 1 }, admin)), 422);
    assert.equal((await prisma.productionBatch.findUniqueOrThrow({ where: { id: emptyBatch.id } })).status, "PLANNED");
    assert.equal(await prisma.stockLedger.count(), stockBeforeEmpty);
    assert.equal(await prisma.journalEntry.count(), journalsBeforeEmpty);

    // F06: one parent receipt split across two invoices is read once per
    // allocation, while the legacy InvoicePayment projection is deduplicated.
    const invoice1 = await prisma.salesInvoice.create({ data: { number: "INV-AUDIT-1", date, partyId: customer.id, status: "ISSUED", subtotal: 60, total: 60 } });
    const invoice2 = await prisma.salesInvoice.create({ data: { number: "INV-AUDIT-2", date, partyId: customer.id, status: "ISSUED", subtotal: 40, total: 40 } });
    const paymentResult = ok(await call(createDoc("payments", {
      partyId: customer.id, direction: "RECEIPT", date, amount: 100, mode: "BANK", reference: "SPLIT-100",
      allocations: [{ invoiceId: invoice1.id, amount: 60 }, { invoiceId: invoice2.id, amount: 40 }],
    }, admin)));
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: Number(paymentResult.id) }, include: { allocations: true } });
    assert.equal(payment.allocations.length, 2);
    const ledgerInvoices = await prisma.salesInvoice.findMany({ where: { id: { in: [invoice1.id, invoice2.id] } }, include: { payments: true } });
    const receipts = await prisma.payment.findMany({
      where: { id: payment.id },
      include: { invoice: { select: { id: true, number: true } }, allocations: { include: { invoice: { select: { id: true, number: true } } } } },
    });
    const ledger = buildPartyLedgerReceiptRows(ledgerInvoices, receipts);
    assert.equal(ledger.rows.length, 2);
    assert.equal(ledger.rows.reduce((sum, row) => sum + row.credit, 0), 100);
    assert.equal(ledger.unappliedCredits, 0);
    assert.equal(await prisma.journalEntry.count({ where: { narration: `Payment ${payment.number} (receipt)` } }), 1);

    // F09: generic master update cannot rewrite dispatch-derived back-order
    // quantities or status; a notes edit resynchronizes from the SO instead.
    const salesOrder = await prisma.salesOrder.create({
      data: {
        number: "SO-AUDIT-1", date, partyId: customer.id, status: "PROCESSING",
        lines: { create: { itemId: finished.id, description: "Finished good", qty: 10, qtyDispatched: 4, rate: 10, gstRate: 0, amount: 100 } },
      },
      include: { lines: true },
    });
    const backOrder = await prisma.backOrder.create({
      data: { salesOrderId: salesOrder.id, itemId: finished.id, description: "Finished good", qtyOrdered: 10, qtyShipped: 4, qtyShort: 6, status: "OPEN" },
    });
    rejected(await call(updateMaster("back-orders", String(backOrder.id), { qtyShipped: 99 }, admin)), 409);
    assert.equal(Number((await prisma.backOrder.findUniqueOrThrow({ where: { id: backOrder.id } })).qtyShipped), 4);
    ok(await call(updateMaster("back-orders", String(backOrder.id), { notes: "Derived notes edit" }, admin)));
    const syncedBackOrder = await prisma.backOrder.findUniqueOrThrow({ where: { id: backOrder.id } });
    assert.equal(Number(syncedBackOrder.qtyOrdered), 10);
    assert.equal(Number(syncedBackOrder.qtyShipped), 4);
    assert.equal(Number(syncedBackOrder.qtyShort), 6);
    assert.equal(syncedBackOrder.notes, "Derived notes edit");
  } finally {
    const { removeStored } = await import("../src/lib/attachments");
    for (const storedName of storedNames) await removeStored(storedName);
    await db.cleanup();
  }
});
