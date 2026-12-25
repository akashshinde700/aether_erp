/**
 * Round 3 · B8a issueGates — issue-slip gates (work-order release, BOM, project, over-issue, ATP),
 * consumption with returns to the store / MR / lots, production create gates (alternate BOM, approval,
 * project BOM, over-production cap) and POST /production/:id/cancel.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<unknown>): Promise<CallResult> {
  try {
    const response = await promise;
    if (response instanceof Response) return { status: response.status, body: await response.json() };
    return { status: 200, body: response };
  } catch (error) {
    if (error instanceof Response) return { status: error.status, body: await error.json() };
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult, message?: string): Json {
  assert.ok(result.status >= 200 && result.status < 300, `${message ? `${message}: ` : ""}expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
}

let db: TestDb;
let prisma: PrismaClient;
let misc: typeof import("../src/server/api/misc");
let actions: typeof import("../src/server/api/actions");
let documents: typeof import("../src/server/api/documents");
let cancel: typeof import("../src/server/api/productionCancel");
let create: typeof import("../src/server/api/productionCreate");
let ext: typeof import("../src/server/api/ext/production");
let rbac: typeof import("../src/server/api/rbac");
let stock: typeof import("../src/lib/stock");
let reservations: typeof import("../src/lib/reservations");
let mrs: typeof import("../src/lib/materialRequirements");
let lots: typeof import("../src/server/api/lots");
let today: string;
let DAY: Date;
let companyId: number;
const users = {} as Record<"admin" | "manager" | "staff" | "operator", SessionUser>;
const wh = {} as Record<"main" | "rm" | "bay" | "fg" | "qc", number>;

before(async () => {
  db = await setupPrismaTestDb();
  prisma = db.prisma;
  misc = await import("../src/server/api/misc");
  actions = await import("../src/server/api/actions");
  documents = await import("../src/server/api/documents");
  cancel = await import("../src/server/api/productionCancel");
  create = await import("../src/server/api/productionCreate");
  ext = await import("../src/server/api/ext/production");
  rbac = await import("../src/server/api/rbac");
  stock = await import("../src/lib/stock");
  reservations = await import("../src/lib/reservations");
  mrs = await import("../src/lib/materialRequirements");
  lots = await import("../src/server/api/lots");
  const { todayISO } = await import("../src/lib/format");
  today = todayISO();
  DAY = new Date(`${today}T00:00:00.000Z`);
  const mk = async (email: string, role: string): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never } });
    return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
  };
  users.admin = await mk("admin@gates.test", "ADMIN");
  users.manager = await mk("manager@gates.test", "MANAGER");
  users.staff = await mk("staff@gates.test", "STAFF");
  users.operator = await mk("operator@gates.test", "OPERATOR");
  companyId = (await prisma.company.create({ data: { name: "Demo Works", gstin: "27ABCDE1234F1Z0" } })).id;
  for (const [key, code] of [["main", "WH-MAIN"], ["rm", "WH-RM"], ["bay", "WH-BAY"], ["fg", "WH-FG"], ["qc", "WH-QC"]] as const) {
    wh[key] = (await prisma.warehouse.create({ data: { code, name: `${code} store` } })).id;
  }
});
after(async () => {
  await db?.cleanup();
});

const flags = (data: Record<string, unknown>) => prisma.company.update({ where: { id: companyId }, data: data as never });
const resetFlags = () => flags({ requireWorkOrderRelease: false, requireBomApproval: false, productionTolerancePct: 10, booksLockedUntil: null });
const item = (code: string, data: Record<string, unknown> = {}) => prisma.item.create({ data: { code, name: `${code} name`, ...data } as never });
const opening = (itemId: number, warehouseId: number, qty: number) =>
  stock.postMovement({ itemId, warehouseId, date: DAY, refType: "OPENING", qtyIn: qty, notes: "Opening stock" });
async function onHand(itemId: number, warehouseId: number): Promise<number> {
  const agg = await prisma.stockLedger.aggregate({ where: { itemId, warehouseId }, _sum: { qtyIn: true, qtyOut: true } });
  return Math.round((Number(agg._sum.qtyIn ?? 0) - Number(agg._sum.qtyOut ?? 0)) * 1000) / 1000;
}
/** FG = 2 × RMA (standard BOM-<sfx>); inactive alternate BOM-<sfx>-ALT (rev 2) = 3 × RMB. */
async function family(sfx: string) {
  const fg = await item(`FG-${sfx}`, { type: "FINISHED" });
  const rmA = await item(`RMA-${sfx}`, { type: "RAW_MATERIAL" });
  const rmB = await item(`RMB-${sfx}`, { type: "RAW_MATERIAL" });
  const bom = await prisma.bom.create({ data: { code: `BOM-${sfx}`, name: `${sfx} standard`, finishedItemId: fg.id, items: { create: [{ itemId: rmA.id, qty: 2 }] } } });
  const alt = await prisma.bom.create({
    data: { code: `BOM-${sfx}-ALT`, name: `${sfx} alternate`, finishedItemId: fg.id, isActive: false, revision: 2, items: { create: [{ itemId: rmB.id, qty: 3 }] } },
  });
  return { fg, rmA, rmB, bom, alt };
}
let jcSeq = 0;
function jobcard(data: { itemId?: number | null; bomId?: number | null; qty: number; status?: string; released?: boolean; projectId?: number | null; assignedOperatorId?: number | null }) {
  jcSeq += 1;
  return prisma.jobcard.create({
    data: {
      number: `JC-T-${String(jcSeq).padStart(4, "0")}`, date: DAY, itemDescription: "Test work order", qtyOrdered: data.qty,
      itemId: data.itemId ?? null, bomId: data.bomId ?? null, status: (data.status ?? "DRAFT") as never,
      releasedAt: data.released ? new Date() : null, projectId: data.projectId ?? null, assignedOperatorId: data.assignedOperatorId ?? null,
    },
  });
}
const slip = (body: Record<string, unknown>, user: SessionUser = users.staff) =>
  call(misc.createIssueSlip({ date: today, warehouseId: wh.rm, bay: "BAY-01", ...body }, user));
