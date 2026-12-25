import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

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
function rejected(result: CallResult, status: number, field?: string): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message is returned");
  if (field) assert.equal(result.body.field, field, `field of: ${result.body.error}`);
}
const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

let db: TestDb;
let admin: SessionUser;
let staff: SessionUser;
let api: {
  parties: typeof import("../src/server/api/parties");
  items: typeof import("../src/server/api/items");
  ext: typeof import("../src/server/api/ext/masters");
  ledger: typeof import("../src/lib/partyLedger");
  score: typeof import("../src/lib/vendorScore");
  pm: typeof import("../src/lib/partyMaster");
};
const gst = (state: string, pan: string) => `${state}${pan}1Z${api.pm.gstinCheckChar(`${state}${pan}1Z`)}`;

before(async () => {
  db = await setupPrismaTestDb();
  const a = await db.prisma.user.create({ data: { email: "masters-admin@test.example.com", name: "Masters Admin", passwordHash: "x", role: "ADMIN" } });
  const s = await db.prisma.user.create({ data: { email: "masters-staff@test.example.com", name: "Masters Staff", passwordHash: "x", role: "STAFF" } });
  admin = { id: a.id, email: a.email, name: a.name, role: "ADMIN" };
  staff = { id: s.id, email: s.email, name: s.name, role: "STAFF" };
  api = {
    parties: await import("../src/server/api/parties"),
    items: await import("../src/server/api/items"),
    ext: await import("../src/server/api/ext/masters"),
    ledger: await import("../src/lib/partyLedger"),
    score: await import("../src/lib/vendorScore"),
    pm: await import("../src/lib/partyMaster"),
  };
});
after(async () => {
  await db?.cleanup();
});

