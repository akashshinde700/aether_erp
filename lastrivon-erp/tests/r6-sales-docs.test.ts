import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Round 6 · sales documents: party ship-to addresses (validation, one default per party, deactivate),
// invoice cancellation (guards, exact journal reversal, dispatch-claim release, double-cancel claim),
// the e-invoice IRN record (validation, uniqueness, the 24-hour cancel window), dispatch transport
// fields (party transporter default, ship-to default from the order, LR rules) and the pure print
// and company-profile helpers.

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
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (pattern) assert.match(String(result.body.error), pattern);
}
function throwsHttp(fn: () => unknown, status: number, pattern?: RegExp): void {
  assert.throws(fn, (e: unknown) => {
    const err = e as { status?: number; message?: string };
    assert.equal(err.status, status, String(err.message));
    if (pattern) assert.match(String(err.message), pattern);
    return true;
  });
}

const admin: SessionUser = { id: 1, email: "r6sd-admin@test", name: "R6 Admin", role: "ADMIN" };
const staff: SessionUser = { id: 2, email: "r6sd-staff@test", name: "R6 Staff", role: "STAFF" };
const pe: SessionUser = { id: 3, email: "r6sd-pe@test", name: "R6 Engineer", role: "PROJECT_ENGINEER" };
const operator: SessionUser = { id: 4, email: "r6sd-op@test", name: "R6 Operator", role: "OPERATOR" };

