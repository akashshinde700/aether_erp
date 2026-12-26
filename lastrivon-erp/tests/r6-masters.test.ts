import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/**
 * Round 6 · masters: UOM and item-category masters (guards, depth, cycles), standard GST rates,
 * opening stock on item create, store consumption issues (GL Dr 5350 / Cr 1300 and the return),
 * sales / purchase registers (net of credit notes, cancelled left out), lead numbering, lead →
 * customer conversion with a GSTIN, and CRM task types.
 */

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
function rejected(result: CallResult, status: number, match?: RegExp, field?: string): Json {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message is returned");
  if (match) assert.match(String(result.body.error), match);
  if (field) assert.equal(result.body.field, field, `field of: ${result.body.error}`);
  return result.body;
}
const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

let db: TestDb;
let admin: SessionUser;
let api: {
  masters: typeof import("../src/server/api/itemMasters");
  tree: typeof import("../src/lib/categoryTree");
  items: typeof import("../src/server/api/items");
  issue: typeof import("../src/server/api/issueSlipFlow");
  consumption: typeof import("../src/server/api/storeConsumption");
  registers: typeof import("../src/server/api/registers");
  crm: typeof import("../src/server/api/crm");
  pm: typeof import("../src/lib/partyMaster");
  gstTally: typeof import("../src/lib/gst-tally");
  reportCentre: typeof import("../src/lib/reportCentre");
};
const accounts: Record<string, number> = {};