it("party create: GSTIN fills state + PAN, registration type is inferred, errors name their field", async () => {
  const { createParty } = api.parties;
  const { prisma } = db;
  const g = gst("27", "AAACM1234F");
  const created = ok(await call(createParty({ name: "Mahalaxmi Castings", type: "CUSTOMER", gstin: g.toLowerCase() }, admin)));
  assert.match(created.code, /^C-\d{4}$/, "auto code by type");
  const p = await prisma.party.findUniqueOrThrow({ where: { id: created.id } });
  assert.equal(p.gstin, g);
  assert.equal(p.stateCode, 27);
  assert.equal(p.panNo, "AAACM1234F", "PAN taken from the GSTIN");
  assert.equal(p.gstRegType, "REGULAR");
  assert.equal(p.openingBalanceType, "DR", "customers open on the Dr side");

  const plain = ok(await call(createParty({ name: "Walk-in Buyer", type: "CUSTOMER", stateCode: 27 }, admin)));
  assert.equal((await prisma.party.findUniqueOrThrow({ where: { id: plain.id } })).gstRegType, "UNREGISTERED");
  const sup = ok(await call(createParty({ name: "Plain Supplier", type: "SUPPLIER" }, admin)));
  assert.match(sup.code, /^S-\d{4}$/);
  assert.equal((await prisma.party.findUniqueOrThrow({ where: { id: sup.id } })).openingBalanceType, "CR", "suppliers open on the Cr side");

  const badCheck = g.slice(0, 14) + (g[14] === "A" ? "B" : "A");
  rejected(await call(createParty({ name: "Typo", type: "CUSTOMER", gstin: badCheck }, admin)), 422, "gstin");
  rejected(await call(createParty({ name: "Wrong state", type: "CUSTOMER", gstin: g, stateCode: 24 }, admin)), 422, "stateCode");
  rejected(await call(createParty({ name: "Unreg with GSTIN", type: "CUSTOMER", gstin: g, gstRegType: "UNREGISTERED" }, admin)), 422, "gstRegType");
  rejected(await call(createParty({ name: "Regular without GSTIN", type: "CUSTOMER", gstRegType: "REGULAR" }, admin)), 422, "gstin");
  rejected(await call(createParty({ name: "PAN mismatch", type: "CUSTOMER", gstin: g, panNo: "AAACM9999F" }, admin)), 422, "panNo");
  rejected(await call(createParty({ name: "Bad PAN", type: "CUSTOMER", panNo: "ABC123" }, admin)), 422, "panNo");
  rejected(await call(createParty({ name: "Bad IFSC", type: "SUPPLIER", bankName: "Any Bank", bankAccountNo: "123456789", bankIfsc: "SNHG1001234" }, admin)), 422, "bankIfsc");
  rejected(await call(createParty({ name: "No IFSC", type: "SUPPLIER", bankName: "Any Bank", bankAccountNo: "123456789" }, admin)), 422, "bankIfsc");
  rejected(await call(createParty({ name: "No account", type: "SUPPLIER", bankIfsc: "SNHG0001234" }, admin)), 422, "bankAccountNo");
  rejected(await call(createParty({
    name: "Confirm mismatch", type: "SUPPLIER", bankName: "Any Bank", bankAccountNo: "123456789", bankAccountNoConfirm: "123456780", bankIfsc: "SNHG0001234",
  }, admin)), 422, "bankAccountNoConfirm");
  rejected(await call(createParty({ name: "Udyam only", type: "SUPPLIER", udyamNo: "UDYAM-MH-26-0012345" }, admin)), 422, "msmeType");
  rejected(await call(createParty({ name: "TDS only", type: "SUPPLIER", tdsApplicable: true }, admin)), 422, "tdsSection");
  rejected(await call(createParty({ name: "Ship nowhere", type: "CUSTOMER", shipSameAsBilling: false }, admin)), 422, "shipAddressLine");
  rejected(await call(createParty({ name: "Bad mobile", type: "CUSTOMER", mobile: "12345" }, admin)), 422, "mobile");
  rejected(await call(createParty({ name: "Bad category", type: "CUSTOMER", category: "ALIENS" }, admin)), 422, "category");
  rejected(await call(createParty({ name: "Neg limit", type: "CUSTOMER", creditLimit: -5 }, admin)), 422, "creditLimit");
  rejected(await call(createParty({ name: "Two primaries", type: "CUSTOMER", contacts: [{ name: "A", isPrimary: true }, { name: "B", isPrimary: true }] }, admin)), 422, "contacts");
  rejected(await call(createParty({ name: "Dup code", type: "CUSTOMER", code: created.code }, admin)), 409, "code");
});