const batch = (body: Record<string, unknown>, user: SessionUser = users.staff) =>
  call(documents.createDoc("production", { date: today, ...body }, user));
const consume = (id: number, body: Record<string, unknown>, user: SessionUser = users.staff) =>
  call(actions.runAction("issue-slips", id, "consume", undefined, body, user));
const cancelBatch = (id: number, body: Record<string, unknown>, user: SessionUser = users.staff) =>
  call(cancel.cancelProductionBatch(id, body, user));

describe("issue slip gates", () => {
  it("keeps the legacy issue path and validates the BOM, the store and the lines", async () => {
    await resetFlags();
    const f = await family("LEG");
    const other = await family("LEGX");
    await opening(f.rmA.id, wh.rm, 100);
    const created = ok(await slip({ lines: [{ itemId: f.rmA.id, qty: 10, remarks: "Cut to blanks" }] }));
    const s = await prisma.issueSlip.findUniqueOrThrow({ where: { id: created.id }, include: { lines: true } });
    assert.equal(s.status, "ISSUED");
    assert.equal(s.projectId, null);
    assert.equal(s.materialRequirementId, null);
    assert.equal(s.lines[0].requiredQty, null, "no requirement without a work order");
    assert.equal(s.lines[0].remarks, "Cut to blanks");
    assert.equal(await onHand(f.rmA.id, wh.rm), 90);
    assert.equal(await onHand(f.rmA.id, wh.bay), 10);
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "IssueSlip", entityId: s.id, action: "CREATE" } }));

    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const line = [{ itemId: f.rmA.id, qty: 1 }];
    rejected(await slip({ jobcardId: jc.id, bomId: "abc", lines: line }), 422, /Invalid BOM/);
    rejected(await slip({ jobcardId: jc.id, bomId: 999999, lines: line }), 422, /BOM not found/);
    rejected(await slip({ jobcardId: jc.id, bomId: other.bom.id, lines: line }), 422, new RegExp(`different item than jobcard ${jc.number}`));
    rejected(await slip({ lines: [{ itemId: f.rmA.id, qty: -2 }] }), 422, /cannot be negative/);
    rejected(await slip({ warehouseId: wh.qc, lines: line }), 422, /QC hold or rejected/);
    rejected(await slip({ warehouseId: wh.bay, lines: line }), 422, /bay warehouse into itself/);
    const service = await item("SVC-LEG", { type: "SERVICE" });
    rejected(await slip({ lines: [{ itemId: service.id, qty: 1 }] }), 422, /service item/);
    rejected(await slip({ lines: [] }), 422, /at least one line/);
    rejected(await slip({ bay: "", lines: line }), 422, /Select the bay/);
    assert.equal(await onHand(f.rmA.id, wh.rm), 90, "refused slips post nothing");
  });

  it("an inactive alternate BOM needs a reason from staff, not from an Admin or for the work order's own BOM", async () => {
    await resetFlags();
    const f = await family("ALT");
    await opening(f.rmB.id, wh.rm, 100);
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const line = [{ itemId: f.rmB.id, qty: 3 }];
    rejected(await slip({ jobcardId: jc.id, bomId: f.alt.id, lines: line }), 422, /BOM BOM-ALT-ALT is inactive — give a reason to use this alternate/);
    rejected(await slip({ jobcardId: jc.id, bomId: f.alt.id, alternateBomReason: "x", lines: line }), 422, /at least 3 characters/);
    const viaStaff = ok(await slip({ jobcardId: jc.id, bomId: f.alt.id, alternateBomReason: "Primary grade short", notes: "Rush", lines: line }));
    const s1 = await prisma.issueSlip.findUniqueOrThrow({ where: { id: viaStaff.id }, include: { lines: true } });
    assert.equal(s1.notes, "Rush\nAlternate BOM BOM-ALT-ALT (rev 2, inactive) used instead of the active BOM BOM-ALT. Reason: Primary grade short");
    assert.equal(s1.bomId, f.alt.id);
    assert.equal(Number(s1.lines[0].requiredQty), 30, "the requirement follows the slip's BOM (3 × 10)");
    const viaAdmin = ok(await slip({ jobcardId: jc.id, bomId: f.alt.id, lines: line }, users.admin));
    assert.equal(
      (await prisma.issueSlip.findUniqueOrThrow({ where: { id: viaAdmin.id } })).notes,
      "Alternate BOM BOM-ALT-ALT (rev 2, inactive) used instead of the active BOM BOM-ALT.",
    );
    const own = await jobcard({ itemId: f.fg.id, bomId: f.alt.id, qty: 10 });
    ok(await slip({ jobcardId: own.id, bomId: f.alt.id, lines: line }), "the work order's own (retired) BOM needs no reason");
  });

  it("requireWorkOrderRelease: material only for released work orders (IN_PROGRESS grandfathered); production too", async () => {
    await resetFlags();
    const f = await family("REL");
    await opening(f.rmA.id, wh.rm, 100);
    const draft = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const line = [{ itemId: f.rmA.id, qty: 2 }];
    ok(await slip({ jobcardId: draft.id, lines: line }), "flag off: an unreleased work order still takes material");
    ok(await slip({ lines: line }), "flag off: no work order needed");
    await flags({ requireWorkOrderRelease: true });
    try {
      rejected(await slip({ lines: line }), 422, /Select the work order/);
      rejected(await slip({ jobcardId: draft.id, lines: line }), 409, new RegExp(`Release the work order first — ${draft.number} is not released yet`));
      const running = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10, status: "IN_PROGRESS" });
      ok(await slip({ jobcardId: running.id, lines: line }), "IN_PROGRESS work orders are grandfathered");
      const released = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10, released: true });
      ok(await slip({ jobcardId: released.id, lines: line }));
      rejected(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: draft.id, qtyPlanned: 5 }), 409, /Release the work order first/);
      ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: released.id, qtyPlanned: 5 }));
      ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, qtyPlanned: 5 }), "a batch without a work order is still allowed");
    } finally {
      await resetFlags();
    }
  });

  it("requireBomApproval: draft / under-review / rejected BOMs are refused on slips and batches; superseded stays usable", async () => {
    await resetFlags();
    const f = await family("APR");
    await opening(f.rmA.id, wh.rm, 100);
    const draftBom = await prisma.bom.create({
      data: { code: "BOM-APR-D", name: "Draft", finishedItemId: f.fg.id, status: "DRAFT", items: { create: [{ itemId: f.rmA.id, qty: 2 }] } },
    });
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const line = [{ itemId: f.rmA.id, qty: 1 }];
    ok(await slip({ jobcardId: jc.id, bomId: draftBom.id, lines: line }), "flag off: as before");
    await flags({ requireBomApproval: true });
    try {
      rejected(await slip({ jobcardId: jc.id, bomId: draftBom.id, lines: line }), 409, /BOM BOM-APR-D is .* only an approved BOM can be used to issue material/);
      rejected(await batch({ itemId: f.fg.id, bomId: draftBom.id, qtyPlanned: 1 }), 409, /only an approved BOM can be used to plan production/);
      for (const status of ["UNDER_REVIEW", "REJECTED"]) {
        await prisma.bom.update({ where: { id: draftBom.id }, data: { status: status as never } });
        rejected(await batch({ itemId: f.fg.id, bomId: draftBom.id, qtyPlanned: 1 }), 409, /only an approved BOM/);
      }
      await prisma.bom.update({ where: { id: draftBom.id }, data: { status: "SUPERSEDED" } });
      ok(await batch({ itemId: f.fg.id, bomId: draftBom.id, qtyPlanned: 1 }), "in-flight work keeps a superseded BOM");
      ok(await slip({ jobcardId: jc.id, bomId: f.bom.id, lines: line }));
    } finally {
      await resetFlags();
    }
  });

  it("books the work order's project on slips and batches; refuses a held project, another project or its BOM", async () => {
    await resetFlags();
    const f = await family("PRJ");
    await opening(f.rmA.id, wh.rm, 100);
    const p1 = await prisma.project.create({ data: { code: "PRJ-T-001", name: "Demo conveyor line", status: "ACTIVE" } });
    const p2 = await prisma.project.create({ data: { code: "PRJ-T-002", name: "Demo hoist", status: "ACTIVE" } });
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10, projectId: p1.id });
    const line = [{ itemId: f.rmA.id, qty: 2 }];
    const s = ok(await slip({ jobcardId: jc.id, lines: line }));
    assert.equal((await prisma.issueSlip.findUniqueOrThrow({ where: { id: s.id } })).projectId, p1.id);
    const b = ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: jc.id, qtyPlanned: 2 }));
    assert.equal((await prisma.productionBatch.findUniqueOrThrow({ where: { id: b.id } })).projectId, p1.id);
    rejected(await slip({ jobcardId: jc.id, projectId: p2.id, lines: line }), 422, /belongs to another project/);
    const p2Bom = await prisma.bom.create({
      data: { code: "BOM-PRJ-P2", name: "Hoist variant", finishedItemId: f.fg.id, projectId: p2.id, items: { create: [{ itemId: f.rmA.id, qty: 2 }] } },
    });
    rejected(await batch({ itemId: f.fg.id, bomId: p2Bom.id, jobcardId: jc.id, qtyPlanned: 1 }), 422, /BOM BOM-PRJ-P2 belongs to project PRJ-T-002/);
    rejected(await slip({ jobcardId: jc.id, bomId: p2Bom.id, lines: line }), 422, /belongs to project PRJ-T-002/);
    await prisma.project.update({ where: { id: p1.id }, data: { status: "ON_HOLD" } });
    rejected(await slip({ jobcardId: jc.id, lines: line }), 409);
    rejected(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: jc.id, qtyPlanned: 1 }), 409);
  });

  it("needs an over-issue reason beyond the requirement plus tolerance and tells the managers", async () => {
    await resetFlags(); // 10 % tolerance
    const f = await family("OVR");
    const extra = await item("RMC-OVR", { type: "CONSUMABLE" });
    await opening(f.rmA.id, wh.rm, 100);
    await opening(extra.id, wh.rm, 10);
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 }); // RMA 2 × 10 = 20, cap 22
    const s1 = ok(await slip({ jobcardId: jc.id, lines: [{ itemId: f.rmA.id, qty: 15 }] }));
    const l1 = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: s1.id } });
    assert.equal(Number(l1.requiredQty), 20);
    assert.equal(l1.overIssueReason, null);
    ok(await slip({ jobcardId: jc.id, lines: [{ itemId: f.rmA.id, qty: 7 }] }), "22 is within the 10 % tolerance");
    rejected(
      await slip({ jobcardId: jc.id, lines: [{ itemId: f.rmA.id, qty: 1 }] }), 422,
      new RegExp(`Over-issue: RMA-OVR — issuing 1 brings ${jc.number} to 23 against a requirement of 20 \\(\\+10% tolerance\\).*give an over-issue reason`),
    );
    rejected(await slip({ jobcardId: jc.id, lines: [{ itemId: f.rmA.id, qty: 1, overIssueReason: "no" }] }), 422, /over-issue reason/);
    const before = await prisma.notification.count({ where: { type: "APPROVAL" } });
    const s3 = ok(await slip({ jobcardId: jc.id, lines: [{ itemId: f.rmA.id, qty: 1, overIssueReason: "Two blanks scrapped at bending" }] }));
    assert.equal(s3.overIssues, 1);
    const l3 = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: s3.id } });
    assert.equal(l3.overIssueReason, "Two blanks scrapped at bending");
    assert.equal(Number(l3.requiredQty), 20);
    assert.ok((await prisma.notification.count({ where: { type: "APPROVAL" } })) >= before + 2, "the Admin and the Manager are told");
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "IssueSlip", entityId: s3.id, action: "CREATE" } });
    assert.match(JSON.stringify(audit.details), /Two blanks scrapped at bending/);
    // a manager's over-issue needs the reason too, but nobody is notified
    const quiet = await prisma.notification.count({ where: { type: "APPROVAL" } });
    rejected(await slip({ jobcardId: jc.id, lines: [{ itemId: f.rmA.id, qty: 1 }] }, users.manager), 422, /over-issue reason/);
    ok(await slip({ jobcardId: jc.id, overIssueReason: "Setting-up pieces", lines: [{ itemId: f.rmA.id, qty: 1 }] }, users.manager));
    assert.equal(await prisma.notification.count({ where: { type: "APPROVAL" } }), quiet);
    // material that is not on the requirement at all
    rejected(await slip({ jobcardId: jc.id, lines: [{ itemId: extra.id, qty: 1 }] }), 422, new RegExp(`RMC-OVR is not on the requirement of ${jc.number}`));
    ok(await slip({ jobcardId: jc.id, overIssueReason: "Cleaning rags for the fixture", lines: [{ itemId: extra.id, qty: 1 }] }));
  });

  it("issues against the work order's MR and keeps stock reserved for other documents (ATP)", async () => {
    await resetFlags();
    const fg = await item("FG-MR", { type: "FINISHED" });
    const rm = await item("RM-MR", { type: "RAW_MATERIAL" });
    const bom = await prisma.bom.create({ data: { code: "BOM-MR", name: "MR family", finishedItemId: fg.id, items: { create: [{ itemId: rm.id, qty: 2 }] } } });
    await opening(rm.id, wh.rm, 25);
    const jc = await jobcard({ itemId: fg.id, bomId: bom.id, qty: 10 });
    const mr = await prisma.$transaction(async (tx) => {
      const ref = await mrs.buildRequirement(tx, { source: "WO_RELEASE", bomId: bom.id, qty: 10, jobcardId: jc.id, warehouseId: wh.rm }, users.admin);
      await mrs.reserveForRequirement(tx, ref.id, users.admin);
      await reservations.reserve(tx, { itemId: rm.id, warehouseId: wh.rm, qty: 5, refType: "MANUAL", refId: 1, notes: "Held for a demo customer" }, users.admin);
      return ref;
    });
    const mrLine = () => prisma.materialRequirementLine.findFirstOrThrow({ where: { requirementId: mr.id, itemId: rm.id } });
    assert.equal(Number((await mrLine()).reservedQty), 20);
    const s = ok(await slip({ jobcardId: jc.id, lines: [{ itemId: rm.id, qty: 20 }] }), "the MR's own reservation does not block its issue");
    const row = await prisma.issueSlip.findUniqueOrThrow({ where: { id: s.id }, include: { lines: true } });
    assert.equal(row.materialRequirementId, mr.id);
    assert.equal(Number(row.lines[0].requiredQty), 20);
    assert.equal(Number((await mrLine()).issuedQty), 20);
    // 5 left in the store, all of it held for another document
    rejected(await slip({ jobcardId: jc.id, lines: [{ itemId: rm.id, qty: 2 }] }), 409, /available to promise/);
    // the unused part goes back to the store and off the MR
    ok(await consume(s.id, { qty: { [row.lines[0].id]: 16 } }));
    assert.equal(Number((await mrLine()).issuedQty), 16);
    assert.equal(await onHand(rm.id, wh.rm), 9);
    assert.equal(await onHand(rm.id, wh.bay), 0);
  });
});

