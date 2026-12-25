import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { bomOptionLabel, bomSelectOptions } from "../src/app/(dashboard)/production/new/bomOptions";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Round-1 integration (core): a delivery challan billed into an invoice blocks a second shipment
// through a dispatch challan; production batches from an inactive alternate BOM; the dead BOM
// create path; list pages that dashboards / item links open pre-filtered.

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
function rejected(result: CallResult, status: number, pattern?: RegExp): string {
  assert.equal(result.status, status, JSON.stringify(result.body));
  const message = String(result.body.error ?? "");
  assert.ok(message, "a refusal says why");
  if (pattern) assert.match(message, pattern);
  return message;
}

const admin: SessionUser = { id: 1, email: "core-admin@test", name: "Core Admin", role: "ADMIN" };
const src = (...parts: string[]) => fs.readFileSync(path.resolve(__dirname, "..", "src", ...parts), "utf8");

let db: TestDb;
// Loaded after the test DB is set up: these modules reach @/lib/db, which must bind to the test database.
let documents: typeof import("../src/server/api/documents");
let actions: typeof import("../src/server/api/actions");
let dc: typeof import("../src/server/api/deliveryChallans");
let stock: typeof import("../src/lib/stock");
let format: typeof import("../src/lib/format");

before(async () => {
  db = await setupPrismaTestDb();
  documents = await import("../src/server/api/documents");
  actions = await import("../src/server/api/actions");
  dc = await import("../src/server/api/deliveryChallans");
  stock = await import("../src/lib/stock");
  format = await import("../src/lib/format");
});
after(async () => {
  await db?.cleanup();
});