before(async () => {
  db = await setupPrismaTestDb();
  const a = await db.prisma.user.create({ data: { email: "r6-admin@test.example.com", name: "R6 Admin", passwordHash: "x", role: "ADMIN" } });
  admin = { id: a.id, email: a.email, name: a.name, role: "ADMIN" };
  await db.prisma.company.create({ data: { name: "R6 Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
  for (const [code, name, type, isGroup] of [
    ["1300", "Stock", "ASSET", false], ["3200", "Opening Balance Equity", "EQUITY", false], ["5000", "Expenses", "EXPENSE", true],
  ] as const) accounts[code] = (await db.prisma.account.create({ data: { code, name, type, isGroup } })).id;
  api = {
    masters: await import("../src/server/api/itemMasters"),
    tree: await import("../src/lib/categoryTree"),
    items: await import("../src/server/api/items"),
    issue: await import("../src/server/api/issueSlipFlow"),
    consumption: await import("../src/server/api/storeConsumption"),
    registers: await import("../src/server/api/registers"),
    crm: await import("../src/server/api/crm"),
    pm: await import("../src/lib/partyMaster"),
    gstTally: await import("../src/lib/gst-tally"),
    reportCentre: await import("../src/lib/reportCentre"),
  };
});
after(async () => {
  await db?.cleanup();
});

async function journalOf(narrationPart: string) {
  const entries = await db.prisma.journalEntry.findMany({
    where: { narration: { contains: narrationPart } }, include: { lines: { include: { account: true } } }, orderBy: { id: "asc" },
  });
  return entries.map((e) => ({
    debit: Number(e.totalDebit), credit: Number(e.totalCredit),
    lines: e.lines.map((l) => ({ code: l.account.code, debit: Number(l.debit), credit: Number(l.credit) })),
  }));
}

it("UOM master: code upper-cased and unique, inactive units refused on items, a used unit cannot be deleted", async () => {
  const { createUom, updateUom, deleteUom, listUoms } = api.masters;
  const { prisma } = db;
  const kg = ok(await call(createUom({ code: " kg ", name: "Kilogram" }, admin)));
  assert.equal((await prisma.uom.findUniqueOrThrow({ where: { id: kg.id } })).code, "KG");
  rejected(await call(createUom({ code: "KG", name: "Kilo again" }, admin)), 409, /already/i);
  rejected(await call(createUom({ code: "", name: "No code" }, admin)), 422);
  rejected(await call(createUom({ code: "BAD CODE!", name: "Spaces" }, admin)), 422);
  const box = ok(await call(createUom({ code: "BOX", name: "Box" }, admin)));
  rejected(await call(updateUom(String(box.id), { code: "kg" }, admin)), 409);

  const item = ok(await call(api.items.createItem({ name: "Round bar EN8", type: "RAW_MATERIAL", uomId: kg.id }, admin)));
  ok(await call(updateUom(String(kg.id), { isActive: false }, admin)));
  rejected(await call(api.items.createItem({ name: "Another bar", type: "RAW_MATERIAL", uomId: kg.id }, admin)), 422, /inactive/, "uomId");
  // An item already on the unit keeps it when saved again.
  ok(await call(api.items.updateItem(String(item.id), { name: "Round bar EN8 (bright)", uomId: kg.id }, admin)));
  // Documents keep the code as text: a used unit keeps its code (the name can change), an unused one may be recoded.
  rejected(await call(updateUom(String(kg.id), { code: "KGS" }, admin)), 409, /code cannot change/);
  ok(await call(updateUom(String(kg.id), { name: "Kilogram" }, admin)));
  ok(await call(updateUom(String(box.id), { code: "BX" }, admin)));
  rejected(await call(deleteUom(String(kg.id), admin)), 409, /deactivate it instead/);
  ok(await call(deleteUom(String(box.id), admin)));
  const rows = await listUoms();
  assert.deepEqual(rows.map((r) => [r.code, r.isActive, r.items]), [["KG", false, 1]]);
  ok(await call(updateUom(String(kg.id), { isActive: true }, admin)));
});

it("item categories: unique names, at most 3 levels, no cycles, used categories cannot be deleted", async () => {
  const { createCategory, updateCategory, deleteCategory, listCategories } = api.masters;
  const steel = ok(await call(createCategory({ name: "Steel" }, admin)));
  const bars = ok(await call(createCategory({ name: "Bars", parentId: steel.id }, admin)));
  const round = ok(await call(createCategory({ name: "Round bars", parentId: bars.id }, admin)));
  rejected(await call(createCategory({ name: "Too deep", parentId: round.id }, admin)), 422, /level|deep|3/i);
  rejected(await call(createCategory({ name: "steel" }, admin)), 409);
  rejected(await call(updateCategory(String(steel.id), { parentId: round.id }, admin)), 422, /under itself/);
  rejected(await call(updateCategory(String(steel.id), { parentId: steel.id }, admin)), 422, /under itself/);

  // A two-level branch cannot go under a second-level category (it would need four levels).
  const tools = ok(await call(createCategory({ name: "Tools" }, admin)));
  const drills = ok(await call(createCategory({ name: "Drills", parentId: tools.id }, admin)));
  rejected(await call(updateCategory(String(tools.id), { parentId: bars.id }, admin)), 422);
  ok(await call(updateCategory(String(tools.id), { parentId: steel.id }, admin)));
  ok(await call(updateCategory(String(tools.id), { parentId: null }, admin)));

  const list = await listCategories();
  const byName = new Map(list.map((c) => [c.name, c]));
  assert.equal(byName.get("Round bars")?.path, "Steel › Bars › Round bars");
  assert.equal(byName.get("Round bars")?.depth, 3);
  assert.deepEqual([...api.tree.descendantIds(list, steel.id)].sort((x, y) => x - y), [steel.id, bars.id, round.id].sort((x, y) => x - y));

  // Deactivated parent: its children are not offered for new items.
  ok(await call(updateCategory(String(steel.id), { isActive: false }, admin)));
  assert.equal((await listCategories()).find((c) => c.id === round.id)?.selectable, false);
  rejected(await call(api.items.createItem({ name: "Inactive cat item", type: "RAW_MATERIAL", categoryId: steel.id }, admin)), 422, /inactive/, "categoryId");
  ok(await call(updateCategory(String(steel.id), { isActive: true }, admin)));

  ok(await call(api.items.createItem({ name: "Bright bar 20", type: "RAW_MATERIAL", categoryId: round.id }, admin)));
  rejected(await call(deleteCategory(String(bars.id), admin)), 409);
  rejected(await call(deleteCategory(String(round.id), admin)), 409);
  ok(await call(deleteCategory(String(drills.id), admin)));
});

it("GST rate: standard rates pass, another rate needs the non-standard confirmation", async () => {
  assert.ok(api.gstTally.STANDARD_GST_RATES.includes(18));
  assert.equal(api.gstTally.isStandardGstRate(17), false);
  rejected(await call(api.items.createItem({ name: "Odd rate", type: "CONSUMABLE", gstRate: 17 }, admin)), 400, /not a standard GST rate/, "gstRate");
  const odd = ok(await call(api.items.createItem({ name: "Odd rate ok", type: "CONSUMABLE", gstRate: 17, nonStandardGstRate: true }, admin)));
  assert.equal(Number((await db.prisma.item.findUniqueOrThrow({ where: { id: odd.id } })).gstRate), 17);
  ok(await call(api.items.createItem({ name: "Std rate", type: "CONSUMABLE", gstRate: 12 }, admin)));
  // Saving the item again without touching its odd rate needs no new confirmation.
  ok(await call(api.items.updateItem(String(odd.id), { name: "Odd rate ok (renamed)", gstRate: 17 }, admin)));
});

let store = 0;
let consumable = 0;
it("opening stock on item create posts an OPENING stock entry and Dr Stock / Cr Opening Equity", async () => {
  const { prisma } = db;
  store = (await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } })).id;
  await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Bay" } });
  const created = ok(await call(api.items.createItem({
    name: "Cutting oil", type: "CONSUMABLE", purchaseRate: 50, openingQty: 10, openingWarehouseId: store, openingRate: 50, openingDate: "2026-12-01",
  }, admin)));
  consumable = created.id;
  assert.ok(created.openingEntry?.number, "the response names the opening entry");
  const entry = await prisma.stockEntry.findFirstOrThrow({ where: { number: created.openingEntry.number } });
  assert.equal(entry.type, "OPENING");
  assert.equal(entry.status, "POSTED");
  assert.equal(entry.date.toISOString().slice(0, 10), "2026-12-01");
  const moves = await prisma.stockLedger.findMany({ where: { itemId: consumable } });
  assert.deepEqual(moves.map((m) => [Number(m.qtyIn), m.warehouseId]), [[10, store]]);
  const lines = await prisma.journalLine.findMany({ where: { account: { code: { in: ["1300", "3200"] } } }, include: { account: true } });
  assert.equal(lines.filter((l) => l.account.code === "1300").reduce((s, l) => s + Number(l.debit), 0), 500);
  assert.equal(lines.filter((l) => l.account.code === "3200").reduce((s, l) => s + Number(l.credit), 0), 500);

  rejected(await call(api.items.createItem({ name: "Negative opening", type: "CONSUMABLE", openingQty: -1, openingWarehouseId: store }, admin)), 422, undefined, "openingQty");
  rejected(await call(api.items.createItem({ name: "No warehouse", type: "CONSUMABLE", openingQty: 5 }, admin)), 422, undefined, "openingWarehouseId");
  rejected(await call(api.items.createItem({ name: "Opening service", type: "SERVICE", openingQty: 1, openingWarehouseId: store }, admin)), 422);
  assert.equal(await prisma.item.count({ where: { name: { in: ["Negative opening", "No warehouse", "Opening service"] } } }), 0, "a refused opening creates no item");
});