it("party create: full master (nick / Tally name, MSME, TDS, bank, ship-to, contacts) is stored", async () => {
  const { prisma } = db;
  const g = gst("27", "AAKFI5821M");
  const res = ok(await call(api.parties.createParty({
    name: "Indrayani Test Jobworks", type: "BOTH", gstin: g, legalName: "Indrayani Test Jobworks LLP", nickName: "Indrayani",
    tallyLedgerName: "Indrayani Test Jobworks (Chakan)", category: "JOBWORK", contactPerson: "Vaibhav Test", mobile: "90110 00212",
    email: "office@indrayani.example.com", website: "www.indrayani.example.com", addressLine: "Gat No. 301", city: "Chakan", pincode: "410501",
    msmeType: "MICRO", udyamNo: "udyam-mh-26-0120456", tdsApplicable: true, tdsSection: "194C",
    bankName: "Lohagad Bank", bankIfsc: "lohg0001542", bankBranch: "Chakan", bankAccountNo: "6034 1287 563", bankAccountNoConfirm: "60341287563", bankAccountType: "CURRENT",
    upiId: "indrayani@lohagad", shipSameAsBilling: false, shipName: "Unit 2", shipAddressLine: "Plot 7, Taloja", shipCity: "Navi Mumbai", shipStateCode: 27, shipPincode: "410208",
    creditLimit: "150000", creditDays: 30, openingBalance: 1200, openingBalanceType: "CR", salespersonId: admin.id,
    contacts: [
      { name: "Vaibhav Test", designation: "Partner", phone: "9011000212", email: "VAIBHAV@indrayani.example.com" },
      { name: "Rohini Test", designation: "Accounts", phone: "9011000213" },
      { name: "", designation: "", phone: "" },
    ],
  }, admin)));
  assert.match(res.code, /^B-\d{4}$/);
  const p = await prisma.party.findUniqueOrThrow({ where: { id: res.id }, include: { contacts: { orderBy: { id: "asc" } } } });
  assert.equal(p.nickName, "Indrayani");
  assert.equal(p.tallyLedgerName, "Indrayani Test Jobworks (Chakan)");
  assert.equal(p.legalName, "Indrayani Test Jobworks LLP");
  assert.equal(p.panNo, "AAKFI5821M");
  assert.equal(p.udyamNo, "UDYAM-MH-26-0120456", "statutory ids are upper-cased");
  assert.equal(p.bankIfsc, "LOHG0001542");
  assert.equal(p.bankAccountNo, "60341287563", "spaces removed");
  assert.equal(p.tdsSection, "194C");
  assert.equal(p.shipSameAsBilling, false);
  assert.equal(p.shipCity, "Navi Mumbai");
  assert.equal(Number(p.creditLimit), 150000);
  assert.equal(Number(p.openingBalance), 1200);
  assert.equal(p.openingBalanceType, "CR");
  assert.equal(p.salespersonId, admin.id);
  assert.equal(p.contacts.length, 2, "blank contact rows are ignored");
  assert.deepEqual(p.contacts.map((c) => c.isPrimary), [true, false], "the first contact becomes primary");
  assert.equal(p.contacts[0].email, "vaibhav@indrayani.example.com");
  assert.equal(p.contacts[0].ownerId, admin.id);

  // Removing a contact deletes it; renaming keeps the row.
  ok(await call(api.parties.updateParty(String(p.id), { contacts: [{ id: p.contacts[0].id, name: "Vaibhav Test Lande", isPrimary: true }] }, admin)));
  const after = await prisma.contact.findMany({ where: { partyId: p.id } });
  assert.deepEqual(after.map((c) => [c.id, c.name]), [[p.contacts[0].id, "Vaibhav Test Lande"]]);
  rejected(await call(api.parties.createParty({ name: "Vendor as salesperson", type: "CUSTOMER", salespersonId: 99999 }, admin)), 422, "salespersonId");
});

it("duplicate GSTIN is allowed but reported; the checksum is only enforced for a new or changed GSTIN", async () => {
  const { createParty, updateParty, partiesUsingGstin } = api.parties;
  const { prisma } = db;
  const g = gst("24", "AAHFD7712Q");
  const first = ok(await call(createParty({ name: "Branch Ahmedabad", type: "CUSTOMER", gstin: g }, admin)));
  const second = ok(await call(createParty({ name: "Branch Vatva", type: "CUSTOMER", gstin: g }, admin)));
  assert.notEqual(first.id, second.id, "same GSTIN, two parties (branches in one state)");
  assert.deepEqual((await partiesUsingGstin(g, first.id)).map((x) => x.id), [second.id]);

  const req = new NextRequest(`http://localhost/api/parties/check-gstin?gstin=${g.toLowerCase()}&excludeId=${first.id}`);
  const check = ok(await call(api.ext.mastersExt.get!(req, ["parties", "check-gstin"], admin) as Promise<Response | null>));
  assert.equal(check.valid, true);
  assert.equal(check.stateCode, 24);
  assert.equal(check.pan, "AAHFD7712Q");
  assert.deepEqual(check.parties.map((x: { id: number }) => x.id), [second.id]);
  const badReq = new NextRequest("http://localhost/api/parties/check-gstin?gstin=24AAHFD7712Q1ZK");
  const badCheck = ok(await call(api.ext.mastersExt.get!(badReq, ["parties", "check-gstin"], admin) as Promise<Response | null>));
  assert.equal(badCheck.valid, false);
  assert.match(badCheck.error, /check digit/);

  // A stored GSTIN from an import / older software that fails the checksum can still be edited around.
  const legacy = await prisma.party.create({ data: { code: "LEG-1", name: "Legacy Import", type: "CUSTOMER", gstin: "27AAKCS4821M1Z3", stateCode: 27, panNo: "AAKCS4821M" } });
  ok(await call(updateParty(String(legacy.id), { gstin: "27AAKCS4821M1Z3", nickName: "Legacy", city: "Pune" }, admin)));
  assert.equal((await prisma.party.findUniqueOrThrow({ where: { id: legacy.id } })).nickName, "Legacy");
  rejected(await call(updateParty(String(legacy.id), { gstin: "27AAKCS4821M1Z4" }, admin)), 422, "gstin");
  ok(await call(updateParty(String(legacy.id), { gstin: "27AAKCS4821M1ZW" }, admin)));

  // Clearing the GSTIN of a registered party switches it to Unregistered (no explicit type sent).
  ok(await call(updateParty(String(second.id), { gstin: "" }, admin)));
  const cleared = await prisma.party.findUniqueOrThrow({ where: { id: second.id } });
  assert.equal(cleared.gstin, null);
  assert.equal(cleared.gstRegType, "UNREGISTERED");
});