describe("a delivery challan billed into an invoice blocks a second shipment", () => {
  it("refuses a dispatch of goods the billed challan already delivered, and allows the rest", async () => {
    const { prisma } = db;
    const { createDoc, billedChallanQtyByItem } = documents;
    const { runAction } = actions;
    const { todayISO, businessDay } = format;

    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"],
      ["2100", "Creditors", "LIABILITY"], ["2110", "GRN Clearing", "LIABILITY"],
      ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"], ["2230", "Output IGST", "LIABILITY"],
      ["4100", "Sales", "INCOME"], ["5100", "Purchases", "EXPENSE"], ["5790", "Round Off", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "Core Test Works", gstin: "27AAAAA0000A1Z5", stateCode: 27, addressLine: "Plot 4", city: "Pune" } });
    const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
    await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const fg = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
    await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } });
    const customer = await prisma.party.create({
      data: { code: "C-CORE", name: "Fictional Pumps Pvt Ltd", type: "CUSTOMER", stateCode: 27, addressLine: "Road 2", city: "Pune", pincode: "411001" },
    });
    const itemA = await prisma.item.create({ data: { code: "FG-CORE-A", name: "Valve body", type: "FINISHED", uomId: pcs.id, hsnCode: "8481", gstRate: 18, saleRate: 1000, purchaseRate: 400 } });
    const itemB = await prisma.item.create({ data: { code: "FG-CORE-B", name: "Valve bonnet", type: "FINISHED", uomId: pcs.id, hsnCode: "8481", gstRate: 18, saleRate: 500, purchaseRate: 200 } });
    const past = new Date(businessDay().getTime() - 20 * 86_400_000);
    await stock.postMovement({ itemId: itemA.id, warehouseId: fg.id, date: past, refType: "OPENING", qtyIn: 100 }, prisma);
    await stock.postMovement({ itemId: itemB.id, warehouseId: fg.id, date: past, refType: "OPENING", qtyIn: 50 }, prisma);

    const today = todayISO();
    const inDays = (n: number) => new Date(businessDay().getTime() + n * 86_400_000).toISOString().slice(0, 10);
    const createChallan = (body: Record<string, unknown>) => call(dc.createDeliveryChallan({ partyId: customer.id, date: today, warehouseId: fg.id, ...body }, admin));
    const challanAction = (id: number, action: string, body: Record<string, unknown> = {}) => call(dc.deliveryChallanAction(id, action, body, admin));
    const invoice = async (lines: { itemId: number; qty: number; rate: number }[]) => {
      const created = ok(await call(createDoc("invoices", {
        partyId: customer.id, date: today, lines: lines.map((l) => ({ ...l, description: "Goods", gstRate: 18 })),
      }, admin)));
      ok(await call(runAction("invoices", created.id, "issue", undefined, {}, admin)));
      return prisma.salesInvoice.findUniqueOrThrow({ where: { id: created.id } });
    };
    const dispatch = (invoiceId: number, lines: { itemId: number; qty: number }[]) =>
      call(createDoc("dispatch", { partyId: customer.id, invoiceId, date: today, lines }, admin));
    /** What POST /delivery-challans/:id/invoice records: the challan billed into this invoice. */
    const linkBilled = (challanId: number, invoiceId: number) =>
      prisma.deliveryChallan.update({ where: { id: challanId }, data: { invoiceId, status: "INVOICED" } });

    // ── 1. supply challan billed through the challan, then a dispatch of the same invoice ──
    const sup = ok(await createChallan({ challanType: "NON_RETURNABLE", purpose: "SUPPLY", lines: [{ itemId: itemA.id, qty: 4, rate: 1000, gstRate: 18 }], issueNow: true }));
    const billed = ok(await challanAction(sup.id, "invoice"));
    ok(await call(runAction("invoices", billed.invoiceId, "issue", undefined, {}, admin)));
    const supInvoice = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: billed.invoiceId } });
    const refusal = rejected(await dispatch(supInvoice.id, [{ itemId: itemA.id, qty: 1 }]), 409, new RegExp(`${supInvoice.number} was billed from delivery challan ${sup.number}`));
    assert.match(refusal, /already delivered 4 of FG-CORE-A/);
    assert.match(refusal, /nothing is left to dispatch/);
    rejected(await dispatch(supInvoice.id, [{ itemId: itemA.id, qty: 4 }]), 409, /billed from delivery challan/);
    assert.equal(await prisma.dispatchChallan.count({ where: { invoiceId: supInvoice.id } }), 0, "nothing was created");
    assert.equal(await stock.currentBalance(itemA.id, fg.id, prisma), 96, "the goods left once, under the challan");
    // A billed challan that later moves on (e.g. closed) still delivered those goods.
    await prisma.deliveryChallan.update({ where: { id: sup.id }, data: { status: "CLOSED" } });
    rejected(await dispatch(supInvoice.id, [{ itemId: itemA.id, qty: 1 }]), 409, /billed from delivery challan/);

    // ── 2. on approval: only what the customer kept (qty − returned) counts as delivered ──
    const appr = ok(await createChallan({
      challanType: "RETURNABLE", purpose: "APPROVAL", expectedReturnDate: inDays(7), lines: [{ itemId: itemB.id, qty: 5, rate: 500 }], issueNow: true,
    }));
    const apprLine = await prisma.deliveryChallanLine.findFirstOrThrow({ where: { challanId: appr.id } });
    ok(await challanAction(appr.id, "return", { lines: [{ lineId: apprLine.id, qty: 2 }] }));
    const apprBill = ok(await challanAction(appr.id, "invoice"));
    ok(await call(runAction("invoices", apprBill.invoiceId, "issue", undefined, {}, admin)));
    rejected(await dispatch(apprBill.invoiceId, [{ itemId: itemB.id, qty: 1 }]), 409, /already delivered 3 of FG-CORE-B/);

    // ── 3. partial: the invoice carries more than the billed challan delivered ──
    const inv3 = await invoice([{ itemId: itemA.id, qty: 10, rate: 1000 }, { itemId: itemB.id, qty: 3, rate: 500 }]);
    const dc3 = ok(await createChallan({ challanType: "NON_RETURNABLE", purpose: "SUPPLY", lines: [{ itemId: itemA.id, qty: 4 }], issueNow: true }));
    await linkBilled(dc3.id, inv3.id);
    const helper = await billedChallanQtyByItem(inv3.id, prisma);
    assert.deepEqual([...helper.qty], [[itemA.id, 4]]);
    assert.deepEqual(helper.challans.get(itemA.id), [dc3.number]);
    rejected(await dispatch(inv3.id, [{ itemId: itemA.id, qty: 7 }]), 409, /only 6 of the 10 invoiced is left to dispatch \(requested 7\)/);
    rejected(await dispatch(inv3.id, [{ itemId: itemA.id, qty: 4 }, { itemId: itemA.id, qty: 3 }]), 409, /only 6 of the 10/); // duplicate lines add up
    const d3 = ok(await dispatch(inv3.id, [{ itemId: itemA.id, qty: 6 }, { itemId: itemB.id, qty: 3 }]));
    ok(await call(runAction("dispatch", d3.id, "dispatch", undefined, {}, admin)));
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: d3.id } })).status, "DISPATCHED");
    // The refusal names the earlier dispatch too, so "nothing left" adds up (10 = 4 delivered + 6 dispatched).
    rejected(await dispatch(inv3.id, [{ itemId: itemA.id, qty: 1 }]), 409,
      /already delivered 4 of FG-CORE-A \(dispatch challans shipped another 6\) — nothing is left to dispatch/);
    // An item the challan did not carry keeps the plain over-dispatch rule and message.
    rejected(await dispatch(inv3.id, [{ itemId: itemB.id, qty: 1 }]), 400, /Dispatch exceeds invoice .* already dispatched 3, requested 1/);

    // ── 4. the dispatch action re-checks: a draft created before the challan was billed in ──
    const inv4 = await invoice([{ itemId: itemA.id, qty: 5, rate: 1000 }]);
    const d4 = ok(await dispatch(inv4.id, [{ itemId: itemA.id, qty: 5 }]));
    const dc4 = ok(await createChallan({ challanType: "NON_RETURNABLE", purpose: "SUPPLY", lines: [{ itemId: itemA.id, qty: 2 }], issueNow: true }));
    await linkBilled(dc4.id, inv4.id);
    const balanceBefore = await stock.currentBalance(itemA.id, fg.id, prisma);
    rejected(await call(runAction("dispatch", d4.id, "dispatch", undefined, {}, admin)), 409, new RegExp(`billed from delivery challan ${dc4.number}.*only 3 of the 5 invoiced is left`));
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: d4.id } })).status, "DRAFT", "the refused dispatch changed nothing");
    assert.equal(await stock.currentBalance(itemA.id, fg.id, prisma), balanceBefore);
    assert.equal(await prisma.stockLedger.count({ where: { refType: "DISPATCH", refId: d4.id } }), 0);

    // ── 5. reference and cancelled challans are not deliveries of the invoice ──
    const inv5 = await invoice([{ itemId: itemA.id, qty: 2, rate: 1000 }]);
    // "Against invoice" on a returnable repair challan is only a reference (e.g. goods back for repair).
    const ref = ok(await createChallan({
      challanType: "RETURNABLE", purpose: "REPAIR", expectedReturnDate: inDays(10), invoiceId: inv5.id, lines: [{ itemId: itemA.id, qty: 1 }], issueNow: true,
    }));
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: ref.id } })).invoiceId, inv5.id);
    const dropped = ok(await createChallan({ challanType: "NON_RETURNABLE", purpose: "SUPPLY", lines: [{ itemId: itemA.id, qty: 2 }] }));
    await prisma.deliveryChallan.update({ where: { id: dropped.id }, data: { invoiceId: inv5.id, status: "CANCELLED" } });
    assert.equal((await billedChallanQtyByItem(inv5.id, prisma)).qty.size, 0);
    const d5 = ok(await dispatch(inv5.id, [{ itemId: itemA.id, qty: 2 }]));
    ok(await call(runAction("dispatch", d5.id, "dispatch", undefined, {}, admin)));

    // ── 6. a billed sample challan; two challans plus an earlier dispatch on one invoice ──
    const sample = ok(await createChallan({ challanType: "NON_RETURNABLE", purpose: "SAMPLE", lines: [{ itemId: itemB.id, qty: 1, rate: 500, gstRate: 18 }], issueNow: true }));
    const sampleBill = ok(await challanAction(sample.id, "invoice"));
    ok(await call(runAction("invoices", sampleBill.invoiceId, "issue", undefined, {}, admin)));
    rejected(await dispatch(sampleBill.invoiceId, [{ itemId: itemB.id, qty: 1 }]), 409,
      new RegExp(`billed from delivery challan ${sample.number}, which already delivered 1 of FG-CORE-B — nothing is left`));

    const inv6 = await invoice([{ itemId: itemA.id, qty: 10, rate: 1000 }]);
    const dc6a = ok(await createChallan({ challanType: "NON_RETURNABLE", purpose: "SUPPLY", lines: [{ itemId: itemA.id, qty: 2 }], issueNow: true }));
    const dc6b = ok(await createChallan({ challanType: "NON_RETURNABLE", purpose: "SAMPLE", lines: [{ itemId: itemA.id, qty: 1 }], issueNow: true }));
    await linkBilled(dc6a.id, inv6.id);
    await linkBilled(dc6b.id, inv6.id);
    assert.deepEqual((await billedChallanQtyByItem(inv6.id, prisma)).challans.get(itemA.id), [dc6a.number, dc6b.number]);
    const d6 = ok(await dispatch(inv6.id, [{ itemId: itemA.id, qty: 5 }])); // 10 − 3 delivered leaves 7
    ok(await call(runAction("dispatch", d6.id, "dispatch", undefined, {}, admin)));
    rejected(await dispatch(inv6.id, [{ itemId: itemA.id, qty: 3 }]), 409, new RegExp(
      `billed from delivery challans ${dc6a.number}, ${dc6b.number}, which already delivered 3 of FG-CORE-A ` +
        `\\(dispatch challans shipped another 5\\); only 2 of the 10 invoiced is left to dispatch \\(requested 3\\)`,
    ));
    ok(await dispatch(inv6.id, [{ itemId: itemA.id, qty: 2 }]));
  });
});

