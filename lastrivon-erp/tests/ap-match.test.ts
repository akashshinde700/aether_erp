import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 0, body: null };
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
  assert.ok(result.body?.error, "error message expected");
  if (pattern) assert.match(String(result.body.error), pattern);
}

const D = (s: string) => new Date(`${s}T00:00:00.000Z`);
const r2 = (n: number) => Math.round(n * 100) / 100;
const date = "2026-12-20";
const freight = [{ description: "Freight inward", qty: 1, rate: 1000 }];

describe("vendor bills: supplier invoice, GRN-line matching and the three-way match (round 3 · B3)", () => {
  let db: TestDb;
  let prisma: PrismaClient;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let createDoc: any;
  let actions: typeof import("../src/server/api/actions");
  let lib: typeof import("../src/lib/vendorBill");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ext: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let authorizeRoute: any;
  const users: Record<string, SessionUser> = {};
  const ids: Record<string, number> = {};

  type ItemKey = "rb" | "pl" | "nut";
  /** Create (and by default accept) a GRN; against PO-APM-1 unless po: false. */
  const grnOf = async (
    lines: { item: ItemKey; qty: number; rate?: number }[],
    opts: { partyId?: number; po?: boolean; accept?: boolean } = {},
  ) => {
    const usePo = opts.po !== false;
    const body = {
      date,
      partyId: opts.partyId ?? ids.supplier,
      ...(usePo ? { poId: ids.po } : {}),
      lines: lines.map((l) => ({
        itemId: ids[l.item],
        qty: l.qty,
        ...(l.rate !== undefined ? { rate: l.rate } : {}),
        ...(usePo ? { poLineId: ids[`po_${l.item}`] } : {}),
      })),
    };
    const created = ok(await call(createDoc("grn", body, users.admin)));
    if (opts.accept !== false) ok(await call(actions.runAction("grn", created.id, "accept", undefined, {}, users.admin)));
    const head = await prisma.gRN.findUniqueOrThrow({ where: { id: created.id }, include: { lines: { orderBy: { id: "asc" } } } });
    return { id: head.id, number: head.number, lines: head.lines.map((l) => l.id) };
  };
  const bill = (body: Record<string, unknown>, user = users.admin) =>
    call(createDoc("vendor-bills", { date, partyId: ids.supplier, ...body }, user));
  const post = (id: number, body: Record<string, unknown> = {}, user = users.admin) =>
    call(actions.runAction("vendor-bills", id, "post", undefined, body, user));
  const cancel = (id: number, body: Record<string, unknown> = {}, user = users.admin) =>
    call(actions.runAction("vendor-bills", id, "cancel", undefined, body, user));
  const billed = async (grnLineId: number) => Number((await prisma.grnLine.findUniqueOrThrow({ where: { id: grnLineId } })).qtyBilled);
  const setMatch = (on: boolean, tol = 2) => prisma.company.updateMany({ data: { enforceThreeWayMatch: on, matchRateTolerancePct: tol } });
  const numberOf = async (billId: number) => (await prisma.vendorBill.findUniqueOrThrow({ where: { id: billId } })).number;
  /** Net debit (+) / credit (−) per account code of the journal entry with this narration. */
  const legs = async (narration: string) => {
    const entry = await prisma.journalEntry.findFirstOrThrow({ where: { narration }, include: { lines: { include: { account: true } } } });
    const net: Record<string, number> = {};
    for (const l of entry.lines) {
      const v = Number(l.debit) - Number(l.credit);
      if (Math.abs(v) > 0.0001) net[l.account.code] = r2((net[l.account.code] ?? 0) + v);
    }
    return { entry, net };
  };
  const extGet = (path: string, user = users.admin) => {
    const url = new URL(`http://localhost/api/${path}`);
    const segments = url.pathname.replace(/^\/api\//, "").split("/");
    return call(ext.get({ nextUrl: url } as unknown as NextRequest, segments, user));
  };

  before(async () => {
    db = await setupPrismaTestDb();
    prisma = db.prisma;
    createDoc = (await import("../src/server/api/documents")).createDoc;
    actions = await import("../src/server/api/actions");
    lib = await import("../src/lib/vendorBill");
    ext = (await import("../src/server/api/ext/apMatch")).apMatchExt;
    authorizeRoute = (await import("../src/server/api/rbac")).authorizeRoute;

    for (const [key, role] of [["admin", "ADMIN"], ["manager", "MANAGER"], ["staff", "STAFF"], ["pm", "STAFF"], ["pe", "PROJECT_ENGINEER"], ["op", "OPERATOR"]] as const) {
      const row = await prisma.user.create({ data: { email: `apm-${key}@test.example`, name: `APM ${key}`, role, passwordHash: "unused" } });
      users[key] = { id: row.id, email: row.email, name: row.name, role, departmentId: null };
    }
    await prisma.userGrant.create({ data: { userId: users.pm.id, grant: "APPROVE_PO", grantedById: users.admin.id } });
    for (const [code, name, type] of [
      ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"], ["2100", "Creditors", "LIABILITY"],
      ["2110", "GRN Clearing", "LIABILITY"], ["5100", "Purchases", "EXPENSE"],
    ] as const) {
      await prisma.account.create({ data: { code, name, type } });
    }
    await prisma.company.create({ data: { name: "AP Match Test Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    for (const code of ["WH-RM", "WH-FG", "WH-MAIN"]) await prisma.warehouse.create({ data: { code, name: code } });
    const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    ids.rb = (await prisma.item.create({ data: { code: "RB-25-APM", name: "Round bar 25", type: "RAW_MATERIAL", uomId: kg.id } })).id;
    ids.pl = (await prisma.item.create({ data: { code: "PL-12-APM", name: "Plate 12", type: "RAW_MATERIAL", uomId: kg.id } })).id;
    ids.nut = (await prisma.item.create({ data: { code: "HW-NUT-APM", name: "Hex nut M12", type: "RAW_MATERIAL", uomId: nos.id } })).id;
    ids.supplier = (await prisma.party.create({ data: { code: "S-APM1", name: "Test Steels", type: "SUPPLIER", stateCode: 27 } })).id;
    ids.supplier2 = (await prisma.party.create({ data: { code: "S-APM2", name: "Other Test Steels", type: "SUPPLIER", stateCode: 27 } })).id;
    ids.inactive = (await prisma.party.create({ data: { code: "S-APM3", name: "Dormant Test Metals", type: "SUPPLIER", isActive: false } })).id;
    ids.customer = (await prisma.party.create({ data: { code: "C-APM1", name: "Test Pumps", type: "CUSTOMER" } })).id;
    const po = await prisma.purchaseOrder.create({
      data: {
        number: "PO-APM-1", date: D("2026-12-10"), partyId: ids.supplier, status: "APPROVED", receiptTolerancePct: 10,
        lines: {
          create: [
            { itemId: ids.rb, description: "Round bar 25", qty: 1000, rate: 50 },
            { itemId: ids.pl, description: "Plate 12", qty: 500, rate: 80 },
            { itemId: ids.nut, description: "Hex nut M12", qty: 2000, rate: 5 },
          ],
        },
      },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    ids.po = po.id;
    [ids.po_rb, ids.po_pl, ids.po_nut] = po.lines.map((l) => l.id);
  });

  after(async () => {
    await db?.cleanup();
  });

  it("declares its read routes and leaves the built-in vendor-bill routes alone", () => {
    const status = (method: string, segments: string[], key: string) => authorizeRoute(method, segments, users[key])?.status ?? 200;
    assert.equal(status("GET", ["reports", "three-way-match"], "staff"), 200);
    assert.equal(status("GET", ["reports", "three-way-match"], "pe"), 403);
    assert.equal(status("GET", ["vendor-bills", "billable-lines"], "pe"), 200);
    assert.equal(status("GET", ["vendor-bills", "billable-lines"], "op"), 403);
    assert.equal(status("GET", ["vendor-bills", "7", "match"], "staff"), 200);
    assert.equal(status("GET", ["vendor-bills", "7", "match"], "op"), 403);
    assert.equal(ext.permission("POST", ["vendor-bills"]), undefined);
    assert.equal(ext.permission("GET", ["vendor-bills", "7"]), undefined);
    assert.equal(ext.permission("POST", ["vendor-bills", "7", "post"]), undefined);
    assert.equal(ext.permission("GET", ["reports", "trial-balance"]), undefined);
  });

  it("lib: supplier-invoice key, billable quantity, billing states and the match arithmetic", () => {
    assert.equal(lib.supplierInvoiceKey(7, " inv/26-001 "), "7|INV/26-001");
    assert.equal(lib.billableQty({ accepted: 10, returned: 2, billed: 3, onDrafts: 4 }), 1);
    assert.equal(lib.billableQty({ accepted: 10, returned: 2, billed: 9 }), 0);
    assert.equal(lib.billingState({ accepted: 10, returned: 0, billed: 0 }), "UNBILLED");
    assert.equal(lib.billingState({ accepted: 10, returned: 10, billed: 0 }), "NOTHING_TO_BILL");
    assert.equal(lib.billingState({ accepted: 10, returned: 2, billed: 5 }), "PARTLY_BILLED");
    assert.equal(lib.billingState({ accepted: 10, returned: 2, billed: 10 }), "BILLED");
    assert.equal(lib.rateCheck(51, 50, 2).over, false, "2 % above the PO rate is within a 2 % tolerance");
    assert.equal(lib.rateCheck(51.02, 50, 2).over, true);
    assert.equal(lib.rateCheck(45, 50, 2).under, true);
    assert.equal(lib.rateCheck(45, 50, 2).over, false, "a lower rate never blocks");
    assert.equal(lib.rateCheck(1, 0, 2).over, true, "a free PO line billed at a price");
    assert.equal(lib.rateCheck(10, null, 2).over, false);
    const gross = lib.headerValueCheck(1000, 1000, 900, 2);
    assert.equal(gross.basis, "GROSS", "a bill at the gross value (before returns) is matched to the gross value");
    assert.equal(gross.over, false);
    const net = lib.headerValueCheck(930, 1000, 900, 2);
    assert.equal(net.basis, "NET");
    assert.equal(net.over, true);
    assert.equal(net.variance, 30);
  });

  it("keeps the supplier invoice number unique per supplier while the bill is live", async () => {
    const first = ok(await bill({ supplierInvoiceNo: "si-101", supplierInvoiceDate: "2026-12-18", lines: freight }));
    const row = await prisma.vendorBill.findUniqueOrThrow({ where: { id: first.id } });
    assert.equal(row.supplierInvoiceNo, "si-101");
    assert.equal(row.supplierInvoiceDate?.toISOString().slice(0, 10), "2026-12-18");
    assert.equal(row.activeSupplierInvoiceKey, `${ids.supplier}|SI-101`);
    assert.equal(Number(row.total), 1180);
    rejected(await bill({ supplierInvoiceNo: " SI-101 ", lines: freight }), 409, /Supplier invoice SI-101 is already on vendor bill VB-/);
    ok(await bill({ partyId: ids.supplier2, supplierInvoiceNo: "SI-101", lines: freight }));
    rejected(await bill({ supplierInvoiceNo: "SI-102", supplierInvoiceDate: "2026-12-21", lines: freight }), 422, /cannot be after the bill date/);
    rejected(await bill({ supplierInvoiceNo: "X".repeat(61), lines: freight }), 400, /at most 60 characters/);

    ok(await cancel(first.id, { reason: "Entered twice" }));
    assert.equal((await prisma.vendorBill.findUniqueOrThrow({ where: { id: first.id } })).activeSupplierInvoiceKey, null, "cancel frees the number");
    const again = ok(await bill({ supplierInvoiceNo: "SI-101", lines: freight }));
    ok(await post(again.id));
    rejected(await bill({ supplierInvoiceNo: "si-101", lines: freight }), 409, /already on vendor bill/);
    ok(await cancel(again.id));
    ok(await bill({ supplierInvoiceNo: "si-101", lines: freight }));
  });

  it("matches one bill to lines of two GRNs, snapshots the PO rate and claims qtyBilled at post", async () => {
    const g1 = await grnOf([{ item: "rb", qty: 40 }]);
    const g2 = await grnOf([{ item: "rb", qty: 30 }, { item: "pl", qty: 20 }]);
    const created = ok(await bill({
      supplierInvoiceNo: "SI-201",
      lines: [
        { grnLineId: g1.lines[0], qty: 40 },
        { grnLineId: g2.lines[0], qty: 30, rate: 50 },
        { grnLineId: g2.lines[1], qty: 20, description: "Plate 12 as invoiced" },
      ],
    }));
    assert.equal(created.match.kind, "LINES");
    assert.equal(created.match.over, false);
    const vb = await prisma.vendorBill.findUniqueOrThrow({ where: { id: created.id }, include: { lines: { orderBy: { id: "asc" } } } });
    assert.equal(vb.grnId, null, "a line-matched bill carries no header GRN");
    assert.deepEqual(
      vb.lines.map((l) => [l.grnLineId, l.itemId, Number(l.qty), Number(l.rate), Number(l.poRate)]),
      [[g1.lines[0], ids.rb, 40, 50, 50], [g2.lines[0], ids.rb, 30, 50, 50], [g2.lines[1], ids.pl, 20, 80, 80]],
    );
    assert.equal(vb.lines[0].description, `RB-25-APM · Round bar 25 (${g1.number})`);
    assert.equal(vb.lines[2].description, "Plate 12 as invoiced");
    assert.deepEqual([Number(vb.subtotal), Number(vb.gstTotal), Number(vb.total)], [5100, 918, 6018]);
    assert.equal(await billed(g1.lines[0]), 0, "a draft claims nothing");

    ok(await post(created.id));
    assert.deepEqual([await billed(g1.lines[0]), await billed(g2.lines[0]), await billed(g2.lines[1])], [40, 30, 20]);
    const { net } = await legs(`Vendor bill ${vb.number} posted`);
    assert.deepEqual(net, { "2110": 5100, "1305": 918, "2100": -6018 });
    assert.deepEqual(ok(await extGet(`vendor-bills/billable-lines?grnId=${g2.id}`)).lines, [], "nothing left to bill");
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "VendorBill", entityId: created.id, action: "POST" } });
    const details = JSON.parse(audit.details ?? "{}");
    assert.equal(details.kind, "LINES");
    assert.equal(details.claimed.length, 3);
    assert.deepEqual([...details.grns].sort(), [g1.number, g2.number].sort());

    // Cancel releases exactly what the bill claimed and mirrors the journal.
    ok(await cancel(created.id, { reason: "Supplier re-issued the invoice" }));
    assert.deepEqual([await billed(g1.lines[0]), await billed(g2.lines[0]), await billed(g2.lines[1])], [0, 0, 0]);
    const reversal = await legs(`Vendor bill ${vb.number} cancelled (reversal)`);
    assert.deepEqual(reversal.net, { "2110": -5100, "1305": -918, "2100": 6018 });
  });

  it("refuses to bill more than accepted − returned − billed − held on other drafts (422)", async () => {
    const g = await grnOf([{ item: "nut", qty: 100 }]);
    const line = g.lines[0];
    const d1 = ok(await bill({ supplierInvoiceNo: "SI-301", lines: [{ grnLineId: line, qty: 60 }] }));
    rejected(
      await bill({ supplierInvoiceNo: "SI-302", lines: [{ grnLineId: line, qty: 50 }] }),
      422,
      /HW-NUT-APM on GRN-\S+: only 40 left to bill \(accepted 100, returned 0, billed 0, on draft bills 60\), requested 50/,
    );
    rejected(await bill({ supplierInvoiceNo: "SI-302", lines: [{ grnLineId: line, qty: 25 }, { grnLineId: line, qty: 20 }] }), 422, /only 40 left to bill .*requested 45/);
    await prisma.purchaseReturn.create({
      data: { number: "PR-APM-1", date: D(date), grnId: g.id, partyId: ids.supplier, status: "DRAFT", lines: { create: [{ itemId: ids.nut, grnLineId: line, qty: 10, rate: 5 }] } },
    });
    rejected(await bill({ supplierInvoiceNo: "SI-302", lines: [{ grnLineId: line, qty: 35 }] }), 422, /only 30 left to bill \(accepted 100, returned 10, billed 0, on draft bills 60\)/);
    const d2 = ok(await bill({ supplierInvoiceNo: "SI-302", lines: [{ grnLineId: line, qty: 30 }] }));
    ok(await post(d1.id));
    ok(await post(d2.id));
    assert.equal(await billed(line), 90);
    rejected(await bill({ supplierInvoiceNo: "SI-303", lines: [{ grnLineId: line, qty: 1 }] }), 422, /only 0 left to bill \(accepted 100, returned 10, billed 90\)/);

    const other = await grnOf([{ item: "nut", qty: 5, rate: 5 }], { partyId: ids.supplier2, po: false });
    rejected(await bill({ lines: [{ grnLineId: other.lines[0], qty: 1 }] }), 422, new RegExp(`Line 1: ${other.number} belongs to another supplier`));
    const pending = await grnOf([{ item: "nut", qty: 5 }], { accept: false });
    rejected(await bill({ lines: [{ grnLineId: pending.lines[0], qty: 1 }] }), 422, /is pending — only accepted GRNs can be billed/);
    rejected(await bill({ lines: [{ grnLineId: "abc", qty: 1 }] }), 422, /Line 1: the GRN line is not valid/);
    rejected(await bill({ lines: [{ grnLineId: 999999, qty: 1 }] }), 422, /GRN line 999999 does not exist/);
  });

  it("bills a GRN either as a whole or line by line, never both", async () => {
    const whole = await grnOf([{ item: "rb", qty: 10 }]);
    const h = ok(await bill({ grnId: whole.id, lines: [{ description: "Round bar per GRN", qty: 10, rate: 50 }] }));
    rejected(await bill({ supplierInvoiceNo: "SI-401", lines: [{ grnLineId: whole.lines[0], qty: 5 }] }), 422, /is already billed as a whole on VB-\S+ — cancel that bill/);
    rejected(await bill({ grnId: whole.id, lines: [{ description: "Again", qty: 1, rate: 1 }] }), 409, /is already linked to vendor bill/);
    rejected(await bill({ grnId: whole.id, lines: [{ grnLineId: whole.lines[0], qty: 1 }] }), 422, /leave the header GRN empty/);

    const byLine = await grnOf([{ item: "rb", qty: 10 }]);
    const m = ok(await bill({ supplierInvoiceNo: "SI-402", lines: [{ grnLineId: byLine.lines[0], qty: 5 }] }));
    rejected(await bill({ grnId: byLine.id, lines: [{ description: "Rest", qty: 5, rate: 50 }] }), 422, /already billed line by line on VB-/);
    // A header-only draft written around the API (an import, a race) is caught again at post.
    const sneaky = await prisma.vendorBill.create({
      data: { number: "VB-APM-X", date: D(date), partyId: ids.supplier, grnId: byLine.id, status: "DRAFT", subtotal: 250, gstTotal: 0, total: 250 },
    });
    rejected(await post(m.id), 409, /is billed as a whole on VB-APM-X — this line-matched bill cannot be posted/);
    rejected(await post(sneaky.id), 409, /is billed line by line on VB-\S+ — this header-only bill cannot be posted/);
    await prisma.vendorBill.update({ where: { id: sneaky.id }, data: { status: "CANCELLED" } });
    ok(await post(m.id));
    ok(await post(h.id));
    assert.equal(await billed(byLine.lines[0]), 5);
    assert.equal(await billed(whole.lines[0]), 10);
  });

  it("a header-only bill claims the whole GRN at post; cancel releases it with an exact reversal", async () => {
    const g = await grnOf([{ item: "rb", qty: 20 }, { item: "pl", qty: 10 }]);
    const h = ok(await bill({ grnId: g.id, supplierInvoiceNo: "SI-501", lines: [{ description: "Steel as per GRN", qty: 1, rate: 1800 }] }));
    assert.equal(h.match.kind, "HEADER");
    assert.equal(h.match.header.over, false);
    assert.deepEqual(ok(await extGet(`vendor-bills/billable-lines?grnId=${g.id}`)).lines, [], "a live header bill holds the GRN");
    ok(await post(h.id));
    assert.deepEqual([await billed(g.lines[0]), await billed(g.lines[1])], [20, 10]);
    const number = await numberOf(h.id);
    const posted = await legs(`Vendor bill ${number} posted`);
    assert.deepEqual(posted.net, { "2110": 1800, "1305": 324, "2100": -2124 });

    ok(await cancel(h.id, { reason: "Supplier billed the wrong rate" }));
    assert.deepEqual([await billed(g.lines[0]), await billed(g.lines[1])], [0, 0]);
    const reversal = await legs(`Vendor bill ${number} cancelled (reversal)`);
    assert.equal(reversal.entry.reversalOfId, posted.entry.id);
    assert.match(String(reversal.entry.reverseReason), /Supplier billed the wrong rate/);
    assert.deepEqual(reversal.net, { "2110": -1800, "1305": -324, "2100": 2124 });
    const row = await prisma.vendorBill.findUniqueOrThrow({ where: { id: h.id } });
    assert.equal(row.status, "CANCELLED");
    assert.equal(row.activeSupplierInvoiceKey, null);
    const open = ok(await extGet(`vendor-bills/billable-lines?grnId=${g.id}`)).lines;
    assert.deepEqual(open.map((l: Json) => l.billable), [20, 10], "the GRN is billable again");
    rejected(await cancel(h.id), 409, /already cancelled/);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "VendorBill", entityId: h.id, action: "CANCEL" } });
    const details = JSON.parse(audit.details ?? "{}");
    assert.equal(details.reason, "Supplier billed the wrong rate");
    assert.equal(details.released.length, 2);
    assert.equal(details.from, "POSTED");
  });

  it("re-checks at post that every linked GRN is still accepted and that the quantity is still free", async () => {
    const g = await grnOf([{ item: "rb", qty: 5 }]);
    const m = ok(await bill({ supplierInvoiceNo: "SI-601", lines: [{ grnLineId: g.lines[0], qty: 5 }] }));
    const g2 = await grnOf([{ item: "pl", qty: 5 }]);
    const h = ok(await bill({ grnId: g2.id, lines: [{ description: "Plate", qty: 5, rate: 80 }] }));
    await prisma.gRN.updateMany({ where: { id: { in: [g.id, g2.id] } }, data: { status: "CANCELLED" } });
    rejected(await post(m.id), 409, new RegExp(`${g.number} is cancelled — this bill can no longer be posted against it`));
    rejected(await post(h.id), 409, new RegExp(`${g2.number} is cancelled`));
    assert.equal(await billed(g.lines[0]), 0);
    assert.equal((await prisma.vendorBill.findUniqueOrThrow({ where: { id: m.id } })).status, "DRAFT");
    await prisma.gRN.updateMany({ where: { id: { in: [g.id, g2.id] } }, data: { status: "ACCEPTED" } });

    // Quantity claimed meanwhile by another posting is caught by the guarded claim.
    await prisma.grnLine.update({ where: { id: g.lines[0] }, data: { qtyBilled: 2 } });
    rejected(await post(m.id), 409, /has only 3 left to bill \(accepted 5, returned 0, billed 2\) — this bill has 5/);
    assert.equal((await prisma.vendorBill.findUniqueOrThrow({ where: { id: m.id } })).status, "DRAFT", "the failed post rolled back");
    await prisma.grnLine.update({ where: { id: g.lines[0] }, data: { qtyBilled: 0 } });
    ok(await post(m.id));
    ok(await post(h.id));
    rejected(await post(m.id), 409, /Only draft vendor bills can be posted/);
  });

  it("with enforceThreeWayMatch off nothing blocks: a dearer line posts and the difference goes to purchases", async () => {
    const g = await grnOf([{ item: "pl", qty: 10 }]);
    const m = ok(await bill({ lines: [{ grnLineId: g.lines[0], qty: 10, rate: 96 }] }));
    assert.equal(m.match.over, true);
    assert.equal(m.match.enforced, false);
    assert.ok(m.warnings.some((w: string) => /20% above the PO rate/.test(w) && !/override/.test(w)), JSON.stringify(m.warnings));
    ok(await post(m.id, {}, users.staff));
    const { net } = await legs(`Vendor bill ${await numberOf(m.id)} posted`);
    assert.deepEqual(net, { "2110": 800, "5100": 160, "1305": 172.8, "2100": -1132.8 });
  });

  it("under enforceThreeWayMatch a line rate above the PO rate beyond tolerance needs a manager / Approve-PO override", async () => {
    await setMatch(true, 2);
    try {
      const g = await grnOf([{ item: "rb", qty: 60 }]);
      const line = g.lines[0];
      rejected(await bill({ lines: [{ grnLineId: line, qty: 5 }] }), 422, /Enter the supplier invoice number/);

      const within = ok(await bill({ supplierInvoiceNo: "SI-701", lines: [{ grnLineId: line, qty: 10, rate: 51 }] }));
      assert.equal(within.match.over, false);
      ok(await post(within.id, {}, users.staff));

      const over = ok(await bill({ supplierInvoiceNo: "SI-702", lines: [{ grnLineId: line, qty: 10, rate: 52 }] }, users.staff));
      assert.equal(over.match.over, true);
      assert.ok(over.warnings.some((w: string) => /4% above the PO rate .*posting needs a manager/.test(w)), JSON.stringify(over.warnings));
      const blocked = await post(over.id, {}, users.staff);
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.code, "MATCH_VARIANCE");
      assert.match(blocked.body.error, /^Three-way match failed: Line 1 \(RB-25-APM, GRN-\S+\): bill rate .* above the PO rate .*\(tolerance 2%\)/);
      assert.equal(blocked.body.match.lines[0].over, true);
      assert.equal(await billed(line), 10, "the blocked posting claimed nothing");
      rejected(await post(over.id, { matchOverrideReason: "Agreed price revision" }, users.staff), 403, /Only a manager or a holder of the Approve purchase orders right/);
      rejected(await post(over.id, { matchOverrideReason: "ok" }, users.manager), 422, /at least 3 characters/);
      ok(await post(over.id, { matchOverrideReason: "Agreed price revision" }, users.manager));
      const row = await prisma.vendorBill.findUniqueOrThrow({ where: { id: over.id } });
      assert.equal(row.matchOverrideReason, "Agreed price revision");
      assert.equal(row.matchOverrideById, users.manager.id);
      assert.equal(await billed(line), 20);
      const { net } = await legs(`Vendor bill ${row.number} posted`);
      assert.deepEqual(net, { "2110": 500, "5100": 20, "1305": 93.6, "2100": -613.6 }, "GRN Clearing clears at the GRN rate");

      // An Approve-PO holder may record the override when saving; it holds at post while the grant does.
      const pre = ok(await bill({ supplierInvoiceNo: "SI-703", matchOverrideReason: "Rate escalation per mail", lines: [{ grnLineId: line, qty: 10, rate: 53 }] }, users.pm));
      assert.equal((await prisma.vendorBill.findUniqueOrThrow({ where: { id: pre.id } })).matchOverrideById, users.pm.id);
      rejected(
        await bill({ supplierInvoiceNo: "SI-704", matchOverrideReason: "Trying my luck", lines: [{ grnLineId: line, qty: 5, rate: 53 }] }, users.staff),
        403,
        /Only a manager/,
      );
      const revoked = ok(await bill({ supplierInvoiceNo: "SI-705", matchOverrideReason: "Rate escalation per mail", lines: [{ grnLineId: line, qty: 5, rate: 53 }] }, users.pm));
      ok(await post(pre.id, {}, users.staff));
      await prisma.userGrant.deleteMany({ where: { userId: users.pm.id, grant: "APPROVE_PO" } });
      const stale = await post(revoked.id, {}, users.staff);
      assert.equal(stale.status, 409, "an override by someone who lost the right no longer holds");
      assert.equal(stale.body.code, "MATCH_VARIANCE");
      await prisma.userGrant.create({ data: { userId: users.pm.id, grant: "APPROVE_PO", grantedById: users.admin.id } });
      ok(await post(revoked.id, {}, users.staff));

      const lower = ok(await bill({ supplierInvoiceNo: "SI-706", lines: [{ grnLineId: line, qty: 5, rate: 45 }] }));
      assert.equal(lower.match.over, false);
      assert.ok(lower.warnings.some((w: string) => /below the PO rate/.test(w)), JSON.stringify(lower.warnings));
      ok(await post(lower.id));
      assert.equal(await billed(line), 40);

      const read = ok(await extGet(`vendor-bills/${over.id}/match`, users.staff));
      assert.equal(read.match.kind, "LINES");
      assert.equal(read.override.reason, "Agreed price revision");
      assert.equal(read.override.byName, "APM manager");
      assert.equal(read.canOverride, false);
      assert.equal(ok(await extGet(`vendor-bills/${over.id}/match`, users.pm)).canOverride, true);
      rejected(await extGet("vendor-bills/999999/match"), 404, /Vendor bill not found/);
    } finally {
      await setMatch(false);
    }
  });

  it("under enforceThreeWayMatch a header-only bill above the GRN value is blocked; an equal bill (the e2e flow) passes", async () => {
    await setMatch(true, 2);
    try {
      const g = await grnOf([{ item: "rb", qty: 10 }]);
      const h = ok(await bill({ grnId: g.id, lines: [{ description: "Round bar", qty: 10, rate: 52 }] }));
      assert.equal(h.match.header.over, true);
      const blocked = await post(h.id);
      assert.equal(blocked.status, 409, "even an admin must give a reason");
      assert.equal(blocked.body.code, "MATCH_VARIANCE");
      assert.match(blocked.body.error, /Bill value .* is 4% above the GRN-\S+ accepted value/);
      ok(await post(h.id, { matchOverrideReason: "Freight included by the supplier" }, users.pm));
      assert.equal(await billed(g.lines[0]), 10);
      assert.equal((await prisma.vendorBill.findUniqueOrThrow({ where: { id: h.id } })).matchOverrideById, users.pm.id);

      const g2 = await grnOf([{ item: "rb", qty: 10 }]);
      const e2e = ok(await bill({ grnId: g2.id, lines: [{ description: "Round bar", qty: 10, rate: 50 }] }));
      assert.equal(e2e.match.over, false);
      ok(await post(e2e.id, {}, users.staff));

      const g3 = await grnOf([{ item: "rb", qty: 10 }]);
      const tolerated = ok(await bill({ grnId: g3.id, lines: [{ description: "Round bar", qty: 10, rate: 51 }] }));
      ok(await post(tolerated.id, {}, users.staff));
    } finally {
      await setMatch(false);
    }
  });

  it("reverse-charge bills carry no supplier GST; inactive suppliers, customers and locked books are refused", async () => {
    const rcm = ok(await bill({ isReverseCharge: true, lines: [{ description: "Road transport (GTA)", qty: 1, rate: 5000, gstRate: 5 }] }));
    const row = await prisma.vendorBill.findUniqueOrThrow({ where: { id: rcm.id } });
    assert.equal(row.isReverseCharge, true);
    assert.deepEqual([Number(row.subtotal), Number(row.gstTotal), Number(row.total)], [5000, 0, 5000]);
    rejected(await bill({ isReverseCharge: "on", gstTotal: 250, lines: freight }), 422, /reverse-charge bill carries no GST/);
    rejected(await bill({ partyId: ids.inactive, lines: freight }), 422, /Dormant Test Metals is inactive/);
    rejected(await bill({ partyId: ids.customer, lines: freight }), 400, /Select a supplier/);
    rejected(await bill({ lines: [] }), 400, /at least one line/);
    await prisma.company.updateMany({ data: { booksLockedUntil: D(date) } });
    try {
      rejected(await post(rcm.id), 409, /Books are locked up to/);
    } finally {
      await prisma.company.updateMany({ data: { booksLockedUntil: null } });
    }
    ok(await post(rcm.id));
    const { net } = await legs(`Vendor bill ${row.number} posted`);
    assert.deepEqual(net, { "5100": 5000, "2100": -5000 });
  });

  it("three-way match report: PO qty / rate, accepted, billed, variances and accepted-but-unbilled lines", async () => {
    const g = await grnOf([{ item: "rb", qty: 30 }, { item: "pl", qty: 10 }]);
    const m = ok(await bill({ supplierInvoiceNo: "SI-901", lines: [{ grnLineId: g.lines[0], qty: 20, rate: 55 }] }));
    ok(await post(m.id));
    ok(await bill({ supplierInvoiceNo: "SI-902", lines: [{ grnLineId: g.lines[0], qty: 5 }] }));
    const g2 = await grnOf([{ item: "nut", qty: 100 }]);
    const h = ok(await bill({ grnId: g2.id, lines: [{ description: "Nuts", qty: 100, rate: 5.5 }] }));
    ok(await post(h.id));

    const res = ok(await extGet(`reports/three-way-match?from=2026-12-01&to=2026-12-31&partyId=${ids.supplier}`));
    assert.equal(res.from, "2026-12-01");
    assert.equal(res.tolerancePct, 2);
    const rb = res.rows.find((r: Json) => r.grnLineId === g.lines[0]);
    assert.deepEqual(
      {
        poNumber: rb.poNumber, poQty: rb.poQty, poRate: rb.poRate, grnRate: rb.grnRate, accepted: rb.accepted, billed: rb.billed,
        onDrafts: rb.onDrafts, unbilled: rb.unbilled, billRate: rb.billRate, rateVariancePct: rb.rateVariancePct, rateOver: rb.rateOver,
        billedBy: rb.billedBy, state: rb.state, unbilledValue: rb.unbilledValue,
      },
      {
        poNumber: "PO-APM-1", poQty: 1000, poRate: 50, grnRate: 50, accepted: 30, billed: 20, onDrafts: 5, unbilled: 10, billRate: 55,
        rateVariancePct: 10, rateOver: true, billedBy: "LINES", state: "PARTLY_BILLED", unbilledValue: 500,
      },
    );
    const pl = res.rows.find((r: Json) => r.grnLineId === g.lines[1]);
    assert.equal(pl.state, "UNBILLED");
    assert.equal(pl.unbilledValue, 800);
    const nut = res.rows.find((r: Json) => r.grnLineId === g2.lines[0]);
    assert.equal(nut.billedBy, "HEADER");
    assert.equal(nut.state, "BILLED");
    assert.equal(nut.unbilled, 0, "a posted header-only bill settles its GRN");
    const hb = res.headerBills.find((x: Json) => x.billId === h.id);
    assert.deepEqual([hb.billValue, hb.base, hb.variance, hb.variancePct, hb.over], [550, 500, 50, 10, true]);
    assert.ok(res.totals.varianceLines >= 1);
    assert.ok(res.totals.headerVariances >= 1);

    const open = ok(await extGet(`reports/three-way-match?partyId=${ids.supplier}&open=1`));
    assert.equal(open.from, null, "open items look back over every period");
    assert.ok(open.rows.every((r: Json) => r.unbilled > 0 || r.rateOver));
    assert.ok(open.rows.some((r: Json) => r.grnLineId === g.lines[1]));
    assert.ok(!open.rows.some((r: Json) => r.grnLineId === g2.lines[0]));
    assert.ok(open.headerBills.every((x: Json) => x.over));
    const other = ok(await extGet(`reports/three-way-match?from=2026-12-01&to=2026-12-31&partyId=${ids.supplier2}`));
    assert.ok(other.rows.every((r: Json) => r.partyId === ids.supplier2));

    rejected(await extGet("reports/three-way-match?from=2026-13-01"), 400, /from \/ to must be dates/);
    rejected(await extGet("reports/three-way-match?from=2026-12-31&to=2026-12-01"), 400, /on or before/);
    rejected(await extGet("reports/three-way-match?partyId=abc"), 400, /partyId is not valid/);

    rejected(await extGet("vendor-bills/billable-lines"), 400, /Give partyId or grnId/);
    const lines = ok(await extGet(`vendor-bills/billable-lines?grnId=${g.id}`)).lines;
    assert.deepEqual(
      lines.map((l: Json) => [l.grnLineId, l.billable, l.onDrafts, l.poRate, l.poNumber, l.uom]),
      [[g.lines[0], 5, 5, 50, "PO-APM-1", "KG"], [g.lines[1], 10, 0, 80, "PO-APM-1", "KG"]],
    );
    const bySupplier = ok(await extGet(`vendor-bills/billable-lines?partyId=${ids.supplier}`)).lines;
    assert.ok(bySupplier.every((l: Json) => l.partyId === ids.supplier && l.billable > 0));
    assert.ok(!bySupplier.some((l: Json) => l.grnId === g2.id), "a GRN billed as a whole is not offered");
  });

  // ───────── review fixes ─────────

  it("a line-matched draft saved before the policy can take its supplier invoice number at post (bills are not editable)", async () => {
    const g = await grnOf([{ item: "pl", qty: 10 }]);
    const draft = ok(await bill({ lines: [{ grnLineId: g.lines[0], qty: 4 }] }));
    const other = ok(await bill({ supplierInvoiceNo: "SI-1101", lines: freight }));
    const numbered = ok(await bill({ supplierInvoiceNo: "SI-1102", lines: [{ grnLineId: g.lines[0], qty: 3 }] }));
    await setMatch(true, 2);
    try {
      rejected(await post(draft.id), 422, /requires it on bills matched to GRN lines; give it with the posting/);
      rejected(await post(draft.id, { supplierInvoiceNo: "si-1101" }), 409, /Supplier invoice si-1101 is already on vendor bill VB-/);
      rejected(await post(draft.id, { supplierInvoiceNo: "SI-1103", supplierInvoiceDate: "2026-12-21" }), 422, /cannot be after the bill date/);
      rejected(await post(draft.id, { supplierInvoiceDate: "2026-12-19" }), 422, /together with its date/);
      assert.equal(await billed(g.lines[0]), 0, "refused postings claimed nothing");

      ok(await post(draft.id, { supplierInvoiceNo: " SI-1103 ", supplierInvoiceDate: "2026-12-19" }));
      const row = await prisma.vendorBill.findUniqueOrThrow({ where: { id: draft.id } });
      assert.equal(row.status, "POSTED");
      assert.equal(row.supplierInvoiceNo, "SI-1103");
      assert.equal(row.supplierInvoiceDate?.toISOString().slice(0, 10), "2026-12-19");
      assert.equal(row.activeSupplierInvoiceKey, `${ids.supplier}|SI-1103`);
      assert.equal(await billed(g.lines[0]), 4);
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "VendorBill", entityId: draft.id, action: "POST" } });
      assert.equal(JSON.parse(audit.details ?? "{}").supplierInvoiceNoGivenAtPost, true);
      rejected(await bill({ supplierInvoiceNo: "si-1103", lines: freight }), 409, /already on vendor bill/);

      // A bill that already carries a number keeps it: repeating it is fine, a different one is refused.
      rejected(await post(numbered.id, { supplierInvoiceNo: "SI-9999" }), 409, /already carries supplier invoice SI-1102/);
      ok(await post(numbered.id, { supplierInvoiceNo: "si-1102" }));
      assert.equal((await prisma.vendorBill.findUniqueOrThrow({ where: { id: numbered.id } })).supplierInvoiceNo, "SI-1102");
    } finally {
      await setMatch(false);
    }
    ok(await cancel(other.id));
  });

  it("keys numeric supplier invoice numbers and compares the invoice date with the bill's IST day", async () => {
    const numeric = ok(await bill({ supplierInvoiceNo: 4711, lines: freight }));
    assert.equal((await prisma.vendorBill.findUniqueOrThrow({ where: { id: numeric.id } })).activeSupplierInvoiceKey, `${ids.supplier}|4711`);
    rejected(await bill({ supplierInvoiceNo: "4711", lines: freight }), 409, /Supplier invoice 4711 is already on vendor bill/);
    // 20-12-2026 00:00 IST is 19-12-2026 18:30 UTC: an invoice dated 20-12 is not after that bill.
    const ist = ok(await bill({ date: "2026-12-20T00:00:00+05:30", supplierInvoiceNo: "SI-1201", supplierInvoiceDate: "2026-12-20", lines: freight }));
    assert.equal((await prisma.vendorBill.findUniqueOrThrow({ where: { id: ist.id } })).supplierInvoiceNo, "SI-1201");
    rejected(await bill({ date: "2026-12-20T00:00:00+05:30", supplierInvoiceNo: "SI-1202", supplierInvoiceDate: "2026-12-21", lines: freight }), 422, /cannot be after the bill date/);
    ok(await cancel(numeric.id));
    ok(await cancel(ist.id));
  });

  it("validates matched lines strictly: a typo never becomes a 0 rate or the default GST", async () => {
    const g = await grnOf([{ item: "nut", qty: 4 }]);
    const line = g.lines[0];
    rejected(await bill({ supplierInvoiceNo: "SI-1401", lines: [{ grnLineId: line, qty: 2, rate: "fifty" }] }), 422, /Line 1: the rate must be a number of 0 or more/);
    rejected(await bill({ supplierInvoiceNo: "SI-1401", lines: [{ grnLineId: line, qty: 2, rate: -1 }] }), 422, /Line 1: the rate must be a number/);
    rejected(await bill({ supplierInvoiceNo: "SI-1401", lines: [{ grnLineId: line, qty: "two" }] }), 422, /Line 1: the quantity must be a number/);
    rejected(await bill({ supplierInvoiceNo: "SI-1401", lines: [freight[0], { grnLineId: line, qty: 2, gstRate: 180 }] }), 422, /Line 2: the GST rate must be between 0 and 100/);
    // Free-text lines keep the round-1 rule: incomplete ones are dropped, not refused.
    const mixed = ok(await bill({ supplierInvoiceNo: "SI-1401", lines: [{ grnLineId: line, qty: 2, gstRate: 12 }, { description: "", qty: 1, rate: 5 }] }));
    const rows = await prisma.vendorBillLine.findMany({ where: { billId: mixed.id } });
    assert.deepEqual(rows.map((r) => [r.grnLineId, Number(r.qty), Number(r.rate), Number(r.gstRate)]), [[line, 2, 5, 12]]);
    ok(await cancel(mixed.id));
  });

  it("billable lines carry the reference rate posting judges against (PO rate, else the GRN rate)", async () => {
    const direct = await grnOf([{ item: "nut", qty: 8, rate: 7 }], { po: false });
    const viaPo = await grnOf([{ item: "nut", qty: 6 }]);
    const lines = ok(await extGet(`vendor-bills/billable-lines?partyId=${ids.supplier}`)).lines as Json[];
    const d = lines.find((l) => l.grnLineId === direct.lines[0]);
    const p = lines.find((l) => l.grnLineId === viaPo.lines[0]);
    assert.deepEqual([d.poRate, d.refRate, d.refSource, d.grnRate], [null, 7, "GRN", 7]);
    assert.deepEqual([p.poRate, p.refRate, p.refSource], [5, 5, "PO"]);
    // The preview the form computes from these fields is the one posting enforces.
    const preview = lib.evaluateMatch({
      lines: [{ index: 0, grnLineId: d.grnLineId, grnNumber: d.grnNumber, itemCode: d.itemCode, qty: 8, billRate: 7.5, refRate: d.refRate, refSource: d.refSource }],
      header: null, tolerancePct: 2, enforced: true,
    });
    const created = ok(await bill({ supplierInvoiceNo: "SI-1301", lines: [{ grnLineId: d.grnLineId, qty: 8, rate: 7.5 }] }));
    assert.equal(created.match.over, preview.over);
    assert.equal(created.match.lines[0].refSource, "GRN");
    ok(await cancel(created.id));
  });
});
