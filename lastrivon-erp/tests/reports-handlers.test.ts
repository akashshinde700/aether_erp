import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const admin: SessionUser = { id: 1, email: "rep-admin@test", name: "Rep Admin", role: "ADMIN" };
const operator: SessionUser = { id: 2, email: "rep-op@test", name: "Rep Operator", role: "OPERATOR" };

async function bodyOf(res: Response): Promise<Json> {
  return res.json();
}

it("GST report handlers net credit notes by tax split, keep unregistered supplies consistent and scope search", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { gstr1, gstr3b, eInvoiceJson, purchaseSuggestions, receivablesAging } = await import("../src/server/api/reports");
    const { searchAll } = await import("../src/server/api/misc");

    await prisma.company.create({ data: { name: "Report Co", gstin: "27AAAAA0000A1Z5", stateCode: 27, addressLine: "Plot 1", city: "Pune", pincode: "411001" } });
    const registered = await prisma.party.create({ data: { code: "R-CUS", name: "Registered Buyer", type: "CUSTOMER", gstin: "27BBBBB0000B1Z6", stateCode: 27 } });
    const unregisteredOtherState = await prisma.party.create({ data: { code: "U-CUS", name: "Unregistered Gujarat", type: "CUSTOMER", stateCode: 24 } });
    const item = await prisma.item.create({
      data: { code: "REP-ITEM", name: "Report item", type: "RAW_MATERIAL", gstRate: 18, purchaseRate: 90, hsnCode: "732690", minStock: 5 },
    });
    const warehouse = await prisma.warehouse.create({ data: { code: "WH-REP", name: "Report warehouse" } });
    const period = "122026";
    const date = new Date(2026, 11, 10);

    // Intra-state registered invoice: 10 × 100 = 1000 + 90 CGST + 90 SGST.
    const inv1 = await prisma.salesInvoice.create({
      data: {
        number: "INV-REP-1", date, partyId: registered.id, status: "ISSUED",
        subtotal: 1000, cgst: 90, sgst: 90, igst: 0, total: 1180,
        lines: { create: [{ itemId: item.id, description: "Report item", qty: 10, rate: 100, gstRate: 18, amount: 1000 }] },
      },
    });
    // Inter-state unregistered invoice: 5 × 100 = 500 + 90 IGST.
    await prisma.salesInvoice.create({
      data: {
        number: "INV-REP-2", date, partyId: unregisteredOtherState.id, status: "ISSUED",
        subtotal: 500, cgst: 0, sgst: 0, igst: 90, total: 590,
        lines: { create: [{ itemId: item.id, description: "Report item", qty: 5, rate: 100, gstRate: 18, amount: 500 }] },
      },
    });
    // A DRAFT invoice must never enter outward returns.
    await prisma.salesInvoice.create({
      data: { number: "INV-REP-DRAFT", date, partyId: registered.id, status: "DRAFT", subtotal: 9999, total: 9999 },
    });

    // Credit note to the registered buyer: 2 × 100 = 200 + 18 CGST + 18 SGST = 236.
    await prisma.creditDebitNote.create({
      data: {
        number: "CN-REP-1", kind: "CREDIT", date, partyId: registered.id, refType: "INVOICE", refId: inv1.id,
        refNo: "INV-REP-1", qty: 2, amount: 236, subtotal: 200, cgst: 18, sgst: 18, igst: 0, status: "POSTED",
      },
    });
    // Credit note to the unregistered inter-state buyer: 1 × 100 = 100 + 18 IGST = 118.
    await prisma.creditDebitNote.create({
      data: {
        number: "CN-REP-2", kind: "CREDIT", date, partyId: unregisteredOtherState.id, refType: "INVOICE",
        qty: 1, amount: 118, subtotal: 100, cgst: 0, sgst: 0, igst: 18, status: "POSTED",
      },
    });
    // Supplier-side note (purchase return) must be excluded from outward returns.
    const supplier = await prisma.party.create({ data: { code: "R-SUP", name: "Report Supplier", type: "SUPPLIER", stateCode: 27 } });
    await prisma.creditDebitNote.create({
      data: {
        number: "CN-REP-SUP", kind: "CREDIT", date, partyId: supplier.id, refType: "PURCHASE_RETURN",
        amount: 590, subtotal: 500, cgst: 45, sgst: 45, status: "POSTED",
      },
    });

    // ── GSTR-3B nets taxable value AND tax, including inter-state B2C ──
    const g3res = await gstr3b(new NextRequest(`http://localhost/api/reports/gstr-3b?period=${period}`), admin);
    assert.equal(g3res.status, 200);
    const g3 = await bodyOf(g3res);
    const osup = g3.worksheet.sup_details.osup_det;
    assert.equal(osup.txval, 1500 - 300, "taxable value nets the credit-note taxable value, not the tax-inclusive amount");
    assert.equal(osup.camt, 90 - 18);
    assert.equal(osup.samt, 90 - 18);
    assert.equal(osup.iamt, 90 - 18);
    assert.equal(g3.creditNoteValue, 236 + 118, "supplier-side notes are excluded");
    assert.deepEqual(g3.creditNoteTax, { txval: 300, cgst: 18, sgst: 18, igst: 18 });

    const unreg = g3.worksheet.inter_sup.unreg_details;
    assert.equal(unreg.length, 1, "only the inter-state unregistered buyer appears");
    assert.equal(unreg[0].pos, 24);
    assert.equal(unreg[0].txval, 500 - 100, "unregistered outward supplies are reduced by the credit note");
    assert.equal(unreg[0].iamt, 90 - 18);
    assert.equal(unreg[0].camt, 0);
    assert.equal(unreg[0].samt, 0);
    assert.match(g3.worksheet.note, /credit notes are netted using their stored taxable value/i);

    // ── GSTR-1: B2B items carry per-line tax, HSN summary, cdnr for registered notes ──
    const g1res = await gstr1(new NextRequest(`http://localhost/api/reports/gstr-1?period=${period}`), admin);
    assert.equal(g1res.status, 200);
    const g1 = await bodyOf(g1res);
    assert.equal(g1.filing.gstin, "27AAAAA0000A1Z5");
    assert.equal(g1.filing.b2b.length, 1);
    assert.equal(g1.filing.b2b[0].ctin, "27BBBBB0000B1Z6");
    const b2bItems = g1.filing.b2b[0].inv[0].itms[0].itm_det;
    assert.equal(b2bItems.txval, 1000);
    assert.equal(b2bItems.camt, 90);
    assert.equal(b2bItems.samt, 90);
    assert.equal(b2bItems.hsn, "732690");
    assert.equal(g1.filing.b2cs.length, 1, "unregistered inter-state supplies are grouped by POS and rate");
    assert.equal(g1.filing.b2cs[0].pos, 24);
    // B2CS is reported net of the credit note issued to the same unregistered buyer.
    assert.equal(g1.filing.b2cs[0].txval, 500 - 100);
    assert.equal(g1.filing.b2cs[0].iamt, 90 - 18);
    assert.equal(g1.filing.cdnr.length, 1, "only the registered-buyer credit note becomes CDNR");
    assert.equal(g1.filing.cdnr[0].nt_num, "CN-REP-1");
    assert.equal(g1.filing.cdnr[0].val, 236);
    assert.deepEqual(g1.filing.cdnr[0].itms, [{ num: 1, itm_det: { rt: 18, txval: 200, camt: 18, samt: 18, iamt: 0, csamt: 0 } }]);
    // HSN summary is net of notes; the unsourced note can only be netted under blank HSN.
    const hsn18 = g1.filing.hsn.find((row: Json) => row.hsn === "732690" && row.rt === 18);
    assert.equal(hsn18.txval, 1500 - 200);
    assert.equal(hsn18.qty, 15, "value-only invoice notes do not change HSN quantity");
    const blankHsn = g1.filing.hsn.find((row: Json) => row.hsn === "" && row.rt === 18);
    assert.equal(blankHsn.txval, -100);
    assert.deepEqual(g1.warnings, [
      "CN-REP-2: no source invoice/return — netted in the HSN summary under blank HSN at the rate implied by its tax split",
    ], "no missing-HSN warnings for a coded item");
    assert.equal(g1.filing.doc_issue.total, 2, "posted invoices only");

    // ── e-invoice JSON: line detail matches the stored invoice ──
    const einvRes = await eInvoiceJson(inv1.id, admin);
    assert.equal(einvRes.status, 200);
    const einv = await bodyOf(einvRes);
    assert.equal(einv.invoiceNumber, "INV-REP-1");
    assert.equal(einv.einvoice.ItemList.length, 1);
    assert.equal(einv.einvoice.ItemList[0].HsnCode, "732690");
    assert.equal(einv.einvoice.ItemList[0].GstRt, 18);
    assert.equal(einv.einvoice.ItemList[0].AssAmt, 1000);
    assert.equal(einv.einvoice.ItemList[0].CgstAmt, 90);
    assert.equal(einv.einvoice.ValDtls.TotInvVal, 1180);
    assert.equal(einv.einvoice.BuyerDtls.Gstin, "27BBBBB0000B1Z6");

    // e-invoice refuses a draft invoice and a non-invoice role.
    const draftInv = await prisma.salesInvoice.create({
      data: { number: "INV-REP-D2", date, partyId: registered.id, status: "DRAFT", subtotal: 1, total: 1 },
    });
    assert.equal((await eInvoiceJson(draftInv.id, admin)).status, 409);
    assert.equal((await eInvoiceJson(inv1.id, operator)).status, 403);

    // ── Receivables aging: draft is excluded, posted balance is included ──
    // (The seeded fixture date is in the future relative to the test clock in
    // some environments, so assert on presence/exclusion rather than bucket.)
    const agingRes = await receivablesAging(new NextRequest("http://localhost/api/reports/receivables-aging"), admin);
    assert.equal(agingRes.status, 200);
    const aging = await bodyOf(agingRes);
    const agingNumbers = aging.rows.map((r: Json) => r.number).sort();
    assert.deepEqual(agingNumbers, ["INV-REP-1", "INV-REP-2"], "only posted invoices with an outstanding balance appear");
    assert.equal(aging.grand, 1180 + 590);
    assert.equal((await receivablesAging(new NextRequest("http://localhost/api/reports/receivables-aging?format=json"), operator)).status, 403);

    // ── Purchase suggestions: min-stock items appear with a suggested quantity ──
    await prisma.stockLedger.create({
      data: { itemId: item.id, warehouseId: warehouse.id, date, refType: "OPENING", qtyIn: 2, balance: 2 },
    });
    const sugRes = await purchaseSuggestions(admin);
    assert.equal(sugRes.status, 200);
    const suggestions = await bodyOf(sugRes);
    assert.equal(suggestions.rows.length, 1);
    assert.equal(suggestions.rows[0].code, "REP-ITEM");
    assert.equal(suggestions.rows[0].stock, 2);
    assert.equal(suggestions.rows[0].suggestedQty, 8, "minStock*2 - current stock");

    // ── Global search: scoped by module permission and jobcard row scope ──
    const searchRes = await searchAll(new NextRequest("http://localhost/api/search?q=REP"), admin);
    assert.equal(searchRes.status, 200);
    const search = await bodyOf(searchRes);
    const labels = search.groups.map((g: Json) => g.label);
    assert.ok(labels.includes("Party") && labels.includes("Item") && labels.includes("Invoice"));

    const opSearch = await bodyOf(await searchAll(new NextRequest("http://localhost/api/search?q=REP"), operator));
    const opLabels = opSearch.groups.map((g: Json) => g.label);
    assert.deepEqual(opLabels, ["Item"], "OPERATOR can search items but not parties or invoices");
    assert.equal(opSearch.groups[0].results[0].code ?? opSearch.groups[0].results[0].title, "REP-ITEM");

    const shortQuery = await bodyOf(await searchAll(new NextRequest("http://localhost/api/search?q=R"), admin));
    assert.deepEqual(shortQuery.groups, [], "queries shorter than 2 characters return nothing");
  } finally {
    await db.cleanup();
  }
});