describe("issue slip consumption", () => {
  it("consumes what is still open on each line and returns the rest (qtyConsumed / qtyReturned)", async () => {
    await resetFlags();
    const a = await item("RM-CON-A");
    const b = await item("RM-CON-B");
    await opening(a.id, wh.rm, 50);
    await opening(b.id, wh.rm, 50);
    const s = ok(await slip({ lines: [{ itemId: a.id, qty: 10 }, { itemId: b.id, qty: 4 }] }));
    const [la, lb] = await prisma.issueSlipLine.findMany({ where: { slipId: s.id }, orderBy: { id: "asc" } });
    // 3 of A were already booked as consumed (by a completed production batch)
    await prisma.issueSlipLine.update({ where: { id: la.id }, data: { qtyConsumed: 3 } });
    rejected(await consume(s.id, { qty: { [la.id]: 8 } }), 422, /cannot exceed what is still open on the line \(7/);
    assert.equal((await prisma.issueSlip.findUniqueOrThrow({ where: { id: s.id } })).status, "ISSUED", "a refused consumption changes nothing");
    const res = ok(await consume(s.id, { qty: { [lb.id]: 1 } }));
    assert.deepEqual([res.consumed, res.returned], [8, 3]);
    const after = await prisma.issueSlipLine.findMany({ where: { slipId: s.id }, orderBy: { id: "asc" } });
    assert.deepEqual(after.map((l) => [Number(l.qtyConsumed), Number(l.qtyReturned)]), [[10, 0], [1, 3]]);
    const rows = await prisma.stockLedger.findMany({
      where: { refId: s.id, refType: { in: ["BAY_CONSUME", "ISSUE_SLIP_RETURN_OUT", "ISSUE_SLIP_RETURN"] } },
      orderBy: { id: "asc" },
    });
    assert.deepEqual(rows.map((r) => [r.refType, r.itemId, Number(r.qtyIn) || -Number(r.qtyOut)]), [
      ["BAY_CONSUME", a.id, -7], ["BAY_CONSUME", b.id, -1], ["ISSUE_SLIP_RETURN_OUT", b.id, -3], ["ISSUE_SLIP_RETURN", b.id, 3],
    ]);
    assert.equal(await onHand(b.id, wh.rm), 49);
    assert.equal((await prisma.issueSlip.findUniqueOrThrow({ where: { id: s.id } })).status, "CONSUMED");
    rejected(await consume(s.id, {}), 409, /Only an issued slip/);
    const s2 = ok(await slip({ lines: [{ itemId: a.id, qty: 10 }] }));
    const l2 = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: s2.id } });
    rejected(await consume(s2.id, { qty: { [l2.id]: 11 } }), 422, /Consumed quantity \(11\) cannot exceed issued quantity \(10\)/);
    rejected(await consume(s2.id, { qty: { [l2.id]: -1 } }), 422, /cannot be negative/);
  });

  it("returns unused lot quantities to the slip's lots, latest allocation first", async () => {
    await resetFlags();
    const rm = await item("RM-LOT", { lotTracked: true });
    await opening(rm.id, wh.rm, 50);
    ok(await call(lots.openingLots({ itemId: rm.id, warehouseId: wh.rm, date: today, lots: [{ lotNo: "LOT-T-A", qty: 30 }, { lotNo: "LOT-T-B", qty: 20 }] }, users.admin)));
    const lotA = await prisma.inventoryLot.findFirstOrThrow({ where: { lotNo: "LOT-T-A" } });
    const lotB = await prisma.inventoryLot.findFirstOrThrow({ where: { lotNo: "LOT-T-B" } });
    const s = ok(await slip({ lines: [{ itemId: rm.id, qty: 25 }] }, users.admin));
    ok(await call(lots.allocateLots({
      refType: "ISSUE_SLIP", refId: s.id,
      lines: [{ itemId: rm.id, lotId: lotA.id, qty: 15 }, { itemId: rm.id, lotId: lotB.id, qty: 10 }],
    }, users.admin)));
    const line = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: s.id } });
    const res = ok(await consume(s.id, { qty: { [line.id]: 12 } }, users.admin));
    assert.equal(res.returned, 13);
    assert.equal(res.lotsReturned, 2);
    const net = async (lotId: number) => {
      const m = await prisma.lotMovement.aggregate({ where: { lotId, refType: "ISSUE_SLIP", refId: s.id }, _sum: { qtyIn: true, qtyOut: true } });
      return Number(m._sum.qtyOut ?? 0) - Number(m._sum.qtyIn ?? 0);
    };
    assert.equal(await net(lotB.id), 0, "the latest allocation goes back first");
    assert.equal(await net(lotA.id), 12, "the lots still allocated equal what stays consumed");
    assert.equal(Number((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotA.id } })).qtyAvailable), 18);
    assert.equal(Number((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotB.id } })).qtyAvailable), 20);
    assert.equal(await onHand(rm.id, wh.rm), 38);
  });

  it("asks for a manual lot return for serial-tracked items or a user without lots write", async () => {
    await resetFlags();
    const rm = await item("RM-LOT-OP", { lotTracked: true });
    await opening(rm.id, wh.rm, 10);
    ok(await call(lots.openingLots({ itemId: rm.id, warehouseId: wh.rm, date: today, lots: [{ lotNo: "LOT-T-OP", qty: 10 }] }, users.admin)));
    const lot = await prisma.inventoryLot.findFirstOrThrow({ where: { lotNo: "LOT-T-OP" } });
    const jc = await jobcard({ qty: 1, assignedOperatorId: users.operator.id, status: "IN_PROGRESS" });
    const s = ok(await slip({ jobcardId: jc.id, lines: [{ itemId: rm.id, qty: 6 }] }, users.admin));
    ok(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: s.id, lines: [{ itemId: rm.id, lotId: lot.id, qty: 6 }] }, users.admin)));
    const line = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: s.id } });
    rejected(
      await consume(s.id, { qty: { [line.id]: 4 } }, users.operator), 409,
      new RegExp(`Return the unused lots/serials of RM-LOT-OP at /lots/allocate\\?refType=ISSUE_SLIP&refId=${s.id} first`),
    );
    assert.equal((await prisma.issueSlip.findUniqueOrThrow({ where: { id: s.id } })).status, "ISSUED");
    ok(await consume(s.id, {}, users.operator), "consuming everything leaves nothing to return");

    const ser = await item("RM-SER", { lotTracked: true, serialTracked: true });
    await opening(ser.id, wh.rm, 3);
    const s2 = ok(await slip({ lines: [{ itemId: ser.id, qty: 3 }] }, users.admin));
    const serLot = await prisma.inventoryLot.create({
      data: { lotNo: "LOT-T-SER", itemId: ser.id, warehouseId: wh.rm, qtyReceived: 3, qtyAvailable: 0, sourceType: "OPENING" },
    });
    await prisma.lotMovement.create({
      data: { itemId: ser.id, lotId: serLot.id, warehouseId: wh.rm, date: DAY, refType: "ISSUE_SLIP", refId: s2.id, refNo: s2.number, qtyOut: 3 },
    });
    const l2 = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: s2.id } });
    rejected(await consume(s2.id, { qty: { [l2.id]: 1 } }, users.admin), 409, /Return the unused lots\/serials of RM-SER/);
    assert.equal((await prisma.issueSlip.findUniqueOrThrow({ where: { id: s2.id } })).status, "ISSUED");
  });
});