it("party type change is blocked once documents exist on the side being dropped", async () => {
  const { createParty, updateParty } = api.parties;
  const { prisma } = db;
  const c = ok(await call(createParty({ name: "Has Invoices", type: "CUSTOMER" }, admin)));
  await prisma.salesInvoice.create({ data: { number: "INV-TYPE-1", date: D("2026-12-01"), partyId: c.id, status: "ISSUED", total: 100 } });
  rejected(await call(updateParty(String(c.id), { type: "SUPPLIER" }, admin)), 409, "type");
  ok(await call(updateParty(String(c.id), { type: "BOTH" }, admin)));
  rejected(await call(updateParty(String(c.id), { code: "lower case!" }, admin)), 422, "code");
  ok(await call(updateParty(String(c.id), { code: "cust-has-inv" }, admin)));
  assert.equal((await prisma.party.findUniqueOrThrow({ where: { id: c.id } })).code, "CUST-HAS-INV");
});

it("IFSC lookup sends only the IFSC, caches answers and degrades to manual entry", async () => {
  const { lookupIfsc, clearIfscCache, mastersExt } = api.ext;
  const realFetch = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  let reply: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response("{}", { status: 500 });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    return reply(url, init);
  }) as typeof fetch;
  try {
    clearIfscCache();
    rejected(await call(lookupIfsc("SNHG1001234")), 422);
    assert.equal(calls.length, 0, "an invalid code never leaves the server");

    reply = async () => Response.json({ BANK: "Sinhagad Bank", BRANCH: "Bhosari", CITY: "Pune", DISTRICT: "Pune", STATE: "Maharashtra", ADDRESS: "MIDC Road", MICR: "411240012" });
    const viaRoute = ok(await call(mastersExt.get!(new NextRequest("http://localhost/api/lookup/ifsc/snhg0000476"), ["lookup", "ifsc", "snhg0000476"], admin) as Promise<Response | null>));
    assert.deepEqual(viaRoute, { ifsc: "SNHG0000476", bank: "Sinhagad Bank", branch: "Bhosari", city: "Pune", district: "Pune", state: "Maharashtra", address: "MIDC Road", micr: "411240012" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://ifsc.razorpay.com/SNHG0000476", "only the IFSC is in the request");
    assert.equal(calls[0].init?.body, undefined, "no request body");
    assert.equal(calls[0].init?.method ?? "GET", "GET");
    ok(await call(lookupIfsc("SNHG0000476")));
    assert.equal(calls.length, 1, "second lookup is served from the cache");

    reply = async () => new Response("Not Found", { status: 404 });
    rejected(await call(lookupIfsc("ABCD0000001")), 404);
    rejected(await call(lookupIfsc("ABCD0000001")), 404);
    assert.equal(calls.length, 2, "a miss is cached too");

    reply = async () => new Response("oops", { status: 503 });
    const down = await call(lookupIfsc("ABCD0000002"));
    rejected(down, 502);
    assert.match(down.body.error, /enter the bank name and branch yourself/);

    reply = async () => Response.json({ unexpected: true });
    rejected(await call(lookupIfsc("ABCD0000003")), 502);

    reply = async () => { throw new TypeError("fetch failed"); };
    const offline = await call(lookupIfsc("ABCD0000004"));
    rejected(offline, 502);
    assert.match(offline.body.error, /yourself/);

    // A hung directory is aborted after the timeout.
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      reply = (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
      const pending = call(lookupIfsc("ABCD0000005"));
      mock.timers.tick(6000);
      const timedOut = await pending;
      rejected(timedOut, 502);
      assert.match(timedOut.body.error, /timed out/);
    } finally {
      mock.timers.reset();
    }

    clearIfscCache();
    reply = async () => Response.json({ BANK: "Sinhagad Bank", BRANCH: "Bhosari" });
    ok(await call(lookupIfsc("SNHG0000476")));
    assert.equal(calls.filter((c) => c.url.endsWith("SNHG0000476")).length, 2, "clearIfscCache forgets cached answers");
  } finally {
    globalThis.fetch = realFetch;
    clearIfscCache();
  }

  // Routes and their permissions.
  const perm = mastersExt.permission!;
  assert.deepEqual(perm("GET", ["lookup", "ifsc", "SNHG0000476"]), { kind: "module", module: "parties", action: "write" });
  assert.deepEqual(perm("GET", ["parties", "check-gstin"]), { kind: "module", module: "parties", action: "write" });
  assert.deepEqual(perm("POST", ["items"]), { kind: "module", module: "items", action: "write" });
  assert.deepEqual(perm("PUT", ["items", "12"]), { kind: "module", module: "items", action: "write" });
  assert.equal(perm("GET", ["parties"]), undefined, "other routes stay with the core router");
  assert.equal(perm("DELETE", ["items", "12"]), undefined);
});

