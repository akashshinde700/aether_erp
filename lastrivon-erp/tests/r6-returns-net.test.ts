import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

/*
 * Round 6 · sales returns after line discounts and zero-rated supplies:
 * a returned unit is valued at the invoice line's amount per unit (net of its line discount), the header
 * discount is still apportioned, and a credit note against an export under LUT carries no GST.
 */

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
function ok(result: { status: number; body: Json }): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}

const admin: SessionUser = { id: 1, email: "net-returns@test", name: "Net Returns", role: "ADMIN" };

it("sales returns: net of line discount, header discount apportioned, zero-rated export without GST", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"],
      ["2100", "Creditors", "LIABILITY"], ["2110", "GRN Clearing", "LIABILITY"],
      ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"], ["2230", "Output IGST", "LIABILITY"],
      ["4100", "Sales", "INCOME"], ["5100", "COGS", "EXPENSE"], ["5790", "Round Off", "INCOME"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.user.create({ data: { id: 1, email: admin.email, name: admin.name, role: "ADMIN", passwordHash: "x" } });
    await prisma.company.create({ data: { name: "Net Return Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const local = await prisma.party.create({ data: { code: "NR-LOC", name: "Local Buyer", type: "CUSTOMER", stateCode: 27 } });
    const exporter = await prisma.party.create({ data: { code: "NR-EXP", name: "Overseas Buyer", type: "CUSTOMER", gstRegType: "OVERSEAS" } });
    const item = await prisma.item.create({ data: { code: "NR-FG", name: "Net return good", type: "FINISHED", gstRate: 18, saleRate: 100 } });
    const fg = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
    await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    await prisma.stockLedger.create({
      data: { itemId: item.id, warehouseId: fg.id, date: new Date("2020-01-01T00:00:00.000Z"), refType: "OPENING", refId: 1, refNo: "OPEN", qtyIn: 100, balance: 100 },
    });
    const date = new Date("2026-12-18T09:00:00.000Z");

    async function issueAndShip(partyId: number, body: Json) {
      const inv = ok(await call(createDoc("invoices", { partyId, date, dueDate: date, ...body }, admin)));
      ok(await call(runAction("invoices", Number(inv.id), "issue", undefined, {}, admin)));
      const dc = ok(await call(createDoc("dispatch", { partyId, invoiceId: Number(inv.id), date, lines: [{ itemId: item.id, qty: 10 }] }, admin)));
      ok(await call(runAction("dispatch", Number(dc.id), "dispatch", undefined, {}, admin)));
      return {
        invoice: await prisma.salesInvoice.findUniqueOrThrow({ where: { id: Number(inv.id) }, include: { lines: true } }),
        dispatch: await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: Number(dc.id) }, include: { lines: true } }),
      };
    }

    // 10 × ₹100 at 10 % line discount = ₹900, header discount ₹90 → taxable ₹810, CGST + SGST 9 % each.
    const a = await issueAndShip(local.id, { discount: 90, lines: [{ itemId: item.id, description: "Good", qty: 10, rate: 100, discountPct: 10, gstRate: 18 }] });
    assert.equal(Number(a.invoice.lines[0].amount), 900);
    const ret = ok(await call(createDoc("sales-returns", {
      invoiceId: a.invoice.id, date, reason: "Damaged",
      lines: [{ invoiceLineId: a.invoice.lines[0].id, dispatchLineId: a.dispatch.lines[0].id, itemId: item.id, qty: 4 }],
    }, admin)));
    const r = await prisma.salesReturn.findUniqueOrThrow({ where: { id: Number(ret.id) }, include: { lines: true } });
    assert.equal(Number(r.lines[0].rate), 90, "net unit rate after the 10 % line discount");
    assert.equal(Number(r.subtotal), 360);
    assert.equal(Number(r.discount), 36, "40 % of the header discount");
    assert.equal(Number(r.cgst), 29.16);
    assert.equal(Number(r.sgst), 29.16);
    assert.equal(Number(r.total), 382.32);

    // Returning the rest equals the invoice exactly.
    const rest = ok(await call(createDoc("sales-returns", {
      invoiceId: a.invoice.id, date, reason: "Rest",
      lines: [{ invoiceLineId: a.invoice.lines[0].id, dispatchLineId: a.dispatch.lines[0].id, itemId: item.id, qty: 6 }],
    }, admin)));
    const r2 = await prisma.salesReturn.findUniqueOrThrow({ where: { id: Number(rest.id) } });
    assert.equal(Number(r.subtotal) + Number(r2.subtotal), 900);
    assert.equal(Number(r.total) + Number(r2.total), Number(a.invoice.total));

    // Export under LUT: the invoice is zero-rated, so the credit note has no GST either.
    const b = await issueAndShip(exporter.id, {
      supplyType: "EXPWOP", lutNumber: "AD270000000001X",
      lines: [{ itemId: item.id, description: "Export good", qty: 10, rate: 100, gstRate: 18 }],
    });
    assert.equal(Number(b.invoice.cgst) + Number(b.invoice.sgst) + Number(b.invoice.igst), 0, "zero-rated invoice");
    const exp = ok(await call(createDoc("sales-returns", {
      invoiceId: b.invoice.id, date, reason: "Export return",
      lines: [{ invoiceLineId: b.invoice.lines[0].id, dispatchLineId: b.dispatch.lines[0].id, itemId: item.id, qty: 2 }],
    }, admin)));
    const e = await prisma.salesReturn.findUniqueOrThrow({ where: { id: Number(exp.id) }, include: { lines: true } });
    assert.equal(Number(e.lines[0].gstRate), 0);
    assert.equal(Number(e.cgst) + Number(e.sgst) + Number(e.igst), 0);
    assert.equal(Number(e.total), 200);
  } finally {
    await db.cleanup();
  }
});