describe("production batches and BOM pickers", () => {
  it("accepts an inactive alternate BOM of the batch item and records it; refuses another item's BOM", async () => {
    const { prisma } = db;
    const { createDoc } = documents;
    const fgItem = await prisma.item.create({ data: { code: "PB-FG", name: "Pump casing", type: "FINISHED" } });
    const other = await prisma.item.create({ data: { code: "PB-OTHER", name: "Impeller", type: "FINISHED" } });
    const rm1 = await prisma.item.create({ data: { code: "PB-RM1", name: "Cast iron blank", type: "RAW_MATERIAL" } });
    const rm2 = await prisma.item.create({ data: { code: "PB-RM2", name: "Ductile iron blank", type: "RAW_MATERIAL" } });
    const active = await prisma.bom.create({ data: { code: "BOM-PB", name: "Casing", finishedItemId: fgItem.id, items: { create: [{ itemId: rm1.id, qty: 2 }] } } });
    const alt = await prisma.bom.create({
      data: { code: "BOM-PB-ALT", name: "Casing (alternate)", finishedItemId: fgItem.id, isActive: false, revision: 2, items: { create: [{ itemId: rm2.id, qty: 3 }] } },
    });
    const otherBom = await prisma.bom.create({ data: { code: "BOM-PB-OTHER", name: "Impeller", finishedItemId: other.id, items: { create: [{ itemId: rm1.id, qty: 1 }] } } });
    const batch = (body: Record<string, unknown>) => call(createDoc("production", { itemId: fgItem.id, qtyPlanned: 2, date: "2026-12-18", ...body }, admin));
    const load = (id: number) => prisma.productionBatch.findUniqueOrThrow({ where: { id }, include: { materials: true } });

    const viaAlt = await load(ok(await batch({ bomId: alt.id, notes: "Rush order" })).id);
    assert.equal(viaAlt.bomId, alt.id);
    assert.equal(viaAlt.notes, "Rush order\nAlternate BOM BOM-PB-ALT (rev 2, inactive) used instead of the active BOM BOM-PB.");
    assert.deepEqual(viaAlt.materials.map((m) => [m.itemId, Number(m.qtyPlanned)]), [[rm2.id, 6]], "materials come from the alternate");
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "ProductionBatch", entityId: viaAlt.id, action: "CREATE" } }));

    const viaActive = await load(ok(await batch({ bomId: active.id, qtyPlanned: 1 })).id);
    assert.equal(viaActive.notes, null, "the active BOM needs no remark");
    assert.deepEqual(viaActive.materials.map((m) => [m.itemId, Number(m.qtyPlanned)]), [[rm1.id, 2]]);
    assert.equal((await load(ok(await batch({ bomId: "" })).id)).bomId, null, "no BOM is still allowed");

    rejected(await batch({ bomId: otherBom.id }), 422, /different item/);
    rejected(await batch({ bomId: "abc" }), 422, /Invalid BOM/);
    rejected(await batch({ bomId: 999_999 }), 404, /BOM not found/);

    await prisma.bom.update({ where: { id: active.id }, data: { isActive: false } });
    const noActive = await load(ok(await batch({ bomId: alt.id })).id);
    assert.equal(noActive.notes, "Alternate BOM BOM-PB-ALT (rev 2, inactive) used — the item has no active BOM.");
  });

  it("lists active BOMs first and labels inactive ones as alternates", () => {
    const rows = [
      { id: 3, code: "BOM-Z", isActive: true, finishedItem: { name: "Zinc plate" } },
      { id: 1, code: "BOM-B-ALT", isActive: false, finishedItem: { name: "Bracket" } },
      { id: 2, code: "BOM-A", isActive: true, finishedItem: { name: "Axle" } },
      { id: 4, code: "BOM-A-ALT", isActive: false, finishedItem: { name: "Axle" } },
    ];
    assert.deepEqual(bomSelectOptions(rows), [
      { value: 2, label: "BOM-A → Axle" },
      { value: 3, label: "BOM-Z → Zinc plate" },
      { value: 4, label: "BOM-A-ALT → Axle (inactive alternate)" },
      { value: 1, label: "BOM-B-ALT → Bracket (inactive alternate)" },
    ]);
    assert.equal(rows[0].id, 3, "the input is not reordered in place");
    assert.equal(bomOptionLabel({ id: 9, code: "BOM-X", isActive: true, finishedItem: { name: "X" } }), "BOM-X → X");
    // Both pickers use it (the e2e flow picks "BOM-<item>" by option text, which still matches).
    for (const page of [["production", "new", "page.tsx"], ["issue-slips", "new", "page.tsx"]]) {
      assert.match(src("app", "(dashboard)", ...page), /opts: bomSelectOptions\(boms\)/, page.join("/"));
    }
  });
});