it("party statement and list balances agree: opening Dr/Cr, BOTH party, notes, on-account, aging", async () => {
  const { prisma } = db;
  const { buildPartyStatement, computePartyBalances, drCrOf } = api.ledger;
  const both = ok(await call(api.parties.createParty({ name: "Ledger Both", type: "BOTH", openingBalance: 1000, openingBalanceType: "DR" }, admin)));
  const partyId: number = both.id;
  const inv = await prisma.salesInvoice.create({
    data: { number: "INV-LED-1", date: D("2026-11-01"), dueDate: D("2026-11-15"), partyId, status: "PARTIALLY_PAID", total: 5000, amountPaid: 2000 },
  });
  await prisma.payment.create({
    data: { number: "RCT-LED-1", date: D("2026-11-10"), direction: "RECEIPT", partyId, amount: 2000, mode: "BANK", allocations: { create: [{ invoiceId: inv.id, amount: 2000 }] } },
  });
  const bill = await prisma.vendorBill.create({
    data: { number: "VB-LED-1", date: D("2026-11-05"), dueDate: D("2027-01-04"), partyId, status: "PARTIALLY_PAID", total: 3000, amountPaid: 1000 },
  });
  await prisma.payment.create({ data: { number: "PAY-LED-1", date: D("2026-11-20"), direction: "PAYMENT", partyId, vendorBillId: bill.id, amount: 1000, mode: "BANK" } });
  await prisma.payment.create({ data: { number: "PAY-LED-2", date: D("2026-11-25"), direction: "PAYMENT", partyId, amount: 500, mode: "UPI" } });
  await prisma.creditDebitNote.create({ data: { number: "CN-LED-1", kind: "CREDIT", date: D("2026-11-28"), partyId, refType: "VENDOR_BILL", amount: 200, status: "POSTED" } });
  await prisma.creditDebitNote.create({ data: { number: "DN-LED-1", kind: "DEBIT", date: D("2026-11-29"), partyId, refType: "INVOICE", amount: 150, status: "POSTED" } });
  await prisma.creditDebitNote.create({ data: { number: "CN-LED-X", kind: "CREDIT", date: D("2026-11-29"), partyId, refType: "INVOICE", amount: 999, status: "CANCELLED" } });

  const party = await prisma.party.findUniqueOrThrow({ where: { id: partyId } });
  const asOf = D("2026-12-24");
  const cust = await buildPartyStatement(prisma, party, "CUSTOMER", { asOf });
  // 1000 opening Dr + 5000 invoice + 150 debit note − 2000 receipt
  assert.equal(cust.closing, 4150);
  assert.equal(drCrOf("CUSTOMER", cust.closing), "Dr");
  assert.deepEqual(cust.lines.map((l) => l.kind), ["opening", "invoice", "receipt", "debit_note"]);
  assert.deepEqual(cust.lines.map((l) => l.balance), [1000, 6000, 4000, 4150]);
  assert.equal(cust.totalDebit, 6150);
  assert.equal(cust.totalCredit, 2000);
  assert.equal(cust.openDocs, 1);
  assert.equal(cust.aging.d60, 3000, "3000 open, 39 days past due");
  assert.equal(cust.overdue, 3000);

  const supp = await buildPartyStatement(prisma, party, "SUPPLIER", { asOf });
  // 3000 bill Cr − 1000 payment − 500 on-account − 200 supplier credit note (Dr Creditors)
  assert.equal(supp.closing, 1300);
  assert.equal(drCrOf("SUPPLIER", supp.closing), "Cr");
  assert.equal(supp.unapplied, 500);
  assert.equal(supp.aging.current, 2000, "bill not yet due");
  assert.equal(supp.overdue, 0);
  assert.ok(!supp.lines.some((l) => l.kind === "opening"), "a Dr opening of a BOTH party sits on the customer side only");

  const bf = await buildPartyStatement(prisma, party, "CUSTOMER", { asOf, from: D("2026-11-05") });
  assert.equal(bf.lines[0].kind, "brought_forward");
  assert.equal(bf.lines[0].debit, 6000, "opening + invoice before the period");
  assert.equal(bf.lines[0].balance, 6000);
  assert.equal(bf.closing, 4150);
  const upto = await buildPartyStatement(prisma, party, "CUSTOMER", { asOf, to: D("2026-11-05") });
  assert.equal(upto.closing, 6000, "later lines are left out");

  const crCustomer = ok(await call(api.parties.createParty({ name: "Advance Customer", type: "CUSTOMER", openingBalance: 700, openingBalanceType: "CR" }, admin)));
  const crParty = await prisma.party.findUniqueOrThrow({ where: { id: crCustomer.id } });
  const crStmt = await buildPartyStatement(prisma, crParty, "CUSTOMER", { asOf });
  assert.equal(crStmt.closing, -700);
  assert.equal(drCrOf("CUSTOMER", crStmt.closing), "Cr", "an advance from a customer shows as Cr");

  const balances = await computePartyBalances(prisma, [party, crParty], asOf);
  assert.deepEqual(balances.get(partyId), { receivable: 4150, payable: 1300, net: 2850, overdue: 3000, openInvoices: 1, openBills: 1 });
  assert.equal(balances.get(crParty.id)?.receivable, -700);
  assert.equal(balances.get(crParty.id)?.net, -700);
});