it("consumption issue: department required, Dr Stores & Consumables / Cr Stock, the unused return reverses it", async () => {
  const { prisma } = db;
  const maint = await prisma.department.create({ data: { code: "MNT", name: "Maintenance" } });
  const base = { purpose: "CONSUMPTION", warehouseId: store, date: "2026-12-10", lines: [{ itemId: consumable, qty: 4 }] };
  rejected(await call(api.issue.createIssueSlipGated({ ...base, departmentId: undefined }, admin)), 422, /department/);
  rejected(await call(api.issue.createIssueSlipGated({ ...base, departmentId: maint.id, lines: [{ itemId: consumable, qty: 40 }] }, admin)), 409, /stock|available/i);
  rejected(await call(api.issue.createIssueSlipGated({ ...base, purpose: "SCRAP", departmentId: maint.id }, admin)), 422, /purpose/i);

  const slip = ok(await call(api.issue.createIssueSlipGated({ ...base, departmentId: maint.id, equipment: "Lathe 2" }, admin)));
  assert.equal(slip.value, 200);
  const row = await prisma.issueSlip.findUniqueOrThrow({ where: { id: slip.id }, include: { lines: true } });
  assert.equal(row.purpose, "CONSUMPTION");
  assert.equal(row.departmentId, maint.id);
  assert.equal(row.bay, null, "no bay needed");
  const out = await prisma.stockLedger.findMany({ where: { refType: "ISSUE_SLIP_OUT", refId: slip.id } });
  assert.deepEqual(out.map((m) => [Number(m.qtyOut), m.warehouseId]), [[4, store]]);
  assert.equal(await prisma.stockLedger.count({ where: { refId: slip.id, refType: { in: ["ISSUE_SLIP_IN", "BAY_CONSUME"] } } }), 0, "nothing moves to the bay");

  const [issued] = await journalOf(`Store issue ${slip.number} to`);
  assert.equal(issued.debit, issued.credit, "balanced");
  assert.deepEqual(issued.lines.sort((a, b) => a.code.localeCompare(b.code)), [
    { code: "1300", debit: 0, credit: 200 }, { code: "5350", debit: 200, credit: 0 },
  ]);
  const acc = await prisma.account.findUniqueOrThrow({ where: { code: "5350" } });
  assert.equal(acc.parentId, accounts["5000"], "created under Expenses");

  // Price changes after the issue do not change what the return reverses.
  await prisma.item.update({ where: { id: consumable }, data: { purchaseRate: 80 } });
  const line = row.lines[0];
  ok(await call(api.issue.consumeIssueSlip(slip.id, { qty: { [String(line.id)]: 3 } }, admin)));
  const back = await prisma.stockLedger.findMany({ where: { refType: "ISSUE_SLIP_RETURN", refId: slip.id } });
  assert.deepEqual(back.map((m) => [Number(m.qtyIn), m.warehouseId]), [[1, store]]);
  const [ret] = await journalOf(`Store issue ${slip.number} return`);
  assert.deepEqual(ret.lines.sort((a, b) => a.code.localeCompare(b.code)), [
    { code: "1300", debit: 50, credit: 0 }, { code: "5350", debit: 0, credit: 50 },
  ]);

  const rep = await api.consumption.consumptionReport({ from: "2026-12-01", to: "2026-12-31" });
  assert.equal(rep.slips, 1);
  assert.deepEqual(rep.departments.map((d) => [d.department, d.issuedValue, d.returnedValue, d.value]), [["Maintenance", 200, 50, 150]]);
  assert.deepEqual(rep.items.map((i) => [i.issued, i.returned, i.net, i.value]), [[4, 1, 3, 150]]);
  assert.equal((await api.consumption.consumptionReport({ from: "2026-11-01", to: "2026-11-30" })).slips, 0);
  await prisma.item.update({ where: { id: consumable }, data: { purchaseRate: 50 } });
});