describe("production create gates", () => {
  it("an inactive alternate BOM needs a reason from staff; admins and the work order's own BOM keep the round-2 remark", async () => {
    await resetFlags();
    const f = await family("PAL");
    const load = (id: number) => prisma.productionBatch.findUniqueOrThrow({ where: { id }, include: { materials: true } });
    rejected(await batch({ itemId: f.fg.id, bomId: f.alt.id, qtyPlanned: 2 }), 422, /BOM BOM-PAL-ALT is inactive — give a reason to use this alternate/);
    const viaStaff = await load(ok(await batch({ itemId: f.fg.id, bomId: f.alt.id, qtyPlanned: 2, alternateBomReason: "Primary grade short", notes: "Rush order" })).id);
    assert.equal(viaStaff.notes, "Rush order\nAlternate BOM BOM-PAL-ALT (rev 2, inactive) used instead of the active BOM BOM-PAL. Reason: Primary grade short");
    assert.deepEqual(viaStaff.materials.map((m) => [m.itemId, Number(m.qtyPlanned)]), [[f.rmB.id, 6]]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "ProductionBatch", entityId: viaStaff.id, action: "CREATE" } });
    assert.match(JSON.stringify(audit.details), /Primary grade short/);
    const viaAdmin = await load(ok(await batch({ itemId: f.fg.id, bomId: f.alt.id, qtyPlanned: 2, notes: "Rush order" }, users.admin)).id);
    assert.equal(viaAdmin.notes, "Rush order\nAlternate BOM BOM-PAL-ALT (rev 2, inactive) used instead of the active BOM BOM-PAL.");
    const own = await jobcard({ itemId: f.fg.id, bomId: f.alt.id, qty: 10 });
    ok(await batch({ itemId: f.fg.id, bomId: f.alt.id, jobcardId: own.id, qtyPlanned: 2 }), "the work order's own BOM");
    const active = await load(ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, qtyPlanned: 2 })).id);
    assert.equal(active.notes, null);
  });

  it("caps planned production at the order plus tolerance; rework and cancelled batches don't count; managers override with a reason", async () => {
    await resetFlags(); // 10 %
    const f = await family("CAP");
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 100 });
    const plan = (qty: number, extra: Record<string, unknown> = {}, user: SessionUser = users.staff) =>
      batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: jc.id, qtyPlanned: qty, ...extra }, user);
    const b1 = ok(await plan(60));
    const b2 = ok(await plan(50));
    rejected(await plan(1), 422, new RegExp(`Over-production: ${jc.number} is for 100; with this batch 111 would be planned, above the cap of 110.*ask an Admin or Manager`));
    await prisma.productionBatch.create({
      data: { number: "PB-T-RW1", date: DAY, itemId: f.fg.id, jobcardId: jc.id, qtyPlanned: 20, reworkOfBatchId: b1.id, status: "PLANNED" },
    });
    const cap = await create.productionCapFor(prisma, { id: jc.id, number: jc.number, qtyOrdered: jc.qtyOrdered });
    assert.deepEqual([cap.planned, cap.cap, cap.headroom, cap.tolerancePct], [110, 110, 0, 10], "rework batches are outside the cap");
    ok(await cancelBatch(b2.id, { reason: "Machine down for a week" }));
    ok(await plan(50), "a cancelled batch frees its quantity");
    rejected(await plan(5, {}, users.manager), 422, /give an over-production reason to override the cap/);
    const over = ok(await plan(5, { overrideReason: "Customer added five spares" }, users.manager));
    const row = await prisma.productionBatch.findUniqueOrThrow({ where: { id: over.id } });
    assert.match(String(row.notes), /Over-production approved by manager: 115 planned against 100 ordered \(cap 110\)\. Reason: Customer added five spares/);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "ProductionBatch", entityId: over.id, action: "CREATE" } });
    assert.match(JSON.stringify(audit.details), /overProduction/);
    await flags({ productionTolerancePct: 0 });
    try {
      const tight = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
      ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: tight.id, qtyPlanned: 10 }));
      rejected(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: tight.id, qtyPlanned: 0.5 }), 422, /above the cap of 10 \(0% tolerance/);
    } finally {
      await resetFlags();
    }
  });
});