it("vendor scorecard reads GRNs and returns in the window, ignoring cancelled receipts", async () => {
  const { prisma } = db;
  const vendor = ok(await call(api.parties.createParty({ name: "Score Steel", type: "SUPPLIER" }, admin)));
  const item = await prisma.item.create({ data: { code: "SCORE-RM", name: "Score bar", type: "RAW_MATERIAL" } });
  const grn = (n: number, date: string, accepted: number, rejected: number, status: "ACCEPTED" | "CANCELLED" = "ACCEPTED") =>
    prisma.gRN.create({
      data: {
        number: `GRN-SC-${n}`, date: D(date), partyId: vendor.id, status,
        lines: { create: [{ itemId: item.id, qty: accepted + rejected, qtyAccepted: accepted, qtyRejected: rejected, rate: 10 }] },
      },
    });
  await grn(1, "2026-11-01", 90, 10);
  await grn(2, "2026-11-15", 100, 0);
  await grn(3, "2026-12-01", 100, 0);
  await grn(4, "2026-12-05", 0, 100, "CANCELLED");
  await grn(5, "2025-01-01", 0, 100); // outside the 365-day window
  const s = await api.score.vendorScorecard(prisma, vendor.id, D("2026-12-24"));
  assert.equal(s.receipts, 3);
  assert.equal(s.quality, 0.967, "290 of 300 accepted");
  assert.equal(s.delivery, null, "no PO dates");
  assert.equal(s.returns, 1);
  assert.ok(s.score !== null && s.score > 0.9);
  assert.equal(s.risk, "LOW");
});