it("sales and purchase registers: net of credit notes, cancelled and draft documents left out, RCM flagged", async () => {
  const { prisma } = db;
  const customer = await prisma.party.create({ data: { code: "C-R6", name: "Register Customer", type: "CUSTOMER", stateCode: 27, gstin: "27AAACR1234F1ZX" } });
  const vendor = await prisma.party.create({ data: { code: "S-R6", name: "Gujarat Vendor", type: "SUPPLIER", stateCode: 24 } });
  const item = await prisma.item.create({ data: { code: "FG-R6", name: "Flange", type: "FINISHED", hsnCode: "73079190" } });
  const line = (qty: number, rate: number) => ({ itemId: item.id, description: "Flange", qty, rate, amount: qty * rate, gstRate: 18, hsnCode: "73079190" });
  const inv = await prisma.salesInvoice.create({
    data: {
      number: "INV-R6-1", date: D("2026-12-05"), partyId: customer.id, status: "ISSUED", salespersonId: admin.id,
      subtotal: 1000, cgst: 99, sgst: 99, total: 1298, lines: { create: [line(10, 100)] },
    },
  });
  // Cancelled (status) and voided (cancelledAt) invoices, and a draft, are not sales.
  await prisma.salesInvoice.create({ data: { number: "INV-R6-2", date: D("2026-12-06"), partyId: customer.id, status: "CANCELLED", subtotal: 500, cgst: 45, sgst: 45, total: 590, lines: { create: [line(5, 100)] } } });
  await prisma.salesInvoice.create({ data: { number: "INV-R6-3", date: D("2026-12-06"), partyId: customer.id, status: "DRAFT", subtotal: 500, cgst: 45, sgst: 45, total: 590, lines: { create: [line(5, 100)] } } });
  await prisma.salesInvoice.create({ data: { number: "INV-R6-4", date: D("2026-12-07"), partyId: customer.id, status: "ISSUED", cancelledAt: new Date(), subtotal: 500, cgst: 45, sgst: 45, total: 590, lines: { create: [line(5, 100)] } } });
  const invLine = await prisma.salesInvoiceLine.findFirstOrThrow({ where: { invoiceId: inv.id } });
  const sr = await prisma.salesReturn.create({
    data: {
      number: "SR-R6-1", date: D("2026-12-15"), invoiceId: inv.id, partyId: customer.id, status: "PROCESSED", subtotal: 200, cgst: 18, sgst: 18, total: 236,
      lines: { create: [{ itemId: item.id, invoiceLineId: invLine.id, qty: 2, rate: 100, gstRate: 18, amount: 200 }] },
    },
  });
  await prisma.creditDebitNote.create({
    data: {
      number: "CN-R6-1", kind: "CREDIT", date: D("2026-12-15"), partyId: customer.id, refType: "SALES_RETURN", refId: sr.id, refNo: sr.number,
      amount: 236, subtotal: 200, cgst: 18, sgst: 18, side: "CUSTOMER", status: "POSTED", salesReturnId: sr.id,
    },
  });

  // INV-R6-1 is ₹1,100 taxable (₹100 of header freight the lines do not explain): freight is its own row.
  const byCustomer = await api.registers.salesRegister({ from: "2026-12-01", to: "2026-12-31", group: "customer" });
  assert.equal(byCustomer.rows.length, 1);
  const c = byCustomer.rows[0];
  assert.equal(c.label, "Register Customer");
  assert.deepEqual([c.docs, c.notes], [1, 1]);
  assert.equal(c.taxable, 900, "1100 invoiced − 200 credited");
  assert.equal(r2(c.cgst + c.sgst), r2(198 - 36));
  assert.equal(c.igst, 0);
  assert.equal(c.total, r2(900 + 198 - 36));
  assert.equal(byCustomer.summary.invoicedTaxable, 1100);
  assert.equal(byCustomer.summary.creditTaxable, 200);

  const byItem = await api.registers.salesRegister({ from: "2026-12-01", to: "2026-12-31", group: "item" });
  const flange = byItem.rows.find((r) => r.label === "FG-R6");
  assert.ok(flange);
  assert.equal(flange.qty, 8, "10 sold − 2 returned");
  assert.equal(flange.taxable, 800);
  assert.deepEqual(byItem.rows.map((r) => [r.label, r.taxable]), [["FG-R6", 800], ["Freight & other charges", 100]]);
  const byHsn = await api.registers.salesRegister({ from: "2026-12-01", to: "2026-12-31", group: "hsn" });
  assert.deepEqual(byHsn.rows.map((r) => r.label), ["73079190", "Freight & other charges"]);
  const bySp = await api.registers.salesRegister({ from: "2026-12-01", to: "2026-12-31", group: "salesperson" });
  assert.deepEqual(bySp.rows.map((r) => [r.label, r.taxable]), [["R6 Admin", 900]], "the note keeps its invoice's salesperson");
  // Return in a later period: only the note is in it.
  const jan = await api.registers.salesRegister({ from: "2026-12-10", to: "2026-12-31", group: "month" });
  assert.deepEqual(jan.rows.map((r) => [r.label, r.taxable, r.qty]), [["2026-12", -200, -2]]);

  const csv = api.registers.registerCsv(byCustomer, "sales");
  assert.ok(csv.startsWith('\uFEFF"Customer","Details","Invoices","Notes","Qty","Taxable","CGST","SGST","IGST","Total"\r\n'));
  assert.ok(csv.endsWith('\r\n"Total","","1","1","8","900.00","81.00","81.00","0.00","1062.00"'));

  await prisma.vendorBill.create({
    data: {
      number: "VB-R6-1", date: D("2026-12-08"), partyId: vendor.id, status: "POSTED", subtotal: 1000, gstTotal: 180, total: 1180, isReverseCharge: true,
      lines: { create: [{ description: "Flange blanks", qty: 10, rate: 100, amount: 1000, gstRate: 18, itemId: item.id }] },
    },
  });
  await prisma.vendorBill.create({
    data: { number: "VB-R6-2", date: D("2026-12-09"), partyId: vendor.id, status: "DRAFT", subtotal: 500, gstTotal: 90, total: 590, lines: { create: [{ description: "Draft", qty: 1, rate: 500, amount: 500, gstRate: 18 }] } },
  });
  const pr = await api.registers.purchaseRegister({ from: "2026-12-01", to: "2026-12-31", group: "vendor" });
  assert.equal(pr.rows.length, 1);
  assert.deepEqual([pr.rows[0].taxable, pr.rows[0].cgst, pr.rows[0].sgst, pr.rows[0].igst, pr.rows[0].total], [1000, 0, 0, 180, 1180], "inter-state → IGST");
  assert.deepEqual([pr.rows[0].rcmTaxable, pr.rows[0].rcmBills, pr.summary.rcmBills], [1000, 1, 1]);
  assert.match(api.registers.registerCsv(pr, "purchase"), /"RCM taxable","RCM bills"/);

  rejected(await call(api.registers.registerResponse("sales", new URLSearchParams({ from: "2026-12-31", to: "2026-12-01" }))), 400);
  const res = await api.registers.registerResponse("purchase", new URLSearchParams({ from: "2026-12-01", to: "2026-12-31", format: "csv" }));
  assert.match(res.headers.get("content-type") ?? "", /text\/csv/);
});