describe("production cancel", () => {
  it("cancels a planned or in-progress batch with a reason", async () => {
    await resetFlags();
    const f = await family("CXP");
    const p = ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, qtyPlanned: 1 }));
    rejected(await cancelBatch(p.id, {}), 422, /reason/i);
    rejected(await cancelBatch(p.id, { reason: "no" }), 422, /reason/i);
    const res = ok(await cancelBatch(p.id, { reason: "Planned twice" }));
    assert.deepEqual([res.status, res.from], ["CANCELLED", "PLANNED"]);
    const row = await prisma.productionBatch.findUniqueOrThrow({ where: { id: p.id } });
    assert.equal(row.status, "CANCELLED");
    assert.equal(row.cancelReason, "Planned twice");
    assert.ok(row.cancelledAt);
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "ProductionBatch", entityId: p.id, action: "CANCEL" } }));
    rejected(await cancelBatch(p.id, { reason: "Once more" }), 409, /already cancelled/);
    const ip = ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, qtyPlanned: 1 }));
    await prisma.productionBatch.update({ where: { id: ip.id }, data: { status: "IN_PROGRESS" } });
    assert.equal(ok(await cancelBatch(ip.id, { reason: "Tooling broke" })).from, "IN_PROGRESS");
    rejected(await cancelBatch(999999, { reason: "Missing batch" }), 404);
  });

  it("reverses a completed batch (Admin / Manager) unless its output was used or a rework batch or locked books stop it", async () => {
    await resetFlags();
    const f = await family("CXL");
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 5, status: "IN_PROGRESS" });
    const done = ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: jc.id, qtyPlanned: 5, finishedWarehouseId: wh.fg }));
    // completed the way productionFlow posts it: materials out of the bay, output into the FG store
    await opening(f.rmA.id, wh.bay, 10);
    await stock.postMovement({ itemId: f.rmA.id, warehouseId: wh.bay, date: DAY, refType: "PRODUCTION_CONSUME", refId: done.id, refNo: "PB-T", qtyOut: 10 });
    await stock.postMovement({ itemId: f.fg.id, warehouseId: wh.fg, date: DAY, refType: "PRODUCTION_IN", refId: done.id, refNo: "PB-T", qtyIn: 5 });
    await prisma.productionBatch.update({ where: { id: done.id }, data: { status: "COMPLETED", qtyProduced: 5, completedAt: new Date() } });
    await prisma.jobcard.update({ where: { id: jc.id }, data: { qtyProduced: 5 } });

    rejected(await cancelBatch(done.id, { reason: "Wrong drawing revision" }), 403, /Only an Admin or Manager/);
    const check = await cancel.productionCancelCheck(done.id, users.admin);
    assert.equal(check.cancellable, true);
    assert.equal(check.needsManager, true);
    assert.deepEqual(check.reversal.map((r) => [r.direction, r.itemCode, r.warehouseCode, r.qty]), [["OUT", "FG-CXL", "WH-FG", 5], ["IN", "RMA-CXL", "WH-BAY", 10]]);

    await flags({ booksLockedUntil: DAY });
    try {
      rejected(await cancelBatch(done.id, { reason: "Wrong drawing revision" }, users.admin), 409, /Books are locked/);
    } finally {
      await flags({ booksLockedUntil: null });
    }

    const rework = await prisma.productionBatch.create({
      data: { number: "PB-T-RW2", date: DAY, itemId: f.fg.id, qtyPlanned: 1, reworkOfBatchId: done.id, status: "PLANNED" },
    });
    rejected(await cancelBatch(done.id, { reason: "Wrong drawing revision" }, users.admin), 409, /rework batch PB-T-RW2/);
    assert.equal((await cancel.productionCancelCheck(done.id, users.admin)).cancellable, false);
    ok(await cancelBatch(rework.id, { reason: "Not needed after all" }));

    await stock.postMovement({ itemId: f.fg.id, warehouseId: wh.fg, date: DAY, refType: "ADJUSTMENT_OUT", qtyOut: 3, notes: "Sent out" });
    rejected(await cancelBatch(done.id, { reason: "Wrong drawing revision" }, users.manager), 409, /cannot be cancelled: Insufficient stock for FG-CXL.*already used/);
    assert.equal((await prisma.productionBatch.findUniqueOrThrow({ where: { id: done.id } })).status, "COMPLETED", "nothing changed");
    assert.equal(await prisma.stockLedger.count({ where: { refId: done.id, refType: { in: ["PRODUCTION_CANCEL_OUT", "PRODUCTION_CANCEL_IN"] } } }), 0);
    await stock.postMovement({ itemId: f.fg.id, warehouseId: wh.fg, date: DAY, refType: "ADJUSTMENT_IN", qtyIn: 3, notes: "Came back" });

    const res = ok(await cancelBatch(done.id, { reason: "Wrong drawing revision" }, users.manager));
    assert.deepEqual([res.status, res.from], ["CANCELLED", "COMPLETED"]);
    const rows = await prisma.stockLedger.findMany({ where: { refId: done.id, refType: { in: ["PRODUCTION_CANCEL_OUT", "PRODUCTION_CANCEL_IN"] } }, orderBy: { id: "asc" } });
    assert.deepEqual(rows.map((r) => [r.refType, r.itemId, r.warehouseId, Number(r.qtyIn) || -Number(r.qtyOut)]), [
      ["PRODUCTION_CANCEL_OUT", f.fg.id, wh.fg, -5], ["PRODUCTION_CANCEL_IN", f.rmA.id, wh.bay, 10],
    ]);
    assert.equal(await onHand(f.fg.id, wh.fg), 0);
    assert.equal(await onHand(f.rmA.id, wh.bay), 10);
    assert.equal(Number((await prisma.jobcard.findUniqueOrThrow({ where: { id: jc.id } })).qtyProduced), 0);
    const row = await prisma.productionBatch.findUniqueOrThrow({ where: { id: done.id } });
    assert.equal(row.status, "CANCELLED");
    assert.equal(row.cancelReason, "Wrong drawing revision");
    rejected(await cancelBatch(done.id, { reason: "Again" }, users.admin), 409, /already cancelled/);

    // a completed work order must be reverted first
    const closed = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 1, status: "COMPLETED" });
    const b2 = await prisma.productionBatch.create({
      data: { number: "PB-T-CMP", date: DAY, itemId: f.fg.id, jobcardId: closed.id, qtyPlanned: 1, qtyProduced: 1, status: "COMPLETED", completedAt: new Date() },
    });
    rejected(await cancelBatch(b2.id, { reason: "Wrong drawing revision" }, users.admin), 409, /is completed — revert it/);
  });

  it("a completed batch whose output waits on a gate QC is not reversed (pending or decided)", async () => {
    await resetFlags();
    const f = await family("CXQ");
    const done = ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, qtyPlanned: 2, finishedWarehouseId: wh.qc }));
    await stock.postMovement({ itemId: f.fg.id, warehouseId: wh.qc, date: DAY, refType: "PRODUCTION_IN", refId: done.id, refNo: "PB-T-Q", qtyIn: 2 });
    await prisma.productionBatch.update({ where: { id: done.id }, data: { status: "COMPLETED", qtyProduced: 2, completedAt: DAY } });
    const qc = await prisma.qualityCheck.create({
      data: { number: "QC-T-GATE", date: DAY, refType: "PRODUCTION", refNo: "PB-T-Q", productionBatchId: done.id, autoCreated: true, stage: "FINAL", inspectedQty: 2 },
    });
    rejected(await cancelBatch(done.id, { reason: "Entered twice" }, users.admin), 409, /Quality check QC-T-GATE is still open for/);
    const check = await cancel.productionCancelCheck(done.id, users.admin);
    assert.equal(check.cancellable, false);
    assert.match(check.blockers.join(" "), /QC-T-GATE/);
    await prisma.qualityCheck.update({ where: { id: qc.id }, data: { result: "PASS", decidedAt: new Date() } });
    rejected(await cancelBatch(done.id, { reason: "Entered twice" }, users.admin), 409, /QC-T-GATE already decided/);
    assert.equal(await onHand(f.fg.id, wh.qc), 2, "nothing was reversed");
    assert.equal((await prisma.productionBatch.findUniqueOrThrow({ where: { id: done.id } })).status, "COMPLETED");
  });

  it("routes: cancel needs production write, cancel-check production read; other production routes stay with the core", () => {
    const perm = ext.productionExt.permission;
    assert.ok(perm);
    assert.deepEqual(perm("POST", ["production", "7", "cancel"]), { kind: "module", module: "production", action: "write" });
    assert.deepEqual(perm("GET", ["production", "7", "cancel-check"]), { kind: "module", module: "production", action: "read" });
    assert.equal(perm("POST", ["production"]), undefined);
    assert.equal(perm("GET", ["production", "7"]), undefined);
    assert.equal(rbac.authorizeRoute("POST", ["production", "7", "cancel"], users.operator)?.status, 403);
    assert.equal(rbac.authorizeRoute("POST", ["production", "7", "cancel"], users.staff), null);
    assert.equal(rbac.authorizeRoute("GET", ["production", "7", "cancel-check"], users.operator), null);
  });
});