it("item master: auto codes, extended fields, preferred vendor, guards and HSN approval", async () => {
  const { createItem, updateItem } = api.items;
  const { prisma } = db;
  const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
  const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
  const cat = await prisma.itemCategory.create({ data: { name: "Round Bar" } });
  const supplier = ok(await call(api.parties.createParty({ name: "Bar Supplier", type: "SUPPLIER" }, admin)));
  const customer = ok(await call(api.parties.createParty({ name: "Bar Customer", type: "CUSTOMER" }, admin)));

  const created = ok(await call(createItem({
    name: "EN8 Round Bar 25mm", type: "RAW_MATERIAL", categoryId: cat.id, uomId: pcs.id, hsnCode: "72284000", gstRate: 18,
    purchaseRate: 92, saleRate: 0, minStock: 150, maxStock: 800, reorderQty: 300, leadTimeDays: 10, standardCost: 94.5, mrp: "",
    weightKg: 3.85, metal: "EN8", shape: "Round", size: "25 mm", partNo: "RB-EN8-25", drawingNo: "IS 1570", brand: "Any mill",
    barcode: "SFB 0100 102", altUom: "KG", altFactor: 3.85, rack: "RM-A2", qcRequired: true, remarks: "MTC with every heat",
    preferredVendorId: supplier.id,
  }, admin)));
  assert.match(created.code, /^RM-\d{4}$/, "auto code from the type");
  assert.equal(created.hsnPendingApproval, undefined);
  const item = await prisma.item.findUniqueOrThrow({ where: { id: created.id } });
  assert.equal(item.hsnCode, "72284000", "an approver writes the HSN directly");
  assert.equal(item.barcode, "SFB0100102", "spaces removed from the barcode");
  assert.equal(Number(item.maxStock), 800);
  assert.equal(Number(item.reorderQty), 300);
  assert.equal(item.leadTimeDays, 10);
  assert.equal(Number(item.standardCost), 94.5);
  assert.equal(item.mrp, null, "blank number = not set");
  assert.equal(item.altUom, "KG");
  assert.equal(Number(item.altFactor), 3.85);
  assert.equal(item.qcRequired, true);
  assert.equal(item.preferredVendorId, supplier.id);
  const firstHistory = await prisma.itemRateHistory.findMany({ where: { itemId: item.id } });
  assert.deepEqual(firstHistory.map((h) => h.source), ["CREATE"]);
  assert.equal(await prisma.hsnTask.count({ where: { itemId: item.id } }), 0);

  const fg = ok(await call(createItem({ name: "Valve body", type: "FINISHED", uomId: pcs.id, hsnUrgency: "URGENT" }, admin)));
  assert.match(fg.code, /^FG-\d{4}$/);
  const task = await prisma.hsnTask.findFirstOrThrow({ where: { itemId: fg.id } });
  assert.equal(task.status, "PENDING", "no HSN → a request opens");
  assert.equal(task.urgency, "URGENT");

  const proposed = ok(await call(createItem({ name: "Proposed HSN", type: "CONSUMABLE", hsnCode: "34031900" }, staff)));
  assert.equal(proposed.hsnPendingApproval, true, "a non-approver only proposes the HSN");
  assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: proposed.id } })).hsnCode, null);
  const sub = await prisma.hsnTask.findFirstOrThrow({ where: { itemId: proposed.id } });
  assert.equal(sub.status, "SUBMITTED");
  assert.equal(sub.hsn, "34031900");

  rejected(await call(createItem({ name: "Customer as vendor", type: "RAW_MATERIAL", preferredVendorId: customer.id }, admin)), 422, "preferredVendorId");
  rejected(await call(createItem({ name: "Max below min", type: "RAW_MATERIAL", minStock: 50, maxStock: 10 }, admin)), 422, "maxStock");
  rejected(await call(createItem({ name: "Alt without factor", type: "RAW_MATERIAL", altUom: "KG" }, admin)), 422, "altFactor");
  rejected(await call(createItem({ name: "Zero factor", type: "RAW_MATERIAL", altUom: "KG", altFactor: 0 }, admin)), 422, "altFactor");
  rejected(await call(createItem({ name: "Barcode clash", type: "RAW_MATERIAL", barcode: "SFB0100102" }, admin)), 409, "barcode");
  rejected(await call(createItem({ name: "Dup code", type: "RAW_MATERIAL", code: created.code }, admin)), 409, "code");
  rejected(await call(createItem({ name: "Half day", type: "RAW_MATERIAL", leadTimeDays: 1.5 }, admin)), 422, "leadTimeDays");
  rejected(await call(createItem({ name: "Bad HSN", type: "RAW_MATERIAL", hsnCode: "12" }, admin)), 422, "hsnCode");
  rejected(await call(createItem({ name: "Bad unit", type: "RAW_MATERIAL", uomId: 99999 }, admin)), 422, "uomId");
  rejected(await call(createItem({ name: "", type: "RAW_MATERIAL" }, admin)), 422, "name");

  // Rates edited → MANUAL history row; the unit is locked once stock has moved.
  ok(await call(updateItem(String(item.id), { purchaseRate: 96, saleRate: 120, rack: "RM-A3" }, admin)));
  const history = await prisma.itemRateHistory.findMany({ where: { itemId: item.id }, orderBy: { id: "asc" } });
  assert.deepEqual(history.map((h) => [h.source, Number(h.purchaseRate), Number(h.saleRate)]), [["CREATE", 92, 0], ["MANUAL", 96, 120]]);
  ok(await call(updateItem(String(item.id), { uomId: kg.id, altUom: "", altFactor: "" }, admin)));
  const wh = await prisma.warehouse.create({ data: { code: "WH-T", name: "Test store" } });
  await prisma.stockLedger.create({ data: { itemId: item.id, warehouseId: wh.id, date: D("2026-12-01"), refType: "OPENING", qtyIn: 10, balance: 10 } });
  rejected(await call(updateItem(String(item.id), { uomId: pcs.id }, admin)), 409, "uomId");
  ok(await call(updateItem(String(item.id), { uomId: kg.id, name: "EN8 Round Bar 25 mm" }, admin)));
  // An inactive vendor can stay preferred, but cannot be newly chosen.
  await prisma.party.update({ where: { id: supplier.id }, data: { isActive: false } });
  ok(await call(updateItem(String(item.id), { preferredVendorId: supplier.id, remarks: "still fine" }, admin)));
  rejected(await call(updateItem(String(fg.id), { preferredVendorId: supplier.id }, admin)), 422, "preferredVendorId");
});