describe("BOM create / update are served by the BOM extension only", () => {
  it("has no legacy create in documents.ts nor update in masters.ts; POST and PUT /boms route to ext/boms", async () => {
    const { createDoc } = documents;
    const { updateMaster } = await import("../src/server/api/masters");
    const { bomsExt } = await import("../src/server/api/ext/boms");
    rejected(await call(createDoc("boms", { finishedItemId: 1, lines: [{ itemId: 2, qty: 1 }] }, admin)), 404, /unknown resource: boms/);
    rejected(await call(updateMaster("boms", "7", { name: "x" }, admin)), 404, /Unknown update/);
    // Extensions run before the built-in handlers (route.ts) and bomsExt is registered.
    assert.match(src("server", "api", "ext", "index.ts"), /API_EXTENSIONS[^=]*=\s*\[[^\]]*\bbomsExt,/);
    assert.match(src("app", "api", "[...path]", "route.ts"), /for \(const ext of API_EXTENSIONS\) \{\s*const res = await ext\.post\?\.\(req, path, body, user\);/);
    const write = { kind: "module", module: "boms", action: "write" };
    assert.deepEqual(bomsExt.permission?.("POST", ["boms"]), write);
    assert.deepEqual(bomsExt.permission?.("PUT", ["boms", "7"]), write);
    // The extension answers POST /boms itself (here: a validation error), so createDoc is never reached.
    const viaExt = await call(bomsExt.post!({} as never, ["boms"], {}, admin));
    assert.equal(viaExt.status, 422, JSON.stringify(viaExt.body));
    assert.match(String(viaExt.body.error), /finished item/i);
  });
});

describe("list pages open pre-filtered from dashboard and item links", () => {
  const page = (...parts: string[]) => src("app", "(dashboard)", ...parts, "page.tsx");

  it("/boms?itemId= shows only that item's BOMs with a removable Item chip", () => {
    const boms = page("boms");
    assert.match(boms, /const requestedItemId = idParam\(sp\.itemId\)/);
    assert.match(boms, /where: item \? \{ finishedItemId: item\.id \} : undefined/, "filters on the finished item");
    assert.match(boms, /Item: \{item\.code\}/, "chip text");
    assert.match(boms, /href=\{hrefWithout\(sp, "itemId"\)\}/, "removing the chip keeps the other params");
    // The item master links use exactly this parameter.
    assert.match(src("app", "(dashboard)", "items", "[id]", "page.tsx"), /\/boms\?itemId=\$\{/);
    assert.match(src("components", "item", "ItemTable.tsx"), /\/boms\?itemId=\$\{/);
  });

  it("/grn reads ?status= (declared filter) and ?qc= as its alias", () => {
    const grn = page("grn");
    assert.match(grn, /filters=\{\[\{ key: "status", label: "Status", options: GRN_STATUSES \}\]\}/);
    assert.match(grn, /\{ value: "PENDING", label: "Pending QC" \}/);
    assert.match(grn, /PENDING: "PENDING"/);
    assert.match(grn, /redirect\(listHref\(sp, \{ qc: null, status: canonical \}\)\)/);
  });

  it("/jobcards reads ?status= and ?due=OVERDUE (also as ?status=OVERDUE)", () => {
    const jobcards = page("jobcards");
    assert.match(jobcards, /\{ key: "due", label: "Due", options: DUE_OPTIONS \}/);
    assert.match(jobcards, /\{ key: "status", label: "Job Card Status", options: STATUSES\.map/);
    assert.match(jobcards, /end < today \? "OVERDUE"/, "overdue = open and ended before today's business day, as on the dashboards");
    assert.match(jobcards, /if \(isDue\(statusKey\) && !isDue\(due\)\) due = statusKey;/);
  });

  it("/stock reads ?itemId= and ?warehouseId= safely", () => {
    const stockPage = page("stock");
    assert.match(stockPage, /const itemId = idParam\(sp\.itemId\)/);
    assert.match(stockPage, /const warehouseId = idParam\(sp\.warehouseId\)/);
    assert.match(stockPage, /name="itemId"/, "the e2e flow picks the item in select[name=itemId]");
    // The 200-row note only suggests a filter that would still narrow the list.
    assert.match(stockPage, /item && warehouse \? " for this item and warehouse\."/);
    const inventory = page("inventory");
    assert.match(inventory, /\/stock\?itemId=\$\{/);
    assert.match(inventory, /\/stock\?warehouseId=\$\{/);
  });

  it("the purchase dashboard opens the requisition tabs and the pending GRNs", async () => {
    const purchase = page("purchase");
    assert.match(purchase, /"\/requisitions\?tab=pending"/);
    assert.match(purchase, /"\/requisitions\?tab=approved"/);
    assert.match(purchase, /"\/requisitions\?status=PENDING_APPROVAL"/);
    assert.match(purchase, /"\/requisitions\?status=APPROVED"/);
    assert.match(purchase, /"\/grn\?status=PENDING"/);
    // ...which are the requisition list's own tab keys and status values.
    const requisitions = page("requisitions");
    assert.match(requisitions, /key: "pending" as Tab/);
    assert.match(requisitions, /key: "approved" as Tab/);
    assert.match(requisitions, /sp\.tab/);
    const { REQ_STATUS_LABELS } = await import("../src/components/requisition/meta");
    assert.ok("PENDING_APPROVAL" in REQ_STATUS_LABELS && "APPROVED" in REQ_STATUS_LABELS);
  });
});