describe("review fixes", () => {
  it("a work-order BOM that cannot be exploded does not block the issue (no requirement, as in round 2)", async () => {
    await resetFlags();
    const fg = await item("FG-BRK", { type: "FINISHED" });
    const sub = await item("SUB-BRK", { type: "SEMI_FINISHED" });
    const rm = await item("RM-BRK", { type: "RAW_MATERIAL" });
    const bom = await prisma.bom.create({ data: { code: "BOM-BRK", name: "Broken tree", finishedItemId: fg.id, items: { create: [{ itemId: sub.id, qty: 1 }] } } });
    // Two active BOMs for the sub-assembly: explodeBom refuses the tree.
    for (const code of ["BOM-SUB-BRK-1", "BOM-SUB-BRK-2"]) {
      await prisma.bom.create({ data: { code, name: code, finishedItemId: sub.id, items: { create: [{ itemId: rm.id, qty: 1 }] } } });
    }
    await opening(rm.id, wh.rm, 10);
    const jc = await jobcard({ itemId: fg.id, bomId: bom.id, qty: 5 });
    const created = ok(await slip({ jobcardId: jc.id, lines: [{ itemId: rm.id, qty: 4 }] }), "the issue is not blocked by the BOM data problem");
    const line = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: created.id } });
    assert.equal(line.requiredQty, null, "no requirement could be computed");
    assert.equal(await onHand(rm.id, wh.bay), 4);
    const flow = await import("../src/server/api/issueSlipFlow");
    assert.equal(await flow.issueRequirementFor(prisma, jc, null), null, "the New Issue Slip page gets no requirement instead of an error");
  });

  it("returns lots to the latest allocation first, even after an earlier lot had a partial return", async () => {
    await resetFlags();
    const rm = await item("RM-LOT2", { lotTracked: true });
    await opening(rm.id, wh.rm, 50);
    ok(await call(lots.openingLots({ itemId: rm.id, warehouseId: wh.rm, date: today, lots: [{ lotNo: "LOT-T2-A", qty: 30 }, { lotNo: "LOT-T2-B", qty: 20 }] }, users.admin)));
    const lotA = await prisma.inventoryLot.findFirstOrThrow({ where: { lotNo: "LOT-T2-A" } });
    const lotB = await prisma.inventoryLot.findFirstOrThrow({ where: { lotNo: "LOT-T2-B" } });
    const s = ok(await slip({ lines: [{ itemId: rm.id, qty: 25 }] }, users.admin));
    ok(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: s.id, lines: [{ itemId: rm.id, lotId: lotA.id, qty: 15 }] }, users.admin)));
    ok(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: s.id, lines: [{ itemId: rm.id, lotId: lotB.id, qty: 10 }] }, users.admin)));
    // A later correction on the first lot is a return, not an allocation.
    ok(await call(lots.deallocateLots({ refType: "ISSUE_SLIP", refId: s.id, lotId: lotA.id, qty: 1, warehouseId: wh.rm, reason: "Counted one short" }, users.admin)));
    const line = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: s.id } });
    ok(await consume(s.id, { qty: { [line.id]: 12 } }, users.admin));
    const net = async (lotId: number) => {
      const m = await prisma.lotMovement.aggregate({ where: { lotId, refType: "ISSUE_SLIP", refId: s.id }, _sum: { qtyIn: true, qtyOut: true } });
      return Number(m._sum.qtyOut ?? 0) - Number(m._sum.qtyIn ?? 0);
    };
    assert.equal(await net(lotB.id), 0, "lot B was allocated last, so it goes back first");
    assert.equal(await net(lotA.id), 12, "what stays allocated equals what stays consumed");
  });

  it("the over-production cap counts the work order's own item, and completed batches by what they produced", async () => {
    await resetFlags(); // 10 %
    const f = await family("CAP2");
    const sub = await item("SFG-CAP2", { type: "SEMI_FINISHED" });
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 }); // cap 11
    ok(await batch({ itemId: sub.id, jobcardId: jc.id, qtyPlanned: 30, lines: [{ itemId: f.rmA.id, qty: 30 }] }), "a sub-assembly batch on the work order is outside its cap");
    const first = ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: jc.id, qtyPlanned: 10 }));
    // completed short: 6 good + 1 rejected of the 10 planned
    await prisma.productionBatch.update({ where: { id: first.id }, data: { status: "COMPLETED", qtyProduced: 6, qtyRejected: 1, completedAt: DAY } });
    const cap = await create.productionCapFor(prisma, jc);
    assert.deepEqual([cap.planned, cap.cap, cap.headroom], [7, 11, 4]);
    ok(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: jc.id, qtyPlanned: 4 }), "the 3 never made can be planned again");
    rejected(await batch({ itemId: f.fg.id, bomId: f.bom.id, jobcardId: jc.id, qtyPlanned: 1 }), 422, /with this batch 12 would be planned, above the cap of 11/);
  });

  it("material returned by a round-2 consumption (ledger only, no qtyReturned) is not counted as issued", async () => {
    await resetFlags(); // 10 %
    const f = await family("LGR");
    await opening(f.rmA.id, wh.rm, 100);
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 }); // RMA 20, cap 22
    const first = ok(await slip({ jobcardId: jc.id, lines: [{ itemId: f.rmA.id, qty: 20 }] }));
    const line = await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: first.id } });
    ok(await consume(first.id, { qty: { [line.id]: 10 } }));
    // A slip consumed before round 3 has the ISSUE_SLIP_RETURN rows but no qtyReturned.
    await prisma.issueSlipLine.update({ where: { id: line.id }, data: { qtyReturned: 0 } });
    const flow = await import("../src/server/api/issueSlipFlow");
    assert.equal((await flow.issuedForJobcard(prisma, jc.id)).get(f.rmA.id), 10);
    const second = ok(await slip({ jobcardId: jc.id, lines: [{ itemId: f.rmA.id, qty: 10 }] }), "10 net issued + 10 is within the requirement");
    assert.equal((await prisma.issueSlipLine.findFirstOrThrow({ where: { slipId: second.id } })).overIssueReason, null);
  });

  it("an invalid project id gets a readable message", async () => {
    await resetFlags();
    const rm = await item("RM-PID");
    await opening(rm.id, wh.rm, 5);
    rejected(await slip({ projectId: "abc", lines: [{ itemId: rm.id, qty: 1 }] }), 422, /^Project is invalid$/);
    const fg = await item("FG-PID", { type: "FINISHED" });
    rejected(await batch({ itemId: fg.id, qtyPlanned: 1, projectId: 2.5, lines: [{ itemId: rm.id, qty: 1 }] }), 422, /^Project is invalid$/);
  });
});