let db: TestDb;
before(async () => {
  db = await setupPrismaTestDb();
  const { prisma } = db;
  for (const [code, name, type] of [
    ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"],
    ["2100", "Creditors", "LIABILITY"], ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"],
    ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"], ["5050", "COGS", "EXPENSE"], ["5100", "Purchases", "EXPENSE"],
    ["5790", "Round Off", "EXPENSE"],
  ] as const) await prisma.account.create({ data: { code, name, type } });
  await prisma.company.create({ data: { name: "Sales Docs Test Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
  for (const u of [admin, staff, pe, operator]) {
    await prisma.user.create({ data: { id: u.id, email: u.email, name: u.name, role: u.role, passwordHash: "x" } });
  }
  await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
  await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
});
after(async () => {
  await db?.cleanup();
});

/** A valid GSTIN for a state (checksum computed). */
async function gstinFor(state: number, pan: string): Promise<string> {
  const { gstinCheckChar } = await import("../src/lib/partyMaster");
  const first14 = `${String(state).padStart(2, "0")}${pan}1Z`;
  return first14 + gstinCheckChar(first14);
}

it("party addresses: validation, GSTIN state, one default per party, deactivate, permissions", async () => {
  const { prisma } = db;
  const pa = await import("../src/server/api/partyAddresses");
  const cust = await prisma.party.create({ data: { code: "R6SD-A1", name: "Krishna Agro Mills", type: "CUSTOMER", stateCode: 27 } });
  const other = await prisma.party.create({ data: { code: "R6SD-A2", name: "Bhima Steel Works", type: "CUSTOMER", stateCode: 27 } });
  const sleeping = await prisma.party.create({ data: { code: "R6SD-A3", name: "Dormant Traders", type: "CUSTOMER", isActive: false } });
  const ka = await gstinFor(29, "AAPFU0939F");
  const mh = await gstinFor(27, "AAPFU0939F");
  const create = (body: Record<string, unknown>, user: SessionUser = staff) => call(pa.createPartyAddress(body, user));
  const list = (partyId: number | string, all = false, user: SessionUser = staff) =>
    call(pa.listPartyAddresses(new URLSearchParams({ partyId: String(partyId), ...(all ? { all: "1" } : {}) }), user));

  // refusals
  rejected(await create({ partyId: cust.id, addressLine: "Plot 4, MIDC" }), 422, /label/);
  rejected(await create({ partyId: cust.id, label: "Plant 2" }), 422, /Enter the address/);
  rejected(await create({ label: "Plant 2", addressLine: "Plot 4" }), 422, /party/i);
  rejected(await create({ partyId: cust.id, label: "Plant 2", addressLine: "Plot 4", gstin: "29AAPFU0939F1ZZ" }), 422, /check digit/);
  rejected(await create({ partyId: cust.id, label: "Plant 2", addressLine: "Plot 4", gstin: ka, stateCode: 27 }), 422, /does not match the GSTIN/);
  rejected(await create({ partyId: cust.id, label: "Plant 2", addressLine: "Plot 4", pincode: "4105" }), 422, /6 digits/);
  rejected(await create({ partyId: cust.id, label: "Plant 2", addressLine: "Plot 4", stateCode: 98 }), 422, /valid GST state/);
  rejected(await create({ partyId: cust.id, label: "x".repeat(61), addressLine: "Plot 4" }), 422, /at most 60/);
  rejected(await create({ partyId: 999_999, label: "Plant 2", addressLine: "Plot 4" }), 404);
  rejected(await create({ partyId: sleeping.id, label: "Plant 2", addressLine: "Plot 4" }), 409, /inactive/);
  rejected(await create({ partyId: cust.id, label: "Plant 2", addressLine: "Plot 4" }, pe), 403);
  rejected(await create({ partyId: cust.id, label: "Plant 2", addressLine: "Plot 4" }, operator), 403);
  assert.equal(await prisma.partyAddress.count(), 0, "every refusal wrote nothing");

  // the first address becomes the default; the GSTIN sets the state code
  const a1 = ok(await create({ partyId: cust.id, label: "Bengaluru depot", addressLine: "12 Peenya Industrial Area", city: "Bengaluru", pincode: "560058", gstin: ka.toLowerCase() })).address;
  assert.equal(a1.isDefault, true);
  assert.equal(a1.stateCode, 29);
  assert.equal(a1.gstin, ka, "GSTIN stored upper-case");
  const a2 = ok(await create({ partyId: cust.id, label: "Chakan plant", addressLine: "Gat 210, Chakan", city: "Pune", pincode: "410501", stateCode: "27", phone: "9822012345" })).address;
  assert.equal(a2.isDefault, false, "a later address is not the default unless asked");
  assert.equal(a2.stateCode, 27);
  // POST isDefault moves the default
  const a3 = ok(await create({ partyId: cust.id, label: "Aurangabad store", addressLine: "Waluj MIDC", isDefault: true })).address;
  assert.equal(a3.isDefault, true);
  assert.equal(await prisma.partyAddress.count({ where: { partyId: cust.id, isDefault: true } }), 1, "one default per party");
  // another party's first address is its own default
  const b1 = ok(await create({ partyId: other.id, label: "Main gate", addressLine: "Bhosari" })).address;
  assert.equal(b1.isDefault, true);

  // GET: exact contract, default first
  const got = ok(await list(cust.id)).addresses;
  assert.deepEqual(Object.keys(got[0]).sort(), ["addressLine", "city", "contactName", "gstin", "id", "isActive", "isDefault", "label", "phone", "pincode", "stateCode"]);
  assert.equal(got[0].id, a3.id, "default first");
  assert.equal(got.length, 3);
  rejected(await list(""), 400, /partyId/);
  rejected(await list(999_999), 404);
  ok(await list(cust.id, false, pe));
  rejected(await list(cust.id, false, operator), 403);

  // PATCH: default switch, edits, GSTIN state rules
  const patch = (id: number, body: Record<string, unknown>, user: SessionUser = staff) => call(pa.updatePartyAddress(id, body, user));
  ok(await patch(a2.id, { isDefault: true }));
  const defaults = await prisma.partyAddress.findMany({ where: { partyId: cust.id, isDefault: true }, select: { id: true } });
  assert.deepEqual(defaults.map((d) => d.id), [a2.id]);
  assert.equal((await prisma.partyAddress.findUniqueOrThrow({ where: { id: b1.id } })).isDefault, true, "other parties keep their default");
  const defAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Party", entityId: cust.id, action: "ADDRESS_DEFAULT" } });
  assert.match(String(defAudit.details), new RegExp(`"addressId":${a2.id}`));
  rejected(await patch(a1.id, { stateCode: 27 }), 422, /fixes the state/);
  const a1b = ok(await patch(a1.id, { gstin: mh })).address;
  assert.equal(a1b.stateCode, 27, "a new GSTIN re-derives the state");
  ok(await patch(a1.id, { gstin: "", stateCode: 24 }));
  assert.equal((await prisma.partyAddress.findUniqueOrThrow({ where: { id: a1.id } })).stateCode, 24);
  rejected(await patch(a1.id, { label: "" }), 422, /label/);
  rejected(await patch(a1.id, { phone: "12" }), 422, /10-digit/);
  rejected(await patch(a1.id, { label: "Edited" }, pe), 403);
  rejected(await patch(999_999, { label: "Edited" }), 404);

  // DELETE deactivates (and clears the default); an inactive address cannot become the default
  ok(await call(pa.deactivatePartyAddress(a2.id, staff)));
  const a2row = await prisma.partyAddress.findUniqueOrThrow({ where: { id: a2.id } });
  assert.deepEqual([a2row.isActive, a2row.isDefault], [false, false]);
  assert.ok(await prisma.auditLog.findFirst({ where: { entity: "Party", entityId: cust.id, action: "ADDRESS_DEACTIVATE" } }));
  rejected(await patch(a2.id, { isDefault: true }), 409, /Reactivate/);
  assert.deepEqual(ok(await list(cust.id)).addresses.map((a: Json) => a.id).sort(), [a1.id, a3.id].sort(), "inactive hidden by default");
  const all = ok(await list(cust.id, true)).addresses;
  assert.equal(all.length, 3);
  assert.equal(all[all.length - 1].id, a2.id, "inactive last");
  ok(await patch(a2.id, { isActive: true, isDefault: true }));
  assert.equal(await prisma.partyAddress.count({ where: { partyId: cust.id, isDefault: true } }), 1);

  // ship-to resolution for documents
  assert.equal(await pa.resolveShipToAddressId(prisma, a3.id, cust.id), a3.id);
  assert.equal(await pa.resolveShipToAddressId(prisma, "", cust.id), null);
  await assert.rejects(pa.resolveShipToAddressId(prisma, b1.id, cust.id), /another party/);
  await assert.rejects(pa.resolveShipToAddressId(prisma, "abc", cust.id), /Invalid ship-to/);
  await prisma.partyAddress.update({ where: { id: a3.id }, data: { isActive: false, isDefault: false } });
  await assert.rejects(pa.resolveShipToAddressId(prisma, a3.id, cust.id), /inactive/);
  assert.equal(await pa.resolveShipToAddressId(prisma, a3.id, cust.id, a3.id), a3.id, "a document keeps the inactive address it already carries");
  assert.equal(pa.addressOneLine({ label: "Chakan plant", addressLine: "Gat 210", city: "Pune", pincode: "410501" }), "Chakan plant · Gat 210, Pune 410501");

  // the dedicated route files expose the API methods
  const routeDir = path.resolve(process.cwd(), "src/app/api/party-addresses");
  const listRoute = fs.readFileSync(path.join(routeDir, "route.ts"), "utf8");
  const itemRoute = fs.readFileSync(path.join(routeDir, "[id]", "route.ts"), "utf8");
  assert.match(listRoute, /export async function GET/);
  assert.match(listRoute, /export async function POST/);
  assert.match(itemRoute, /export async function PATCH/);
  assert.match(itemRoute, /export async function DELETE/);
});

it("invoice cancel: guards, exact journal reversal, dispatch release, double-cancel claim; IRN record and window", async () => {
  const { prisma } = db;
  const { createDoc } = await import("../src/server/api/documents");
  const { runAction } = await import("../src/server/api/actions");
  const { postMovement } = await import("../src/lib/stock");
  const { todayISO } = await import("../src/lib/format");
  const compliance = await import("../src/server/api/invoiceCompliance");
  const { authorizeRoute } = await import("../src/server/api/rbac");

  const today = todayISO();
  const fg = await prisma.warehouse.findFirstOrThrow({ where: { code: "WH-FG" } });
  const cust = await prisma.party.create({ data: { code: "R6SD-C1", name: "Tapi Engineering", type: "CUSTOMER", stateCode: 27 } });
  const pump = await prisma.item.create({ data: { code: "R6SD-PUMP", name: "Monoblock pump", type: "FINISHED", gstRate: 18, saleRate: 100, purchaseRate: 40, hsnCode: "8413" } });
  await postMovement({ itemId: pump.id, warehouseId: fg.id, date: new Date("2026-12-01T00:00:00.000Z"), refType: "OPENING", qtyIn: 100 }, prisma);
  const newInvoice = async (body: Record<string, unknown> = {}) => {
    const created = ok(await call(createDoc("invoices", { partyId: cust.id, date: today, lines: [{ itemId: pump.id, qty: 2, rate: 100 }], ...body }, staff)));
    return created.id as number;
  };
  const issue = async (id: number) => ok(await call(runAction("invoices", id, "issue", undefined, {}, staff)));
  const cancel = (id: number, body: Record<string, unknown> = { reason: "Wrong customer billed" }, user: SessionUser = staff) =>
    call(runAction("invoices", id, "cancel", undefined, body, user));

  // routing and permissions
  for (const action of ["cancel", "irn", "irn-cancel"]) {
    assert.equal(authorizeRoute("POST", ["invoices", "1", action], staff), null, `${action}: staff may`);
    assert.equal(authorizeRoute("POST", ["invoices", "1", action], pe)?.status, 403, `${action}: read-only role refused`);
  }
  assert.equal(authorizeRoute("POST", ["dispatch", "1", "transport"], staff), null);
  assert.equal(authorizeRoute("POST", ["dispatch", "1", "transport"], pe)?.status, 403);

  // draft / reason guards
  const draft = await newInvoice();
  rejected(await cancel(draft), 409, /draft/);
  await issue(draft);
  rejected(await cancel(draft, {}), 422, /reason/);
  rejected(await cancel(draft, { reason: "x" }), 422, /at least 3/);

  // payment guard
  await prisma.invoicePayment.create({ data: { invoiceId: draft, date: new Date(`${today}T00:00:00.000Z`), amount: 10, mode: "CASH" } });
  rejected(await cancel(draft), 409, /receipts recorded/);
  await prisma.invoicePayment.deleteMany({ where: { invoiceId: draft } });

  // e-way bill guard (draft, then generated)
  const inv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: draft } });
  const ewb = await prisma.ewayBill.create({
    data: { number: "EWB-R6SD-1", refType: "INVOICE", refId: inv.id, docNo: inv.number, docDate: inv.date, fromName: "Sales Docs Test Works", toName: cust.name },
  });
  rejected(await cancel(draft), 409, /delete the draft first/);
  await prisma.ewayBill.update({ where: { id: ewb.id }, data: { status: "GENERATED", ewbNo: "331000000001" } });
  rejected(await cancel(draft), 409, /331000000001 is active/);
  await prisma.ewayBill.update({ where: { id: ewb.id }, data: { status: "CANCELLED" } });
  // an e-way bill raised by hand against the invoice number (not linked to the invoice) blocks it too
  const byNo = await prisma.ewayBill.create({
    data: { number: "EWB-R6SD-2", refType: "OTHER", docNo: inv.number, docDate: inv.date, fromName: "Sales Docs Test Works", toName: cust.name, status: "GENERATED", ewbNo: "331000000002" },
  });
  rejected(await cancel(draft), 409, /331000000002 is active/);
  await prisma.ewayBill.update({ where: { id: byNo.id }, data: { status: "CANCELLED" } });

  // an issued invoice ships to this address: its address and GSTIN are fixed, the label is not
  const pa = await import("../src/server/api/partyAddresses");
  const site = await prisma.partyAddress.create({ data: { partyId: cust.id, label: "Site", addressLine: "Plot 4", city: "Nashik", pincode: "422010", stateCode: 27 } });
  await prisma.salesInvoice.update({ where: { id: draft }, data: { shipToAddressId: site.id } });
  rejected(await call(pa.updatePartyAddress(site.id, { addressLine: "Plot 5" }, staff)), 409, /cannot change/);
  ok(await call(pa.updatePartyAddress(site.id, { label: "Site office" }, staff)));

  // books lock
  const company = await prisma.company.findFirstOrThrow();
  await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: new Date(`${today}T00:00:00.000Z`) } });
  rejected(await cancel(draft), 409, /Books are locked/);
  await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: null } });

  // IRN: validation, record, uniqueness
  const ackDate = new Date(Date.now() - 60_000);
  const irn = "AB".repeat(32);
  const recordIrn = (id: number, body: Record<string, unknown>) => call(runAction("invoices", id, "irn", undefined, body, staff));
  rejected(await recordIrn(draft, { irn: "xyz", ackNo: "112010036563310", ackDate: ackDate.toISOString() }), 422, /64 hexadecimal/);
  rejected(await recordIrn(draft, { irn, ackNo: "12", ackDate: ackDate.toISOString() }), 422, /10-20 digits/);
  rejected(await recordIrn(draft, { irn, ackNo: "112010036563310", ackDate: "soon" }), 422, /acknowledgement date/);
  rejected(await recordIrn(draft, { irn, ackNo: "112010036563310", ackDate: "2020-01-01 10:00" }), 422, /before the invoice/);
  rejected(await recordIrn(draft, { irn, ackNo: "112010036563310", ackDate: new Date(Date.now() + 3_600_000).toISOString() }), 422, /future/);
  const unissued = await newInvoice();
  rejected(await recordIrn(unissued, { irn, ackNo: "112010036563310", ackDate: ackDate.toISOString() }), 409, /Issue invoice/);
  ok(await recordIrn(draft, { irn, ackNo: "112010036563310", ackDate: ackDate.toISOString(), signedQr: "eyJhbGc iOiJSUzI1NiJ9\n.payload" }));
  const withIrn = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: draft } });
  assert.equal(withIrn.irn, irn.toLowerCase(), "IRN stored lower-case");
  assert.equal(withIrn.ackNo, "112010036563310");
  assert.equal(withIrn.signedQr, "eyJhbGciOiJSUzI1NiJ9.payload", "QR text whitespace stripped");
  assert.ok(Math.abs((withIrn.ackDate?.getTime() ?? 0) - ackDate.getTime()) < 1000, "ack time stored");
  rejected(await recordIrn(draft, { irn: "cd".repeat(32), ackNo: "112010036563311", ackDate: ackDate.toISOString() }), 409, /already has an IRN/);
  const second = await newInvoice();
  await issue(second);
  rejected(await recordIrn(second, { irn, ackNo: "112010036563312", ackDate: ackDate.toISOString() }), 409, /already recorded on invoice/);
  assert.equal(compliance.irnStatusLabel(withIrn), "IRN generated");
  assert.ok(await prisma.auditLog.findFirst({ where: { entity: "SalesInvoice", entityId: draft, action: "IRN_RECORD" } }));

  // an active IRN blocks the cancel
  rejected(await cancel(draft), 409, new RegExp(compliance.IRN_ACTIVE_MESSAGE));

  // IRN cancel window (24 h from the acknowledgement)
  const stored = withIrn.ackDate as Date;
  rejected(await call(compliance.markIrnCancelled(draft, {}, staff, new Date(stored.getTime() + 25 * 3_600_000))), 422, /within 24 hours/);
  rejected(await call(compliance.markIrnCancelled(second, {}, staff)), 409, /no IRN/);
  rejected(await call(runAction("invoices", draft, "irn-cancel", undefined, { cancelledAt: "not a time" }, staff)), 422, /Enter when/);
  ok(await call(runAction("invoices", draft, "irn-cancel", undefined, {}, staff)));
  rejected(await call(runAction("invoices", draft, "irn-cancel", undefined, {}, staff)), 409, /already marked cancelled/);
  const irnCancelled = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: draft } });
  assert.ok(irnCancelled.irnCancelledAt);
  assert.equal(compliance.irnStatusLabel(irnCancelled), "IRN cancelled");
  assert.equal(compliance.irnCancellable(stored, new Date(stored.getTime() + 23 * 3_600_000)), true);
  assert.equal(compliance.irnCancellable(stored, new Date(stored.getTime() + 25 * 3_600_000)), false);
  assert.equal(compliance.irnCancellable(null), false);

  // happy path: cancel, exact reversal journal, audit
  const original = await prisma.journalEntry.findFirstOrThrow({
    where: { narration: `Sales invoice ${inv.number} issued` },
    include: { lines: { include: { account: true } } },
  });
  const res = ok(await cancel(draft, { reason: "  Wrong customer billed  " }));
  assert.equal(res.status, "CANCELLED");
  const cancelled = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: draft } });
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.cancelReason, "Wrong customer billed");
  assert.equal(cancelled.cancelledById, staff.id);
  assert.ok(cancelled.cancelledAt);
  const reversal = await prisma.journalEntry.findFirstOrThrow({
    where: { narration: `Sales invoice ${inv.number} cancelled (reversal)` },
    include: { lines: { include: { account: true } } },
  });
  assert.equal(reversal.reversalOfId, original.id);
  assert.equal(reversal.number, res.journal);
  assert.equal(reversal.date.toISOString(), inv.date.toISOString(), "reversal dated on the invoice date");
  assert.match(String(reversal.reverseReason), /Wrong customer billed/);
  const net = new Map<string, number>();
  for (const l of [...original.lines, ...reversal.lines]) {
    net.set(l.account.code, Math.round(((net.get(l.account.code) ?? 0) + Number(l.debit) - Number(l.credit)) * 100) / 100);
  }
  for (const [code, value] of net) assert.equal(value, 0, `account ${code} nets to nil`);
  assert.equal(reversal.lines.length, original.lines.length);
  assert.ok(await prisma.auditLog.findFirst({ where: { entity: "SalesInvoice", entityId: draft, action: "CANCEL" } }));
  assert.equal(compliance.irnStatusLabel({ irn: null, irnCancelledAt: null, status: "CANCELLED" }), "-");

  // a second cancel is refused and posts nothing more
  const journals = await prisma.journalEntry.count();
  rejected(await cancel(draft), 409, /already cancelled/);
  assert.equal(await prisma.journalEntry.count(), journals);
  // double click: two cancels at once — exactly one wins, one reversal
  const racer = await newInvoice();
  await issue(racer);
  const racerNo = (await prisma.salesInvoice.findUniqueOrThrow({ where: { id: racer } })).number;
  const both = await Promise.all([cancel(racer), cancel(racer)]);
  assert.equal(both.filter((r) => r.status === 200).length, 1, JSON.stringify(both));
  assert.equal(await prisma.journalEntry.count({ where: { narration: `Sales invoice ${racerNo} cancelled (reversal)` } }), 1);
  // the claim itself: a stale read cannot cancel twice
  const blocker = await compliance.invoiceCancelBlocker(await prisma.salesInvoice.findUniqueOrThrow({ where: { id: racer } }));
  assert.match(String(blocker), /already cancelled/);

  // invoice billed from a dispatch challan: the claim is released and the goods can be billed again
  const dc = ok(await call(createDoc("dispatch", { partyId: cust.id, date: today, lines: [{ itemId: pump.id, qty: 5 }] }, admin)));
  ok(await call(runAction("dispatch", dc.id, "dispatch", undefined, {}, admin)));
  const dl = await prisma.dispatchLine.findFirstOrThrow({ where: { challanId: dc.id } });
  const billed = await newInvoice({ dispatchId: dc.id, lines: [{ itemId: pump.id, qty: 3, rate: 100 }] });
  await issue(billed);
  assert.equal(Number((await prisma.dispatchLine.findUniqueOrThrow({ where: { id: dl.id } })).invoicedQty), 3);
  assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dc.id } })).invoiceId, billed);
  const released = ok(await cancel(billed));
  assert.deepEqual(released.releasedDispatchLines, [{ dispatchLineId: dl.id, qty: 3 }]);
  assert.equal(released.unlinkedChallans.length, 1);
  assert.equal(Number((await prisma.dispatchLine.findUniqueOrThrow({ where: { id: dl.id } })).invoicedQty), 0);
  assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dc.id } })).invoiceId, null);
  const rebill = await newInvoice({ dispatchId: dc.id, lines: [{ itemId: pump.id, qty: 5, rate: 100 }] });
  await issue(rebill);
  assert.equal(Number((await prisma.dispatchLine.findUniqueOrThrow({ where: { id: dl.id } })).invoicedQty), 5, "the full challan bills again");

  // cancelled invoices drop out of the posted set (GSTR-1, receivables, ledger)
  const { POSTED_INVOICE_STATUSES } = await import("../src/lib/invoice");
  assert.ok(!(POSTED_INVOICE_STATUSES as string[]).includes("CANCELLED"));

  // pure date parsing (India time)
  assert.equal(compliance.parseIstDateTime("2026-12-26 14:05")?.toISOString(), "2026-12-26T08:35:00.000Z");
  assert.equal(compliance.parseIstDateTime("26/12/2026 14:05:30")?.toISOString(), "2026-12-26T08:35:30.000Z");
  assert.equal(compliance.parseIstDateTime("2026-12-26")?.toISOString(), "2026-12-25T18:30:00.000Z");
  assert.equal(compliance.parseIstDateTime("2026-12-26T08:35:00Z")?.toISOString(), "2026-12-26T08:35:00.000Z");
  assert.equal(compliance.parseIstDateTime("31-02-2026"), null);
  assert.equal(compliance.parseIstDateTime("2026-13-01"), null);
  assert.equal(compliance.parseIstDateTime(""), null);
  throwsHttp(() => compliance.parseIrnInput({ irn: "0".repeat(63), ackNo: "1234567890", ackDate: "2026-12-26 10:00" }, new Date("2026-12-26T00:00:00Z"), new Date("2026-12-27T00:00:00Z")), 422, /64 hexadecimal/);
  const parsed = compliance.parseIrnInput({ irn: "F".repeat(64), ackNo: 1234567890, ackDate: "2026-12-26 10:00" }, new Date("2026-12-26T00:00:00Z"), new Date("2026-12-27T00:00:00Z"));
  assert.deepEqual([parsed.irn, parsed.ackNo, parsed.signedQr], ["f".repeat(64), "1234567890", ""]);
});

