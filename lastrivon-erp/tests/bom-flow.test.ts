import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// Integration services return different JSON shapes per endpoint.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DynamicJson = any;
type CallResult = { status: number; body: DynamicJson };

async function call(promise: Promise<Response>): Promise<CallResult> {
  try {
    const response = await promise;
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): DynamicJson {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function fails(result: CallResult, status: number, message: RegExp): DynamicJson {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.match(String(result.body.error), message);
  return result.body;
}

async function run() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    // Application modules only after the test client is installed as db.ts's global.
    const { explodeBom, computeBomCosts, itemAvailability, planBom } = await import("../src/lib/bom");
    const { createBom, updateBom, bomAction, whereUsed, getBom, getBomPlan } = await import("../src/server/api/boms");
    const { bomsExt } = await import("../src/server/api/ext/boms");

    /* ── master data ── */
    const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
    const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
    const mtr = await prisma.uom.create({ data: { code: "MTR", name: "Metre" } });
    const ltr = await prisma.uom.create({ data: { code: "LTR", name: "Litre" } });
    const wh = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main" } });
    const supA = await prisma.party.create({ data: { code: "SUP-A", name: "Supplier A", type: "SUPPLIER" } });
    const supB = await prisma.party.create({ data: { code: "SUP-B", name: "Supplier B", type: "BOTH" } });
    const cust = await prisma.party.create({ data: { code: "CUS-A", name: "Customer A", type: "CUSTOMER" } });
    const supOff = await prisma.party.create({ data: { code: "SUP-X", name: "Old Supplier", type: "SUPPLIER", isActive: false } });

    type ItemType = "RAW_MATERIAL" | "SEMI_FINISHED" | "FINISHED" | "CONSUMABLE";
    const mk = (code: string, type: ItemType, uomId: number, extra: Record<string, unknown> = {}) =>
      prisma.item.create({ data: { code, name: `${code} name`, type, uomId, ...extra } });
    const fgA = await mk("FG-A", "FINISHED", pcs.id);
    const subB = await mk("SUB-B", "SEMI_FINISHED", pcs.id);
    // Stocked in KG; 1 KG = 0.5 MTR, so a line in MTR converts with factor 2.
    const rod = await mk("RM-ROD", "RAW_MATERIAL", kg.id, { altUom: "MTR", altFactor: 0.5, purchaseRate: 100 });
    const nut = await mk("HW-NUT", "CONSUMABLE", pcs.id, { purchaseRate: 4, standardCost: 5 });
    const bolt = await mk("HW-BOLT", "CONSUMABLE", pcs.id, { purchaseRate: 10 });
    const paint = await mk("CN-PAINT", "CONSUMABLE", ltr.id);
    const oldItem = await mk("RM-OLD", "RAW_MATERIAL", pcs.id, { isActive: false });
    const fgD = await mk("FG-D", "FINISHED", pcs.id);
    const fgE = await mk("FG-E", "FINISHED", pcs.id);
    const fgP = await mk("FG-P", "FINISHED", pcs.id);
    const subQ = await mk("SUB-Q", "SEMI_FINISHED", pcs.id);
    const rmX = await mk("RM-X", "RAW_MATERIAL", pcs.id, { purchaseRate: 50 });
    const rmY = await mk("RM-Y", "RAW_MATERIAL", pcs.id, { purchaseRate: 20, preferredVendorId: supA.id });

    const passwordHash = "not-used-by-service-tests";
    const adminRow = await prisma.user.create({ data: { email: "admin@test", name: "Admin", role: "ADMIN", passwordHash } });
    const dhRow = await prisma.user.create({ data: { email: "dh@test", name: "DH", role: "DEPARTMENT_HEAD", passwordHash } });
    const admin: SessionUser = { id: adminRow.id, email: adminRow.email, name: adminRow.name, role: "ADMIN" };
    const dh: SessionUser = { id: dhRow.id, email: dhRow.email, name: dhRow.name, role: "DEPARTMENT_HEAD" };
    const lastAudit = (entityId: number) =>
      prisma.auditLog.findFirstOrThrow({ where: { entity: "Bom", entityId }, orderBy: { id: "desc" } });

    /* ── create validation: every rule answers with a message the user can act on ── */
    const one = [{ itemId: bolt.id, qty: 1 }];
    fails(await call(createBom({ lines: one }, admin)), 422, /Finished item/);
    fails(await call(createBom({ finishedItemId: 999999, lines: one }, admin)), 422, /Finished item not found/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [] }, admin)), 422, /at least one component/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: "", qty: "", size: " " }] }, admin)), 422, /at least one component/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: fgA.id, qty: 1 }] }, admin)), 422, /FG-A is the finished item itself/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: bolt.id, qty: 4, size: "M16" }, { itemId: bolt.id, qty: 2, size: " m16 " }] }, admin)), 422, /Line 2 repeats line 1 \(HW-BOLT, size m16\)/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: bolt.id, qty: 4 }, { itemId: nut.id, qty: 1 }, { itemId: bolt.id, qty: 1 }] }, admin)), 422, /Line 3 repeats line 1/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: bolt.id, qty: 1, vendorId: cust.id }] }, admin)), 422, /Customer A is a customer/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: bolt.id, qty: 1, vendorId: supOff.id }] }, admin)), 422, /vendor Old Supplier is inactive/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: bolt.id, qty: 1, scrapPct: 101 }] }, admin)), 422, /^Line 1 · Scrap %: must be between 0 and 100$/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: bolt.id, qty: 0 }] }, admin)), 422, /^Line 1 · Qty per unit: must be greater than 0$/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: bolt.id, qty: -2 }] }, admin)), 422, /Qty per unit: must be greater than 0/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: bolt.id, qty: 1, rate: -1 }] }, admin)), 422, /^Line 1 · Rate: cannot be negative$/);
    fails(await call(createBom({ finishedItemId: fgA.id, bomType: "ASSEMBLY", lines: one }, admin)), 422, /^BOM type: must be Manufacture or Kit$/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: oldItem.id, qty: 1 }] }, admin)), 422, /RM-OLD is inactive/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: rod.id, qty: 1, uomId: pcs.id }] }, admin)), 422, /PCS has no conversion/);
    fails(await call(createBom({ finishedItemId: fgA.id, code: "BAD CODE!", lines: one }, admin)), 422, /BOM code may use/);
    assert.equal(await prisma.bom.count(), 0, "rejected saves must not leave a BOM behind");

    /* ── create: auto code, revision 1, UOM default, trailing blank row ignored ── */
    const subBRes = ok(await call(createBom({
      finishedItemId: subB.id,
      lines: [
        { itemId: rod.id, qty: 1.5, uomId: mtr.id, scrapPct: 4, size: "Ø20" },
        { itemId: nut.id, qty: 2 },
        { itemId: "", qty: "", size: "" },
      ],
    }, admin)));
    assert.deepEqual(subBRes, { id: subBRes.id, code: "BOM-SUB-B", revision: 1, isActive: true });
    const subBRow = await prisma.bom.findUniqueOrThrow({ where: { id: subBRes.id }, include: { items: { orderBy: { sequence: "asc" } } } });
    assert.equal(subBRow.name, "SUB-B name", "name defaults to the finished item");
    assert.equal(subBRow.bomType, "MANUFACTURE");
    assert.deepEqual(subBRow.items.map((l) => l.sequence), [1, 2]);
    assert.equal(subBRow.items[0].uomId, mtr.id);
    assert.equal(subBRow.items[1].uomId, pcs.id, "line UOM defaults to the item's stock unit");
    assert.equal(Number(subBRow.items[0].scrapPct), 4);
    assert.equal((await lastAudit(subBRes.id)).action, "CREATE r1 · 2 lines");

    const fgARes = ok(await call(createBom({
      finishedItemId: fgA.id, code: "bom-fg-a", name: "FG A main", bomType: "manufacture",
      lines: [
        { itemId: subB.id, qty: 2 },
        { itemId: bolt.id, qty: 4, size: "M16", vendorId: supA.id, rate: 12, make: "Sunrise" },
        { itemId: bolt.id, qty: 2, size: "M10" }, // same item, different size: allowed
        { itemId: paint.id, qty: 0.25 },
      ],
    }, admin)));
    assert.equal(fgARes.code, "BOM-FG-A", "codes are stored upper-case");
    fails(await call(createBom({ finishedItemId: fgD.id, code: "BOM-FG-A", lines: one }, admin)), 409, /BOM-FG-A is already used \(BOM for FG-A\)/);

    /* ── explosion: scrap on top of the net quantity, alternate UOM converted to stock unit ── */
    const exploded = await explodeBom(fgARes.id, 10);
    assert.deepEqual(exploded.leaves.map((l) => [l.itemCode, l.qtyPlanned, l.qtyNet, l.scrapPct, l.uom]), [
      ["RM-ROD", 62.4, 60, 4, "KG"], // 1.5 MTR × 2 KG/MTR × (2 × 10) units, + 4 %
      ["HW-NUT", 40, 40, 0, "PCS"],
      ["HW-BOLT", 40, 40, 0, "PCS"],
      ["HW-BOLT", 20, 20, 0, "PCS"],
      ["CN-PAINT", 2.5, 2.5, 0, "LTR"],
    ]);
    assert.equal(exploded.leaves[0].bomPath, "FG-A (BOM-FG-A) → SUB-B (BOM-SUB-B) → RM-ROD");
    assert.equal(exploded.tree.children[0].code, "BOM-SUB-B");
    assert.equal(exploded.tree.children[0].requiredQty, 20);
    assert.equal(exploded.tree.children[0].children[0].netQty, 60);

    /* ── cost roll-up: line rate → sub-BOM → standard cost → purchase rate → missing ── */
    let costs = await computeBomCosts();
    const costB = costs.get(subBRes.id)!;
    assert.equal(costB.perUnit, 322); // 3 KG × 1.04 × 100 + 2 × standard 5
    assert.deepEqual(costB.lines.map((l) => [l.rateSource, l.qtyStock, l.qtyWithScrap, l.unitRate, l.cost]), [
      ["PURCHASE", 3, 3.12, 100, 312],
      ["STANDARD", 2, 2, 5, 10],
    ]);
    const costA = costs.get(fgARes.id)!;
    assert.equal(costA.perUnit, 712); // 2 × 322 + 4 × 12 + 2 × 10 + paint (no rate)
    assert.equal(costA.missingRates, 1);
    assert.deepEqual(costA.lines.map((l) => l.rateSource), ["SUB_BOM", "LINE", "PURCHASE", "NONE"]);

    /* ── one active BOM per item: 409 with a machine-readable code, replaceActive swaps ── */
    const d1 = ok(await call(createBom({ finishedItemId: fgD.id, lines: [{ itemId: bolt.id, qty: 1 }] }, admin)));
    const conflict = await call(createBom({ finishedItemId: fgD.id, code: "BOM-FG-D-V2", lines: [{ itemId: nut.id, qty: 1 }] }, admin));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "ACTIVE_BOM_EXISTS");
    assert.deepEqual(conflict.body.activeBom, { id: d1.id, code: "BOM-FG-D" });
    assert.equal(await prisma.bom.count({ where: { finishedItemId: fgD.id } }), 1);
    const d2 = ok(await call(createBom({ finishedItemId: fgD.id, code: "BOM-FG-D-V2", isActive: false, lines: [{ itemId: nut.id, qty: 1 }] }, admin)));
    assert.equal(d2.isActive, false);
    const d3 = ok(await call(createBom({ finishedItemId: fgD.id, isActive: "false", lines: [{ itemId: nut.id, qty: 2 }] }, admin)));
    assert.equal(d3.code, "BOM-FG-D-2", "auto code skips codes already taken");
    const d4 = ok(await call(createBom({ finishedItemId: fgD.id, code: "BOM-FG-D-V3", bomType: "kit", replaceActive: true, lines: [{ itemId: nut.id, qty: 3 }] }, admin)));
    assert.equal(d4.isActive, true);
    assert.equal((await prisma.bom.findUniqueOrThrow({ where: { id: d4.id } })).bomType, "KIT");
    assert.equal((await prisma.bom.findUniqueOrThrow({ where: { id: d1.id } })).isActive, false);
    assert.equal((await lastAudit(d1.id)).action, "DEACTIVATE (replaced by BOM-FG-D-V3)");

    /* ── circular structures fail closed (create, activate, update) ── */
    fails(await call(createBom({ finishedItemId: rod.id, lines: [{ itemId: fgA.id, qty: 1 }] }, admin)), 422, /Circular BOM: RM-ROD → FG-A → SUB-B → RM-ROD/);
    const rodDraft = ok(await call(createBom({ finishedItemId: rod.id, isActive: false, lines: [{ itemId: fgA.id, qty: 1 }] }, admin)));
    fails(await call(bomAction(rodDraft.id, "activate", {}, admin)), 422, /Circular BOM/);
    assert.equal((await prisma.bom.findUniqueOrThrow({ where: { id: rodDraft.id } })).isActive, false);
    fails(await call(updateBom(subBRes.id, { lines: [{ itemId: rod.id, qty: 1 }, { itemId: fgA.id, qty: 1 }] }, admin)), 422, /Circular BOM: SUB-B → FG-A → SUB-B/);
    fails(await call(updateBom(subBRes.id, { lines: [{ itemId: subB.id, qty: 1 }] }, admin)), 422, /SUB-B is the finished item itself/);
    assert.equal((await prisma.bom.findUniqueOrThrow({ where: { id: subBRes.id } })).revision, 1, "failed edits do not bump the revision");

    /* ── update: lines edited in place, revision + 1, audit with an old → new summary ── */
    const [rodLine, nutLine] = subBRow.items;
    const rodRow = { id: rodLine.id, itemId: rod.id, qty: 1.5, uomId: mtr.id, scrapPct: 5, rate: 150, size: "Ø20" };
    const rev2 = ok(await call(updateBom(subBRes.id, {
      code: "BOM-SUB-B", name: "SUB-B rev 2", bomType: "MANUFACTURE", isActive: true, notes: "Scrap raised after trial",
      lines: [rodRow, { id: nutLine.id, itemId: nut.id, qty: 3 }, { itemId: bolt.id, qty: 1, size: "M8" }],
    }, admin)));
    assert.equal(rev2.revision, 2);
    const afterRev2 = await prisma.bom.findUniqueOrThrow({ where: { id: subBRes.id }, include: { items: { orderBy: { sequence: "asc" } } } });
    assert.deepEqual(afterRev2.items.slice(0, 2).map((l) => l.id), [rodLine.id, nutLine.id], "existing rows keep their ids");
    assert.equal(afterRev2.items.length, 3);
    assert.equal(Number(afterRev2.items[0].scrapPct), 5);
    assert.equal(Number(afterRev2.items[0].rate), 150);
    assert.equal(Number(afterRev2.items[1].qty), 3);
    assert.equal(afterRev2.notes, "Scrap raised after trial");
    const rev2Audit = (await lastAudit(subBRes.id)).action;
    assert.match(rev2Audit, /^REVISE r1→r2: /);
    assert.match(rev2Audit, /RM-ROD scrap 4→5%, rate -→150/);
    assert.match(rev2Audit, /HW-NUT qty 2→3/);
    assert.match(rev2Audit, /\+HW-BOLT ×1/);

    // A line rate is per the line's UOM (150 per MTR = 75 per KG stock unit).
    costs = await computeBomCosts();
    assert.equal(costs.get(subBRes.id)!.perUnit, 261.25); // 1.5 × 1.05 × 150 + 3 × 5 + 1 × 10
    const subPlan = await planBom(subBRes.id, 1, { includeStock: false });
    assert.deepEqual([subPlan.rows[0].gross, subPlan.rows[0].rate, subPlan.rows[0].estCost], [3.15, 75, 236.25]);

    const rev3 = ok(await call(updateBom(subBRes.id, { lines: [rodRow, { id: nutLine.id, itemId: nut.id, qty: 3 }] }, admin)));
    assert.equal(rev3.revision, 3);
    assert.equal((await lastAudit(subBRes.id)).action, "REVISE r2→r3: −HW-BOLT");
    const fgALineId = (await prisma.bomItem.findFirstOrThrow({ where: { bomId: fgARes.id } })).id;
    fails(await call(updateBom(subBRes.id, { lines: [{ id: fgALineId, itemId: rod.id, qty: 1 }] }, admin)), 422, /does not belong to the BOM/);
    fails(await call(updateBom(subBRes.id, { code: "BOM-FG-A" }, admin)), 409, /already used/);
    const rev4 = ok(await call(updateBom(subBRes.id, { notes: "" }, admin)));
    assert.equal(rev4.revision, 4);
    const afterRev4 = await prisma.bom.findUniqueOrThrow({ where: { id: subBRes.id }, include: { items: true } });
    assert.equal(afterRev4.notes, null, "notes can be cleared");
    assert.equal(afterRev4.items.length, 2, "a header-only edit keeps the lines");

    /* ── deactivate: parents then consume the item as a stocked component ── */
    const off = ok(await call(bomAction(subBRes.id, "deactivate", {}, admin)));
    assert.equal(off.changed, true);
    assert.deepEqual(off.usedIn.map((b: { code: string }) => b.code), ["BOM-FG-A"]);
    const flat = await explodeBom(fgARes.id, 1);
    assert.deepEqual(flat.leaves.map((l) => [l.itemCode, l.qtyPlanned]), [["SUB-B", 2], ["HW-BOLT", 4], ["HW-BOLT", 2], ["CN-PAINT", 0.25]]);
    assert.equal(ok(await call(bomAction(subBRes.id, "activate", {}, admin))).changed, true);
    assert.equal((await explodeBom(fgARes.id, 1)).leaves[0].itemCode, "RM-ROD");

    /* ── copy: same item → inactive alternate; new item → active; activation with replace ── */
    const copy = ok(await call(bomAction(fgARes.id, "copy", {}, admin)));
    assert.deepEqual(copy, { id: copy.id, code: "BOM-FG-A-COPY", isActive: false });
    const copyRow = await prisma.bom.findUniqueOrThrow({ where: { id: copy.id }, include: { items: { orderBy: { sequence: "asc" } } } });
    assert.equal(copyRow.revision, 1);
    assert.equal(copyRow.name, "FG A main (copy)");
    assert.deepEqual(copyRow.items.map((l) => [l.itemId, Number(l.qty), l.size, l.sequence]), [
      [subB.id, 2, null, 1], [bolt.id, 4, "M16", 2], [bolt.id, 2, "M10", 3], [paint.id, 0.25, null, 4],
    ]);
    assert.equal((await lastAudit(copy.id)).action, "COPY from BOM-FG-A r1");
    const copyE = ok(await call(bomAction(fgARes.id, "copy", { finishedItemId: fgE.id }, admin)));
    assert.deepEqual(copyE, { id: copyE.id, code: "BOM-FG-E", isActive: true });
    fails(await call(bomAction(fgARes.id, "copy", { finishedItemId: bolt.id }, admin)), 422, /component of this BOM/);
    const activateCopy = await call(bomAction(copy.id, "activate", {}, admin));
    assert.equal(activateCopy.status, 409);
    assert.equal(activateCopy.body.code, "ACTIVE_BOM_EXISTS");
    ok(await call(bomAction(copy.id, "activate", { replaceActive: true }, admin)));
    assert.equal((await prisma.bom.findUniqueOrThrow({ where: { id: fgARes.id } })).isActive, false);
    ok(await call(bomAction(fgARes.id, "activate", { replaceActive: "true" }, admin)));
    assert.equal((await prisma.bom.findUniqueOrThrow({ where: { id: copy.id } })).isActive, false);
    fails(await call(bomAction(fgARes.id, "archive", {}, admin)), 404, /Unknown BOM action/);

    /* ── where used ── */
    const boltUse: DynamicJson[] = ok(await call(whereUsed(bolt.id)));
    assert.deepEqual(boltUse.filter((r) => r.code === "BOM-FG-A").map((r) => r.qty).sort((a, b) => a - b), [2, 4]);
    assert.deepEqual([...new Set(boltUse.map((r) => r.code))].sort(), ["BOM-FG-A", "BOM-FG-A-COPY", "BOM-FG-D", "BOM-FG-E"]);
    const rodUse: DynamicJson[] = ok(await call(whereUsed(rod.id)));
    assert.deepEqual(rodUse.map((r) => [r.code, r.qty, r.scrapPct, r.uom, r.isActive]), [["BOM-SUB-B", 1.5, 5, "MTR", true]]);

    /* ── planner: multi-level netting against free stock, open POs and requisitions ── */
    ok(await call(createBom({ finishedItemId: subQ.id, lines: [{ itemId: rmX.id, qty: 1 }, { itemId: rmY.id, qty: 4 }] }, admin)));
    const pRes = ok(await call(createBom({
      finishedItemId: fgP.id,
      lines: [{ itemId: subQ.id, qty: 2 }, { itemId: rmX.id, qty: 3, scrapPct: 10, vendorId: supB.id }],
    }, admin)));
    const date = new Date("2026-12-20T09:00:00.000Z");
    await prisma.stockLedger.create({ data: { itemId: rmX.id, warehouseId: wh.id, date, refType: "OPENING", qtyIn: 20, balance: 20 } });
    await prisma.stockLedger.create({ data: { itemId: subQ.id, warehouseId: wh.id, date, refType: "OPENING", qtyIn: 3, balance: 3 } });
    const pLines = await prisma.bomItem.findMany({ where: { bomId: pRes.id }, orderBy: { sequence: "asc" } });
    const planned = await prisma.productionBatch.create({
      data: {
        number: "PB-T-1", date, itemId: fgP.id, bomId: pRes.id, status: "PLANNED", qtyPlanned: 1,
        materials: { create: [{ itemId: rmX.id, qtyPlanned: 5, qtyConsumed: 0, bomItemId: pLines[1].id, bomPath: "FG-P → RM-X" }] },
      },
      include: { materials: true },
    });
    await prisma.productionBatch.create({ data: { number: "PB-T-2", date, itemId: fgP.id, status: "COMPLETED", qtyPlanned: 9, materials: { create: [{ itemId: rmX.id, qtyPlanned: 50, qtyConsumed: 0 }] } } });
    await prisma.productionBatch.create({ data: { number: "PB-T-3", date, itemId: fgP.id, status: "IN_PROGRESS", qtyPlanned: 1, materials: { create: [{ itemId: rmX.id, qtyPlanned: 2, qtyConsumed: 2 }] } } });
    await prisma.purchaseOrder.create({ data: { number: "PO-T-1", date, partyId: supA.id, status: "APPROVED", lines: { create: [{ itemId: rmY.id, description: "RM-Y", qty: 10, qtyReceived: 2, rate: 20 }] } } });
    await prisma.purchaseOrder.create({ data: { number: "PO-T-2", date, partyId: supA.id, status: "DRAFT", lines: { create: [{ itemId: rmY.id, description: "RM-Y", qty: 100, rate: 20 }] } } });
    await prisma.purchaseRequisition.create({ data: { number: "REQ-T-1", date, status: "PENDING_APPROVAL", lines: { create: [{ itemId: rmY.id, qty: 5 }] } } });
    await prisma.purchaseRequisition.create({ data: { number: "REQ-T-2", date, status: "DRAFT", lines: { create: [{ itemId: rmY.id, qty: 100 }] } } });

    const avail = await itemAvailability([rmX.id, rmY.id, subQ.id]);
    assert.deepEqual(avail.get(rmX.id), { onHand: 20, reserved: 5, free: 15, onOrder: 0, requested: 0 });
    assert.deepEqual(avail.get(rmY.id), { onHand: 0, reserved: 0, free: 0, onOrder: 8, requested: 5 });
    assert.deepEqual(avail.get(subQ.id), { onHand: 3, reserved: 0, free: 3, onOrder: 0, requested: 0 });

    const plan = await planBom(pRes.id, 5, { includeStock: true });
    assert.deepEqual(plan.rows.map((r) => [r.level, r.itemCode, r.action, r.gross, r.fromStock, r.net, r.onOrder, r.requested, r.toBuy, r.vendorName, r.estCost]), [
      [1, "SUB-Q", "MAKE", 10, 3, 7, 0, 0, 0, null, 0], // 3 sub-assemblies in stock: make 7
      [2, "RM-X", "BUY", 7, 7, 0, 0, 0, 0, null, 0], // free RM-X 15 → 8 left
      [2, "RM-Y", "BUY", 28, 0, 28, 8, 5, 15, "Supplier A", 300], // preferred vendor of the item
      [1, "RM-X", "BUY", 16.5, 8, 8.5, 0, 0, 8.5, "Supplier B", 425], // 3 × 5 + 10 % scrap, line vendor
    ]);
    assert.deepEqual(plan.buy.map((b) => [b.itemCode, b.qty, b.estCost]), [["RM-Y", 15, 300], ["RM-X", 8.5, 425]]);
    assert.deepEqual(plan.make.map((m) => [m.itemCode, m.qty, m.bomCode]), [["SUB-Q", 7, "BOM-SUB-Q"]]);
    assert.deepEqual(plan.totals, { lines: 4, shortLines: 2, buyItems: 2, estPurchaseCost: 725, materialCost: 2125 });

    const gross = await planBom(pRes.id, 5, { includeStock: false });
    assert.equal(gross.stockIncluded, false);
    assert.deepEqual(gross.buy.map((b) => [b.itemCode, b.qty, b.estCost]), [["RM-X", 26.5, 1325], ["RM-Y", 40, 800]]);

    // Stock figures follow the caller's stock permission.
    assert.equal(ok(await call(getBomPlan(pRes.id, "5", admin))).stockIncluded, true);
    assert.equal(ok(await call(getBomPlan(pRes.id, "5", dh))).stockIncluded, false);
    fails(await call(getBomPlan(pRes.id, "0", admin)), 422, /greater than zero/);
    const detailAdmin = ok(await call(getBom(fgARes.id, admin)));
    assert.equal(detailAdmin.cost.perUnit, 570.5); // 2 × (236.25 + 15) + 48 + 20
    assert.ok(detailAdmin.availability[String(bolt.id)], "stock roles get Q-Avail");
    assert.equal(ok(await call(getBom(fgARes.id, dh))).availability, null);
    fails(await call(getBom(999999, admin)), 404, /BOM not found/);

    /* ── BOMs already used in production ── */
    fails(await call(updateBom(pRes.id, { finishedItemId: fgE.id }, admin)), 409, /production batch/);
    ok(await call(updateBom(pRes.id, { lines: [{ id: pLines[0].id, itemId: subQ.id, qty: 2 }] }, admin)));
    const material = await prisma.productionMaterial.findUniqueOrThrow({ where: { id: planned.materials[0].id } });
    assert.equal(material.bomItemId, null, "removed line unlinks, but keeps, the batch material");
    assert.equal(material.bomPath, "FG-P → RM-X");

    /* ── route permissions declared by the extension ── */
    const perm = bomsExt.permission!;
    const write = { kind: "module", module: "boms", action: "write" };
    const read = { kind: "module", module: "boms", action: "read" };
    assert.deepEqual(perm("POST", ["boms"]), write);
    assert.deepEqual(perm("POST", ["boms", "7", "copy"]), write);
    assert.deepEqual(perm("POST", ["boms", "7", "activate"]), write);
    assert.deepEqual(perm("POST", ["boms", "7", "deactivate"]), write);
    assert.deepEqual(perm("PUT", ["boms", "7"]), write);
    assert.deepEqual(perm("GET", ["boms", "7"]), read);
    assert.deepEqual(perm("GET", ["boms", "7", "plan"]), read);
    assert.deepEqual(perm("GET", ["boms", "7", "cost"]), read);
    assert.deepEqual(perm("GET", ["boms", "where-used", "7"]), read);
    assert.deepEqual(perm("GET", ["boms", "stock"]), { kind: "module", module: "stock", action: "read" });
    assert.equal(perm("GET", ["boms"]), undefined, "list stays with the built-in handler");
    assert.equal(perm("GET", ["boms", "7", "explosion"]), undefined, "explosion stays with the built-in handler");
    assert.equal(perm("POST", ["boms", "7", "explode"]), undefined);
    assert.equal(perm("PUT", ["boms", "x"]), undefined);
    assert.equal(perm("DELETE", ["boms", "7"]), undefined);
    assert.equal(perm("GET", ["items"]), undefined);

    const fkErrors = await prisma.$queryRawUnsafe<{ count: number }[]>("PRAGMA foreign_key_check");
    assert.equal(fkErrors.length, 0);
  } finally {
    await db.cleanup();
  }
}

it("BOM validation, revisions, scrap explosion, cost roll-up, planner netting, copy/activate and where-used", { timeout: 120_000 }, run);
