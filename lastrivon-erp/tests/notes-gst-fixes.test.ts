import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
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
function rejected(result: CallResult, status: number): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
}

const admin: SessionUser = { id: 1, email: "notes-admin@test", name: "Notes Admin", role: "ADMIN" };

it("note ledger side/dating, invoice credit, GSTIN state, GST returns, due-today and numbering", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { createCreditDebitNote, runReminderEngine } = await import("../src/server/api/misc");
    const { createMaster, updateMaster } = await import("../src/server/api/masters");
    const { createParty, updateParty } = await import("../src/server/api/parties");
    const { createNoteRecord, resolveNoteSide } = await import("../src/server/api/notes");
    const { gstr1, gstr3b } = await import("../src/server/api/reports");
    const { nextNumber } = await import("../src/lib/numbering");
    const { businessDay } = await import("../src/lib/format");
    const { effectiveInvoiceStatus, invoiceOutstanding, isPastDue } = await import("../src/lib/invoice");
    const { overdueInvoices } = await import("../src/lib/salesAnalytics");

    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"],
      ["2100", "Creditors", "LIABILITY"], ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"], ["2230", "Output IGST", "LIABILITY"],
      ["4100", "Sales", "INCOME"], ["5110", "Jobwork Charges", "EXPENSE"], ["5790", "Round Off", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "Notes Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const item = await prisma.item.create({ data: { code: "NOTE-ITEM", name: "Note item", type: "FINISHED", gstRate: 18, hsnCode: "848310" } });
    const date = new Date("2026-12-10T00:00:00.000Z");
    const noteDate = new Date("2026-12-20T00:00:00.000Z");
    const journalLines = async (narrationPrefix: string) => {
      const journal = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { startsWith: narrationPrefix } }, include: { lines: { include: { account: true } } } });
      return Object.fromEntries(journal.lines.map((line) => [line.account.code, Number(line.debit) - Number(line.credit)]));
    };

    // ── 7. GSTIN decides the party's GST state ──
    const derived = ok(await call(createParty({ code: "KA-CUS", name: "Karnataka Buyer", type: "CUSTOMER", gstin: "29abcde1234f1zw" }, admin)));
    const karnataka = await prisma.party.findUniqueOrThrow({ where: { id: derived.id } });
    assert.equal(karnataka.stateCode, 29, "state code defaults from the GSTIN prefix");
    assert.equal(karnataka.gstin, "29ABCDE1234F1ZW");
    rejected(await call(createParty({ name: "Mismatch", type: "CUSTOMER", gstin: "29ABCDE1234F1ZW", stateCode: 27 }, admin)), 422);
    rejected(await call(createParty({ name: "Bad GSTIN", type: "CUSTOMER", gstin: "ABC" }, admin)), 422);
    ok(await call(createParty({ name: "No GSTIN", type: "CUSTOMER", stateCode: 24 }, admin)));
    rejected(await call(updateParty(String(karnataka.id), { stateCode: 27 }, admin)), 422);
    ok(await call(updateParty(String(karnataka.id), { gstin: "24ABCDE1234F1Z6" }, admin)));
    assert.equal((await prisma.party.findUniqueOrThrow({ where: { id: karnataka.id } })).stateCode, 24, "changing the GSTIN re-derives the state");
    rejected(await call(updateParty(String(karnataka.id), { gstin: "27ABCDE1234F1Z0", stateCode: 24 }, admin)), 422);

    // ── 2. Ledger side comes from the reference, or an explicit side for BOTH parties ──
    assert.equal(resolveNoteSide("INVOICE", "BOTH"), "CUSTOMER");
    assert.equal(resolveNoteSide("SALES_RETURN", "BOTH"), "CUSTOMER");
    for (const ref of ["VENDOR_BILL", "PURCHASE_RETURN", "JOBWORK"]) assert.equal(resolveNoteSide(ref, "BOTH"), "SUPPLIER");
    assert.equal(resolveNoteSide("OTHER", "CUSTOMER"), "CUSTOMER");
    assert.equal(resolveNoteSide("OTHER", "SUPPLIER"), "SUPPLIER");
    assert.equal(resolveNoteSide("OTHER", "BOTH", "supplier"), "SUPPLIER");
    assert.throws(() => resolveNoteSide("OTHER", "BOTH"), /choose the note side/i);
    assert.throws(() => resolveNoteSide("OTHER", "CUSTOMER", "SUPPLIER"));
    assert.throws(() => resolveNoteSide("INVOICE", "BOTH", "SUPPLIER"));

    const both = await prisma.party.create({ data: { code: "BOTH-1", name: "Customer and Supplier", type: "BOTH", stateCode: 27, gstin: "27BOTHP0000B1Z1" } });
    rejected(await call(createCreditDebitNote({ kind: "CREDIT", partyId: both.id, refType: "OTHER", amount: 50 }, admin)), 422);
    ok(await call(createCreditDebitNote({ kind: "CREDIT", partyId: both.id, refType: "OTHER", side: "SUPPLIER", amount: 50, reason: "Supplier rebate" }, admin)));
    const supplierNote = await prisma.creditDebitNote.findFirstOrThrow({ where: { partyId: both.id, refType: "OTHER" } });
    assert.equal(supplierNote.side, "SUPPLIER");
    assert.equal(supplierNote.date.toISOString(), businessDay().toISOString(), "an undated note is dated today's IST business day");
    assert.deepEqual(await journalLines(`Credit note ${supplierNote.number}`), { "2100": 50, "5110": -50 });

    const bothInvoice = await prisma.salesInvoice.create({
      data: {
        number: "INV-BOTH", date, partyId: both.id, status: "ISSUED", subtotal: 500, cgst: 45, sgst: 45, total: 590,
        lines: { create: { itemId: item.id, description: "Note item", qty: 5, rate: 100, gstRate: 18, amount: 500 } },
      },
    });
    ok(await call(createCreditDebitNote({ kind: "CREDIT", partyId: both.id, refType: "INVOICE", refId: bothInvoice.id, amount: 59, date: noteDate }, admin)));
    const bothInvoiceNote = await prisma.creditDebitNote.findFirstOrThrow({ where: { refType: "INVOICE", refId: bothInvoice.id } });
    assert.equal(bothInvoiceNote.side, "CUSTOMER", "an invoice note for a BOTH party is a receivable adjustment");
    assert.deepEqual(await journalLines(`Credit note ${bothInvoiceNote.number}`), { "4100": 50, "2210": 4.5, "2220": 4.5, "1100": -59 });

    const jobwork = await prisma.jobworkChallan.create({ data: { number: "JW-BOTH", date, partyId: both.id, status: "ISSUED" } });
    await createNoteRecord({ kind: "CREDIT", partyId: both.id, refType: "JOBWORK", refId: jobwork.id, amount: 30, reason: "Rejected pieces", date: noteDate }, prisma);
    const jobworkNote = await prisma.creditDebitNote.findFirstOrThrow({ where: { refType: "JOBWORK", refId: jobwork.id } });
    assert.equal(jobworkNote.side, "SUPPLIER");
    assert.equal(jobworkNote.date.toISOString(), noteDate.toISOString());
    assert.deepEqual(await journalLines(`Credit note ${jobworkNote.number}`), { "2100": 30, "5110": -30 });

    // ── 3. Invoice credit notes reduce the outstanding and the payment guard ──
    const registered = await prisma.party.create({ data: { code: "REG-1", name: "Registered Buyer", type: "CUSTOMER", gstin: "27REGIS0000R1Z1", stateCode: 27 } });
    const inv = ok(await call(createDoc("invoices", {
      partyId: registered.id, date, lines: [{ itemId: item.id, description: "Note item", qty: 10, rate: 100, gstRate: 18 }],
    }, admin)));
    ok(await call(runAction("invoices", inv.id, "issue", undefined, {}, admin)));
    ok(await call(createCreditDebitNote({ kind: "CREDIT", partyId: registered.id, refType: "INVOICE", refId: inv.id, amount: 118, date: noteDate, reason: "Rate difference" }, admin)));
    const credited = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    assert.equal(Number(credited.amountCredited), 118);
    assert.equal(invoiceOutstanding(credited), 1062);
    const creditNote = await prisma.creditDebitNote.findFirstOrThrow({ where: { refType: "INVOICE", refId: inv.id, kind: "CREDIT" } });
    assert.equal(creditNote.date.toISOString(), noteDate.toISOString(), "the entered note date is kept");
    rejected(await call(runAction("invoices", inv.id, "payments", undefined, { amount: 1062.5, mode: "BANK" }, admin)), 400);
    rejected(await call(createDoc("payments", {
      direction: "RECEIPT", partyId: registered.id, mode: "BANK", amount: 1100, allocations: [{ invoiceId: inv.id, amount: 1100 }],
    }, admin)), 400);
    ok(await call(runAction("invoices", inv.id, "payments", undefined, { amount: 1062, mode: "BANK" }, admin)));
    assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } })).status, "PAID");
    // A debit note raises what is owed again.
    ok(await call(createCreditDebitNote({ kind: "DEBIT", partyId: registered.id, refType: "INVOICE", refId: inv.id, amount: 59, date: noteDate, reason: "Freight recovery" }, admin)));
    const debited = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    assert.equal(Number(debited.amountCredited), 59);
    assert.equal(invoiceOutstanding(debited), 59);
    assert.equal(debited.status, "PARTIALLY_PAID");
    // The credit cap nets debit notes: 1180 + 59 − 118 = 1121 left to credit.
    rejected(await call(createCreditDebitNote({ kind: "CREDIT", partyId: registered.id, refType: "INVOICE", refId: inv.id, amount: 1121.5, date: noteDate }, admin)), 422);

    // ── 8. GST returns: debit notes, B2CL, unregistered netting, rate-wise CDNR items ──
    const unregGujarat = await prisma.party.create({ data: { code: "UNREG-24", name: "Unregistered Gujarat", type: "CUSTOMER", stateCode: 24 } });
    const b2clInvoice = await prisma.salesInvoice.create({
      data: {
        number: "INV-B2CL", date, partyId: unregGujarat.id, status: "ISSUED", subtotal: 100000, igst: 18000, total: 118000,
        lines: { create: { itemId: item.id, description: "Large B2C", qty: 1000, rate: 100, gstRate: 18, amount: 100000 } },
      },
    });
    await prisma.salesInvoice.create({
      data: {
        number: "INV-B2CS", date, partyId: unregGujarat.id, status: "ISSUED", subtotal: 500, igst: 90, total: 590,
        lines: { create: { itemId: item.id, description: "Small B2C", qty: 5, rate: 100, gstRate: 18, amount: 500 } },
      },
    });
    // Exactly at the ₹1,00,000 threshold stays in B2CS (the rule is "exceeds").
    await prisma.salesInvoice.create({
      data: {
        number: "INV-AT-LIMIT", date, partyId: unregGujarat.id, status: "ISSUED", subtotal: 84745.76, igst: 15254.24, total: 100000,
        lines: { create: { itemId: item.id, description: "At limit", qty: 1, rate: 84745.76, gstRate: 18, amount: 84745.76 } },
      },
    });
    ok(await call(createCreditDebitNote({ kind: "CREDIT", partyId: unregGujarat.id, refType: "INVOICE", refId: b2clInvoice.id, amount: 1180, date: noteDate }, admin)));
    await createNoteRecord({ kind: "DEBIT", partyId: unregGujarat.id, refType: "OTHER", amount: 118, subtotal: 100, igst: 18, reason: "Price escalation", date: noteDate }, prisma);

    const g1 = (await (await gstr1(new NextRequest("http://localhost/api/reports/gstr-1?period=122026"), admin)).json()).filing;
    assert.deepEqual(g1.b2cl.map((row: Json) => [row.pos, row.inv.map((entry: Json) => entry.inum)]), [[24, ["INV-B2CL"]]]);
    assert.deepEqual(g1.b2cl[0].inv[0].itms, [{ num: 1, itm_det: { rt: 18, txval: 100000, iamt: 18000, csamt: 0 } }]);
    assert.deepEqual(g1.cdnur.map((row: Json) => [row.typ, row.ntty, row.val]), [["B2CL", "C", 1180]], "a note against a B2CL invoice is CDNUR");
    const b2cs24 = g1.b2cs.find((row: Json) => row.pos === 24 && row.rt === 18);
    assert.equal(b2cs24.txval, 500 + 84745.76 + 100, "B2CS keeps small invoices and nets unregistered debit notes");
    assert.equal(b2cs24.iamt, 90 + 15254.24 + 18);
    const regNotes = g1.cdnr.filter((row: Json) => row.ctin === "27REGIS0000R1Z1");
    assert.deepEqual(regNotes.map((row: Json) => [row.typ, row.val]), [["C", 118], ["D", 59]]);
    assert.deepEqual(regNotes[0].itms, [{ num: 1, itm_det: { rt: 18, txval: 100, camt: 9, samt: 9, iamt: 0, csamt: 0 } }]);
    assert.deepEqual(regNotes[1].itms, [{ num: 1, itm_det: { rt: 18, txval: 50, camt: 4.5, samt: 4.5, iamt: 0, csamt: 0 } }]);
    assert.ok(!g1.cdnr.some((row: Json) => row.nt_num === supplierNote.number || row.nt_num === jobworkNote.number), "supplier-side notes stay out of outward returns");
    const hsn = g1.hsn.find((row: Json) => row.hsn === "848310" && row.rt === 18);
    // Invoices 1000+500+100000+500+84745.76, credit notes −50 −100 −1000, debit note +50.
    assert.equal(hsn.txval, Math.round((1000 + 500 + 100000 + 500 + 84745.76 - 50 - 100 - 1000 + 50) * 100) / 100);

    const g3 = await (await gstr3b(new NextRequest("http://localhost/api/reports/gstr-3b?period=122026"), admin)).json();
    const osup = g3.worksheet.sup_details.osup_det;
    const invoiceTx = 1000 + 500 + 100000 + 500 + 84745.76;
    const creditTx = 50 + 100 + 1000;
    const debitTx = 50 + 100;
    assert.equal(osup.txval, Math.round((invoiceTx - creditTx + debitTx) * 100) / 100, "debit notes add to outward supplies");
    assert.equal(osup.iamt, Math.round((18000 + 90 + 15254.24 - 180 + 18) * 100) / 100);
    assert.equal(g3.debitNoteValue, 59 + 118);
    assert.deepEqual(g3.debitNoteTax, { txval: 150, cgst: 4.5, sgst: 4.5, igst: 18 });
    assert.equal(g3.creditNoteValue, 59 + 118 + 1180);

    // ── 11. Due today is not overdue (read path, recalc and sweep) ──
    const today = businessDay();
    const yesterday = new Date(today.getTime() - 86_400_000);
    assert.equal(isPastDue(today), false);
    assert.equal(isPastDue(yesterday), true);
    assert.equal(effectiveInvoiceStatus({ status: "ISSUED", dueDate: today }), "ISSUED");
    assert.equal(effectiveInvoiceStatus({ status: "ISSUED", dueDate: yesterday }), "OVERDUE");
    // Late evening UTC on the due date is already the next IST day.
    const dueDec20 = new Date("2026-12-20T00:00:00.000Z");
    assert.equal(effectiveInvoiceStatus({ status: "ISSUED", dueDate: dueDec20 }, new Date("2026-12-20T17:00:00.000Z")), "ISSUED");
    assert.equal(effectiveInvoiceStatus({ status: "ISSUED", dueDate: dueDec20 }, new Date("2026-12-20T19:00:00.000Z")), "OVERDUE");
    const dueToday = await prisma.salesInvoice.create({ data: { number: "INV-DUE-TODAY", date: yesterday, dueDate: today, partyId: registered.id, status: "ISSUED", subtotal: 10, total: 10 } });
    const dueYesterday = await prisma.salesInvoice.create({ data: { number: "INV-DUE-YDAY", date: yesterday, dueDate: yesterday, partyId: registered.id, status: "ISSUED", subtotal: 10, total: 10 } });
    await runReminderEngine(new Date());
    assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: dueToday.id } })).status, "ISSUED");
    assert.equal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: dueYesterday.id } })).status, "OVERDUE");

    // ── 16. Sales analytics Overdue tile counts only effectively OVERDUE invoices ──
    const tile = overdueInvoices([
      { id: 1, status: "ISSUED", date: new Date("2020-01-01"), dueDate: null, total: 100, amountPaid: 0, amountReturned: 0 },
      { id: 2, status: "ISSUED", date: yesterday, dueDate: yesterday, total: 100, amountPaid: 0, amountReturned: 0 },
      { id: 3, status: "ISSUED", date: yesterday, dueDate: today, total: 100, amountPaid: 0, amountReturned: 0 },
      { id: 4, status: "PAID", date: yesterday, dueDate: yesterday, total: 100, amountPaid: 100, amountReturned: 0 },
      { id: 5, status: "PARTIALLY_PAID", date: yesterday, dueDate: yesterday, total: 100, amountPaid: 40, amountReturned: 0, amountCredited: 60 },
      { id: 6, status: "OVERDUE", date: yesterday, dueDate: yesterday, total: 100, amountPaid: 40, amountReturned: 0 },
    ]);
    assert.deepEqual(tile.map((row) => row.id), [2, 6]);

    // ── 13. Document numbers take the year from the IST calendar ──
    assert.match(await nextNumber("YRT", prisma, new Date("2026-12-31T18:00:00.000Z")), /^YRT-26-\d{5}$/, "23:30 IST on 31 Dec is still 2026");
    assert.match(await nextNumber("YRT", prisma, new Date("2026-12-31T19:00:00.000Z")), /^YRT-27-00001$/, "00:30 IST on 1 Jan is 2027");

    for (const journal of await prisma.journalEntry.findMany({ where: { status: "POSTED" } })) {
      assert.equal(Number(journal.totalDebit), Number(journal.totalCredit), journal.narration ?? journal.number);
    }
  } finally {
    await db.cleanup();
  }
});