it("report centre lists the registers for roles with report access only", () => {
  const hrefs = (role: string) => api.reportCentre.reportCentreFor(role).flatMap((g) => g.links.map((l) => l.href));
  const adminLinks = hrefs("ADMIN");
  for (const h of ["/reports/sales-register", "/reports/purchase-register", "/reports/consumption", "/reports/trial-balance"]) assert.ok(adminLinks.includes(h), h);
  assert.ok(!adminLinks.includes("/reports"), "the centre does not list itself");
  assert.ok(!hrefs("OPERATOR").includes("/reports/sales-register"));
});

it("CRM: every lead gets a LEAD number, annual revenue is kept, conversion takes the GSTIN, tasks have a type", async () => {
  const { createCrm, updateCrm, crmAction } = api.crm;
  const { prisma } = db;
  const yy = String(new Date().getFullYear()).slice(2);
  const l1 = ok(await call(createCrm("leads", { name: "Sanjay Patil", company: "Patil Pumps", phone: "9822011111", annualRevenue: "25000000" }, admin)));
  const l2 = ok(await call(createCrm("leads", { name: "Meera Shah", company: "Shah Valves", phone: "9822022222" }, admin)));
  const lead1 = await prisma.lead.findUniqueOrThrow({ where: { id: l1.id } });
  const lead2 = await prisma.lead.findUniqueOrThrow({ where: { id: l2.id } });
  assert.match(lead1.number ?? "", new RegExp(`^LEAD-(${yy}|\\d{2})-\\d{5}$`));
  assert.notEqual(lead1.number, lead2.number);
  assert.equal(Number(lead1.annualRevenue), 25000000);
  ok(await call(updateCrm("leads", String(l2.id), { annualRevenue: 1200000 }, admin)));
  assert.equal(Number((await prisma.lead.findUniqueOrThrow({ where: { id: l2.id } })).annualRevenue), 1200000);

  const pan = "AABCP1234K";
  const gstin = `27${pan}1Z${api.pm.gstinCheckChar(`27${pan}1Z`)}`;
  const badGstin = gstin.slice(0, 14) + (gstin[14] === "A" ? "B" : "A");
  rejected(await call(crmAction("leads", l1.id, "convert", { createParty: true, createDeal: false, gstin: badGstin }, admin)), 422, /check digit/);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: l1.id } })).status, "NOT_CONTACTED", "a refused conversion changes nothing");
  rejected(await call(crmAction("leads", l1.id, "convert", { createParty: true, createDeal: false, gstRegType: "REGULAR" }, admin)), 422, /needs a GSTIN/);
  const conv = ok(await call(crmAction("leads", l1.id, "convert", { createParty: true, createDeal: false, gstin: gstin.toLowerCase() }, admin)));
  const party = await prisma.party.findUniqueOrThrow({ where: { id: conv.partyId } });
  assert.deepEqual([party.gstin, party.stateCode, party.panNo, party.gstRegType], [gstin, 27, pan, "REGULAR"]);

  const conv2 = ok(await call(crmAction("leads", l2.id, "convert", { createParty: true, createDeal: false }, admin)));
  const plain = await prisma.party.findUniqueOrThrow({ where: { id: conv2.partyId } });
  assert.deepEqual([plain.gstin, plain.gstRegType], [null, "UNREGISTERED"], "blank GSTIN keeps today's default");

  const call1 = ok(await call(createCrm("crm-tasks", { subject: "Call Sanjay", type: "CALL" }, admin)));
  assert.equal((await prisma.crmTask.findUniqueOrThrow({ where: { id: call1.id } })).type, "CALL");
  const plainTask = ok(await call(createCrm("crm-tasks", { subject: "Prepare offer" }, admin)));
  assert.equal((await prisma.crmTask.findUniqueOrThrow({ where: { id: plainTask.id } })).type, "TASK");
  ok(await call(updateCrm("crm-tasks", String(plainTask.id), { type: "MEETING" }, admin)));
  assert.equal((await prisma.crmTask.findUniqueOrThrow({ where: { id: plainTask.id } })).type, "MEETING");
  rejected(await call(createCrm("crm-tasks", { subject: "Bad type", type: "FAX" }, admin)), 400, /type/);
});

const r2 = (n: number) => Math.round(n * 100) / 100;