it("dispatch transport: party transporter default, ship-to from the order, LR rules, edits", async () => {
  const { prisma } = db;
  const { createDoc } = await import("../src/server/api/documents");
  const { runAction } = await import("../src/server/api/actions");
  const { postMovement } = await import("../src/lib/stock");
  const { dispatchTransportFields } = await import("../src/server/api/dispatchTransport");

  const fg = await prisma.warehouse.findFirstOrThrow({ where: { code: "WH-FG" } });
  const cust = await prisma.party.create({ data: { code: "R6SD-D1", name: "Wainganga Motors", type: "CUSTOMER", stateCode: 27, transporterName: "Sahyadri Roadlines" } });
  const other = await prisma.party.create({ data: { code: "R6SD-D2", name: "Purna Castings", type: "CUSTOMER", stateCode: 27 } });
  const plant = await prisma.partyAddress.create({ data: { partyId: cust.id, label: "Nagpur plant", addressLine: "Butibori MIDC", city: "Nagpur", pincode: "441122", stateCode: 27, isDefault: true } });
  const yard = await prisma.partyAddress.create({ data: { partyId: cust.id, label: "Wardha yard", addressLine: "Bhugaon", stateCode: 27 } });
  const foreign = await prisma.partyAddress.create({ data: { partyId: other.id, label: "Akola gate", addressLine: "MIDC Phase 2", stateCode: 27 } });
  const pump = await prisma.item.create({ data: { code: "R6SD-DPUMP", name: "Pump set", type: "FINISHED", gstRate: 18, saleRate: 100, purchaseRate: 40 } });
  await postMovement({ itemId: pump.id, warehouseId: fg.id, date: new Date("2026-12-01T00:00:00.000Z"), refType: "OPENING", qtyIn: 50 }, prisma);
  const so = await prisma.salesOrder.create({
    data: {
      number: "SO-R6SD-1", date: new Date("2026-12-20T00:00:00.000Z"), partyId: cust.id, status: "CONFIRMED", shipToAddressId: yard.id,
      lines: { create: [{ itemId: pump.id, description: "Pump set", qty: 10, rate: 100 }] },
    },
  });
  const body = (extra: Record<string, unknown>) => ({ partyId: cust.id, date: "2026-12-20", lines: [{ itemId: pump.id, qty: 1 }], ...extra });

  // the order's ship-to and the party's transporter are the defaults; an LR date without LR no. is dropped
  const d1 = ok(await call(createDoc("dispatch", body({ salesOrderId: so.id, lrDate: "2026-12-20" }), admin)));
  const c1 = await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: d1.id } });
  assert.equal(c1.shipToAddressId, yard.id);
  assert.equal(c1.transporterName, "Sahyadri Roadlines");
  assert.deepEqual([c1.lrNo, c1.lrDate], [null, null]);
  // explicit values win
  const d2 = ok(await call(createDoc("dispatch", body({ salesOrderId: so.id, shipToAddressId: plant.id, transporterName: "Own vehicle", lrNo: "LR-7781", lrDate: "2026-12-21" }), admin)));
  const c2 = await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: d2.id } });
  assert.deepEqual([c2.shipToAddressId, c2.transporterName, c2.lrNo, c2.lrDate?.toISOString().slice(0, 10)], [plant.id, "Own vehicle", "LR-7781", "2026-12-21"]);
  // no order: no ship-to unless given; another party's address is refused
  const d3 = ok(await call(createDoc("dispatch", body({}), admin)));
  assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: d3.id } })).shipToAddressId, null);
  rejected(await call(createDoc("dispatch", body({ shipToAddressId: foreign.id }), admin)), 422, /another party/);
  rejected(await call(createDoc("dispatch", body({ lrNo: "L".repeat(31) }), admin)), 422, /LR number must be at most 30/);
  rejected(await call(createDoc("dispatch", body({ lrNo: "LR-1", lrDate: "31-31-2026" }), admin)), 422);

  // pure field reader
  assert.deepEqual(dispatchTransportFields({ transporterName: "  " }, { transporterName: " Godavari Carriers " }), { transporterName: "Godavari Carriers", lrNo: null, lrDate: null });
  assert.equal(dispatchTransportFields({ lrNo: "LR-9", lrDate: "2026-12-22" }, null).lrDate?.toISOString().slice(0, 10), "2026-12-22");

  // edits after the goods left
  const transport = (id: number, b: Record<string, unknown>, user: SessionUser = staff) => call(runAction("dispatch", id, "transport", undefined, b, user));
  rejected(await transport(d1.id, {}), 400, /Nothing to update/);
  rejected(await transport(d1.id, { lrDate: "2026-12-22" }), 422, /LR number for the LR date/);
  rejected(await transport(d1.id, { shipToAddressId: foreign.id }), 422, /another party/);
  const upd = ok(await transport(d1.id, { lrNo: "LR-9001", lrDate: "2026-12-22", transporterName: "Godavari Carriers", shipToAddressId: plant.id }));
  assert.deepEqual([upd.lrNo, upd.lrDate, upd.transporterName, upd.shipToAddressId], ["LR-9001", "2026-12-22", "Godavari Carriers", plant.id]);
  const trAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "DispatchChallan", entityId: d1.id, action: "TRANSPORT" } });
  assert.match(String(trAudit.details), /"lrNo":\{"from":null,"to":"LR-9001"\}/);
  // the inactive address a challan already carries is kept on an unrelated edit, refused as a new pick
  await prisma.partyAddress.update({ where: { id: plant.id }, data: { isActive: false, isDefault: false } });
  ok(await transport(d1.id, { shipToAddressId: plant.id, lrNo: "LR-9002" }));
  rejected(await transport(d3.id, { shipToAddressId: plant.id }), 422, /inactive/);
  ok(await transport(d1.id, { shipToAddressId: "" }));
  assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: d1.id } })).shipToAddressId, null, "cleared: ships to the billing address");
  ok(await call(runAction("dispatch", d3.id, "cancel", undefined, {}, admin)));
  rejected(await transport(d3.id, { lrNo: "LR-1" }), 409, /cancelled/);
});

it("print helpers and company profile: discounts, charges, HSN summary, terms, consignee, share links", async () => {
  const sp = await import("../src/lib/salesPrint");
  const { parseCompanyProfile } = await import("../src/server/api/companyProfile");

  // two lines (one with 10 % off, stored amount already discounted), header discount 50, freight 100 @ 18 %
  const p = sp.buildSalesPrint({
    lines: [
      { description: "Pump", qty: 2, rate: 500, amount: 900, gstRate: 18, discountPct: 10, hsnCode: "8413" },
      { description: "Seal kit", qty: 4, rate: 25, amount: 100, gstRate: 18, hsnCode: "8484" },
    ],
    discount: 50, freight: 100, freightGstRate: 18, intraState: true,
  });
  assert.deepEqual(p.lines.map((l) => [l.gross, l.lineDiscount, l.headerDiscount, l.taxable]), [[1000, 100, 45, 855], [100, 0, 5, 95]]);
  assert.equal(p.anyLineDiscount, true);
  assert.deepEqual(p.charges.map((c) => [c.label, c.taxable, c.gst, c.amount]), [["Freight charges", 100, 18, 118]]);
  assert.equal(p.totals.taxable, 1050);
  assert.deepEqual([p.totals.cgst, p.totals.sgst, p.totals.igst], [94.5, 94.5, 0]);
  assert.deepEqual(p.hsn.map((h) => [h.hsn, h.taxable, h.cgst, h.sgst]), [["8413", 855, 76.95, 76.95], ["8484", 95, 8.55, 8.55], ["Freight charges", 100, 9, 9]]);
  // stored amount at the gross although a discount is set: the discount is applied once
  assert.equal(sp.lineNetValue({ qty: 2, rate: 500, amount: 1000, gstRate: 18, discountPct: 10 }).net, 900);
  // stored taxes win; a nil-tax (LUT export) document prints no GST
  const lut = sp.buildSalesPrint({ lines: [{ qty: 1, rate: 1000, amount: 1000, gstRate: 18 }], cgst: 0, sgst: 0, igst: 0, total: 1000, intraState: false });
  assert.equal(lut.taxed, false);
  assert.deepEqual([lut.lines[0].gst, lut.totals.tax, lut.totals.total], [0, 0, 1000]);
  assert.equal(sp.isLutSupply("EXPWOP"), true);
  assert.equal(sp.isLutSupply("B2B"), false);
  const inter = sp.buildSalesPrint({ lines: [{ qty: 1, rate: 1000, amount: 1000, gstRate: 18 }], cgst: 0, sgst: 0, igst: 180, total: 1180, intraState: true });
  assert.equal(inter.intraState, false, "stored IGST shows an inter-state supply");
  assert.equal(inter.hsn[0].igst, 180);

  // terms: the document's own, else the company default
  assert.deepEqual(sp.termsLines("  ", "Payment in 30 days\r\nPrices ex-works"), ["Payment in 30 days", "Prices ex-works"]);
  assert.deepEqual(sp.termsLines("Advance 50%", "Payment in 30 days"), ["Advance 50%"]);
  assert.deepEqual(sp.termsLines(null, null), []);

  // consignee block: the ship-to address, else the party's ship fields, else billing
  const party = { name: "Wainganga Motors", addressLine: "Civil Lines", city: "Nagpur", pincode: "440001", gstin: "27AAPFU0939F1ZV", stateCode: 27, shipSameAsBilling: false, shipAddressLine: "Hingna Road", shipPincode: "440016" };
  assert.equal(sp.consigneeLines(party, { label: "Wardha yard", addressLine: "Bhugaon", stateCode: 27 }).source, "ADDRESS");
  assert.equal(sp.consigneeLines(party, null).source, "PARTY_SHIP");
  assert.equal(sp.consigneeLines({ ...party, shipSameAsBilling: true }, null).source, "BILLING");

  // share links
  const links = sp.shareLinks(
    { docLabel: "Tax invoice", number: "INV-26-00001", partyName: "Wainganga Motors", email: "accounts@example.com", phone: "98220 12345", printUrl: "https://erp.example.com/invoices/1/print" },
    (raw) => (raw ? `91${raw.replace(/\D/g, "")}` : null),
  );
  assert.match(String(links.mailto), /^mailto:accounts@example\.com\?subject=Tax%20invoice%20INV-26-00001&body=/);
  assert.match(String(links.whatsapp), /^https:\/\/wa\.me\/919822012345\?text=/);
  assert.equal(sp.shareLinks({ docLabel: "Quotation", number: "Q-1", partyName: "X", email: "not-an-email", printUrl: "/q" }, () => null).mailto, null);

  // company profile
  assert.deepEqual(parseCompanyProfile({ pan: "abcde1234f", website: "www.example.com", invoiceTerms: " Goods once sold \r\n are not taken back ", invoiceFooter: "", name: "ignored" }), {
    pan: "ABCDE1234F", website: "www.example.com", invoiceTerms: "Goods once sold \n are not taken back", invoiceFooter: null,
  });
  assert.deepEqual(parseCompanyProfile({}), {});
  throwsHttp(() => parseCompanyProfile({ pan: "12345" }), 422, /PAN must look like/);
  throwsHttp(() => parseCompanyProfile({ website: "not a site" }), 422, /valid website/);
  throwsHttp(() => parseCompanyProfile({ invoiceFooter: "x".repeat(501) }), 422, /at most 500/);
});
