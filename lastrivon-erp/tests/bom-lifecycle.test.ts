import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// Integration services return different JSON shapes per endpoint.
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
function fails(result: CallResult, status: number, message: RegExp): Json {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.match(String(result.body.error), message);
  return result.body;
}

it("BOM lifecycle: legacy flag-off path, project partitions, approval workflow, revisions, pickers and ATP", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    // Application modules only after the test client is installed as db.ts's global.
    const { createBom, updateBom, bomAction, revisionChain, bomPermissions, BOM_ACTIONS } = await import("../src/server/api/boms");
    const { bomsExt } = await import("../src/server/api/ext/boms");
    const { explodeBom, computeBomCosts, itemAvailability, planBom, activeBomFor, bomUnitCost } = await import("../src/lib/bom");
    const { bomSelectOptions } = await import("../src/app/(dashboard)/production/new/bomOptions");
    const { revisionCode, revisionBase, isBomPickable, isBomUnapproved, bomStepIndex, bomStatusLabel } = await import("../src/components/bom/lifecycle");

    /* ── master data ── */
    const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
    const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main stores" } });
    const qcHold = await prisma.warehouse.create({ data: { code: "WH-QC", name: "QC hold" } });
    type ItemType = "RAW_MATERIAL" | "SEMI_FINISHED" | "FINISHED" | "SERVICE";
    const mk = (code: string, type: ItemType, extra: Record<string, unknown> = {}) =>
      prisma.item.create({ data: { code, name: `${code} name`, type, uomId: pcs.id, ...extra } });
    const fgA = await mk("FG-LA", "FINISHED");
    const fgB = await mk("FG-LB", "FINISHED");
    const fgC = await mk("FG-LC", "FINISHED");
    const fgD = await mk("FG-LD", "FINISHED");
    const sub = await mk("SUB-LS", "SEMI_FINISHED");
    const rmHi = await mk("RM-HI", "RAW_MATERIAL", { purchaseRate: 100 });
    const rmLo = await mk("RM-LO", "RAW_MATERIAL", { purchaseRate: 20 });
    const svc = await mk("SVC-L", "SERVICE");

    const passwordHash = "not-used-by-service-tests";
    const mkUser = async (email: string, role: SessionUser["role"]): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], role, passwordHash } });
      return { id: u.id, email: u.email, name: u.name, role };
    };
    const admin = await mkUser("admin@lifecycle.test", "ADMIN");
    const manager = await mkUser("manager@lifecycle.test", "MANAGER");
    const author = await mkUser("author@lifecycle.test", "STAFF");
    const author2 = await mkUser("author2@lifecycle.test", "STAFF");
    const reviewer = await mkUser("reviewer@lifecycle.test", "STAFF");
    const head = await mkUser("head@lifecycle.test", "DEPARTMENT_HEAD");
    const lastAudit = (entityId: number) =>
      prisma.auditLog.findFirstOrThrow({ where: { entity: "Bom", entityId }, orderBy: { id: "desc" } });
    const bomRow = (id: number) => prisma.bom.findUniqueOrThrow({ where: { id } });

    /* ── pure helpers ── */
    assert.equal(revisionBase("bom-fl-dn50/r3"), "BOM-FL-DN50");
    assert.equal(revisionCode("BOM-FL-DN50", 2), "BOM-FL-DN50/R2");
    assert.equal(revisionCode("BOM-FL-DN50/R2", 3), "BOM-FL-DN50/R3");
    assert.ok(revisionCode("X".repeat(40), 12).length <= 36);
    assert.deepEqual(["DRAFT", "UNDER_REVIEW", "REJECTED", "SUPERSEDED", "APPROVED", undefined, null].map(isBomPickable), [false, false, false, false, true, true, true]);
    assert.deepEqual(["DRAFT", "UNDER_REVIEW", "REJECTED", "SUPERSEDED", "APPROVED", undefined].map(isBomUnapproved), [true, true, true, false, false, false]);
    assert.deepEqual(["DRAFT", "UNDER_REVIEW", "REJECTED", "APPROVED", "SUPERSEDED", "???"].map(bomStepIndex), [0, 1, 1, 2, 3, 2]);
    assert.equal(bomStatusLabel(undefined), "Approved");
    assert.deepEqual([...BOM_ACTIONS], ["activate", "deactivate", "copy", "submit", "approve", "reject", "revise"]);

    /* ── route rules: authoring steps need boms write; review decisions need boms read + APPROVE_BOM in the handler ── */
    const perm = bomsExt.permission!;
    const read = { kind: "module", module: "boms", action: "read" };
    const write = { kind: "module", module: "boms", action: "write" };
    for (const action of ["submit", "revise", "activate", "deactivate", "copy"]) assert.deepEqual(perm("POST", ["boms", "5", action]), write, action);
    for (const action of ["approve", "reject"]) assert.deepEqual(perm("POST", ["boms", "5", action]), read, action);
    assert.deepEqual(perm("GET", ["boms", "5", "revisions"]), read);
    assert.equal(perm("POST", ["boms", "5", "publish"]), undefined);
    assert.equal(perm("POST", ["boms", "x", "approve"]), undefined);
    assert.equal(perm("GET", ["boms", "x", "revisions"]), undefined);

    /* ── 1. Flag off (no Company row): validation, legacy codes, in-place edits ── */
    fails(await call(createBom({ finishedItemId: svc.id, lines: [{ itemId: rmLo.id, qty: 1 }] }, admin)), 422, /SVC-L is a service/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: rmLo.id, qty: 1, scrapPct: 60 }] }, admin)), 422, /^Line 1 · Scrap %: must be at most 50$/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: rmLo.id, qty: 1, scrapPct: 101 }] }, admin)), 422, /^Line 1 · Scrap %: must be between 0 and 100$/);
    fails(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: rmLo.id, qty: 1 }, { itemId: rmHi.id, qty: 1, scrapPct: 50.5 }] }, admin)), 422, /^Line 2 · Scrap %: must be at most 50$/);
    const legacy = ok(await call(createBom({ finishedItemId: fgA.id, lines: [{ itemId: rmLo.id, qty: 2, scrapPct: 50 }] }, admin)));
    assert.deepEqual(legacy, { id: legacy.id, code: "BOM-FG-LA", revision: 1, isActive: true }, "flag off: legacy code, approved and active at once");
    let row = await bomRow(legacy.id);
    assert.deepEqual([row.status, row.kind, row.projectId, row.standardCostPerUnit], ["APPROVED", "STANDARD", null, null]);
    fails(await call(bomAction(legacy.id, "submit", {}, admin)), 409, /Only a draft or rejected BOM can be submitted/);
    fails(await call(bomAction(legacy.id, "approve", {}, admin)), 409, /Only a BOM under review can be approved/);
    // Read-only applies only under requireBomApproval: with the flag off an approved BOM is edited in place.
    const edited = ok(await call(updateBom(legacy.id, { name: "Legacy edit", lines: [{ itemId: rmLo.id, qty: 3 }] }, admin)));
    assert.equal(edited.revision, 2);
    assert.equal(edited.status, "APPROVED");
    assert.match((await lastAudit(legacy.id)).action, /^REVISE r1→r2: /);
    const legacyCopy = ok(await call(bomAction(legacy.id, "copy", {}, admin)));
    assert.deepEqual(legacyCopy, { id: legacyCopy.id, code: "BOM-FG-LA-COPY", isActive: false }, "flag off: copy keeps its legacy shape");

    /* ── 2. Project partitions: one active BOM per (item, project) ── */
    const project = await prisma.project.create({ data: { code: "PRJ-T-001", name: "Test project", status: "ACTIVE" } });
    const otherProject = await prisma.project.create({ data: { code: "PRJ-T-002", name: "Other project", status: "ACTIVE" } });
    const cancelled = await prisma.project.create({ data: { code: "PRJ-T-003", name: "Cancelled project", status: "CANCELLED" } });
    const onHold = await prisma.project.create({ data: { code: "PRJ-T-004", name: "Held project", status: "ON_HOLD" } });
    const planning = await prisma.project.create({ data: { code: "PRJ-T-005", name: "Planned project", status: "PLANNING" } });

    const subStd = ok(await call(createBom({ finishedItemId: sub.id, lines: [{ itemId: rmLo.id, qty: 2 }] }, admin)));
    const subPrj = ok(await call(createBom({ finishedItemId: sub.id, code: "BOM-SUB-LS-PRJ", projectId: project.id, lines: [{ itemId: rmHi.id, qty: 1 }] }, admin)));
    assert.equal(subPrj.isActive, true, "a project BOM is active in its own partition");
    assert.equal((await bomRow(subStd.id)).isActive, true, "the standard BOM of the item stays active");
    row = await bomRow(subPrj.id);
    assert.deepEqual([row.kind, row.projectId, row.status], ["PROJECT", project.id, "APPROVED"]);
    const clashStd = fails(await call(createBom({ finishedItemId: sub.id, code: "BOM-SUB-LS-2", lines: [{ itemId: rmHi.id, qty: 3 }] }, admin)), 409, /SUB-LS already has an active BOM \(BOM-SUB-LS\)/);
    assert.equal(clashStd.code, "ACTIVE_BOM_EXISTS");
    assert.equal(clashStd.activeBom.id, subStd.id);
    const clashPrj = fails(await call(createBom({ finishedItemId: sub.id, code: "BOM-SUB-LS-3", projectId: project.id, lines: [{ itemId: rmLo.id, qty: 5 }] }, admin)), 409, /already has an active BOM for this project \(BOM-SUB-LS-PRJ\)/);
    assert.equal(clashPrj.activeBom.id, subPrj.id);
    const subOther = ok(await call(createBom({ finishedItemId: sub.id, code: "BOM-SUB-LS-OTH", projectId: otherProject.id, lines: [{ itemId: rmLo.id, qty: 1 }] }, admin)));
    assert.equal(subOther.isActive, true, "another project is another partition");
    fails(await call(createBom({ finishedItemId: fgB.id, kind: "PROJECT", lines: [{ itemId: sub.id, qty: 1 }] }, admin)), 422, /pick the project this project BOM is for/);
    fails(await call(createBom({ finishedItemId: fgB.id, kind: "STANDARD", projectId: project.id, lines: [{ itemId: sub.id, qty: 1 }] }, admin)), 422, /standard BOM can't belong to a project/);
    fails(await call(createBom({ finishedItemId: fgB.id, projectId: cancelled.id, lines: [{ itemId: sub.id, qty: 1 }] }, admin)), 409, /PRJ-T-003 is cancelled/);
    fails(await call(createBom({ finishedItemId: fgB.id, projectId: onHold.id, lines: [{ itemId: sub.id, qty: 1 }] }, admin)), 409, /PRJ-T-004 is on hold/);
    fails(await call(createBom({ finishedItemId: fgB.id, projectId: 99999, lines: [{ itemId: sub.id, qty: 1 }] }, admin)), 422, /^Project not found$/);

    const fgStd = ok(await call(createBom({ finishedItemId: fgB.id, lines: [{ itemId: sub.id, qty: 1 }] }, admin)));
    const fgPrj = ok(await call(createBom({ finishedItemId: fgB.id, code: "BOM-FG-LB-PRJ", projectId: project.id, lines: [{ itemId: sub.id, qty: 1 }] }, admin)));
    const fgPlan = ok(await call(createBom({ finishedItemId: fgB.id, code: "BOM-FG-LB-P5", projectId: planning.id, lines: [{ itemId: sub.id, qty: 1 }] }, admin)));
    const leafCodes = async (id: number) => (await explodeBom(id, 1)).leaves.map((l) => `${l.itemCode}×${l.qtyPlanned}`);
    assert.deepEqual(await leafCodes(fgStd.id), ["RM-LO×2"], "a standard root explodes through the standard sub-BOM");
    assert.deepEqual(await leafCodes(fgPrj.id), ["RM-HI×1"], "a project root prefers its project's sub-BOM");
    assert.deepEqual(await leafCodes(fgPlan.id), ["RM-LO×2"], "without a project sub-BOM the standard one is used");
    const costs = await computeBomCosts();
    assert.equal(costs.get(subStd.id)?.perUnit, 40);
    assert.equal(costs.get(subPrj.id)?.perUnit, 100);
    assert.equal(costs.get(fgStd.id)?.perUnit, 40, "standard roll-up uses the standard sub-BOM");
    assert.equal(costs.get(fgPrj.id)?.perUnit, 100, "project roll-up uses the project's sub-BOM");
    assert.equal(costs.get(fgPlan.id)?.perUnit, 40);
    const plan = await planBom(fgPrj.id, 2, { includeStock: true });
    assert.equal(plan.rows.find((r) => r.itemCode === "SUB-LS")?.subBomId, subPrj.id, "the planner resolves sub-BOMs in the project");
    assert.deepEqual(plan.buy.map((b) => [b.itemCode, b.qty]), [["RM-HI", 2]]);
    assert.equal((await activeBomFor(sub.id))?.id, subStd.id);
    assert.equal((await activeBomFor(sub.id, { projectId: project.id }))?.id, subPrj.id);
    assert.equal((await activeBomFor(sub.id, { projectId: planning.id }))?.id, subStd.id);
    assert.equal((await activeBomFor(sub.id, { approvedOnly: true }))?.code, "BOM-SUB-LS");
    assert.equal(await activeBomFor(fgC.id), null);

    /* ── 3. Availability is ATP: non-nettable stores and outstanding reservations are not free ── */
    const day = new Date("2026-12-01T00:00:00.000Z");
    await prisma.stockLedger.createMany({
      data: [
        { itemId: rmHi.id, warehouseId: main.id, date: day, refType: "OPENING", qtyIn: 10, balance: 10 },
        { itemId: rmHi.id, warehouseId: qcHold.id, date: day, refType: "OPENING", qtyIn: 5, balance: 5 },
      ],
    });
    let avail = (await itemAvailability([rmHi.id])).get(rmHi.id)!;
    assert.deepEqual([avail.onHand, avail.free, avail.reserved], [15, 10, 5], "QC-hold stock is on hand but not free");
    await prisma.stockReservation.create({ data: { itemId: rmHi.id, warehouseId: main.id, qty: 4, consumedQty: 1, refType: "MANUAL", refId: 1 } });
    await prisma.stockReservation.create({ data: { itemId: rmHi.id, warehouseId: main.id, qty: 9, refType: "MANUAL", refId: 2, status: "RELEASED" } });
    avail = (await itemAvailability([rmHi.id])).get(rmHi.id)!;
    assert.deepEqual([avail.onHand, avail.free, avail.reserved], [15, 7, 8], "an ACTIVE reservation's open quantity is not free; released ones are");
    avail = (await itemAvailability([rmLo.id])).get(rmLo.id)!;
    assert.deepEqual([avail.onHand, avail.free, avail.reserved], [0, 0, 0]);

    /* ── 4. requireBomApproval on: drafts, series codes, review ── */
    const company = await prisma.company.create({ data: { name: "Lifecycle Test Works", gstin: "27AAAAA0000A1Z5", requireBomApproval: true } });
    const draft = ok(await call(createBom({ finishedItemId: fgC.id, isActive: true, lines: [{ itemId: rmLo.id, qty: 1 }, { itemId: rmHi.id, qty: 1 }] }, author)));
    assert.match(draft.code, /^BOM-\d{2}-\d{5}$/, "a blank code takes the BOM number series");
    assert.equal(draft.status, "DRAFT");
    assert.equal(draft.isActive, false, "a draft is never the active BOM");
    const series2 = ok(await call(createBom({ finishedItemId: fgD.id, lines: [{ itemId: rmLo.id, qty: 1 }] }, author)));
    assert.match(series2.code, /^BOM-\d{2}-\d{5}$/);
    assert.notEqual(series2.code, draft.code);
    const explicit = ok(await call(createBom({ finishedItemId: fgD.id, code: "bom-fg-ld-x", lines: [{ itemId: rmHi.id, qty: 1 }] }, author)));
    assert.equal(explicit.code, "BOM-FG-LD-X", "explicit codes still go through the code check");
    fails(await call(createBom({ finishedItemId: fgD.id, code: "BOM-FG-LD-X", lines: [{ itemId: rmHi.id, qty: 1 }] }, author)), 409, /BOM code BOM-FG-LD-X is already used/);
    fails(await call(createBom({ finishedItemId: fgD.id, code: "bad code!", lines: [{ itemId: rmHi.id, qty: 1 }] }, author)), 422, /BOM code may use letters/);
    fails(await call(createBom({ finishedItemId: svc.id, lines: [{ itemId: rmLo.id, qty: 1 }] }, author)), 422, /SVC-L is a service/);
    const gatedCopy = ok(await call(bomAction(legacy.id, "copy", {}, author)));
    assert.equal(gatedCopy.status, "DRAFT");
    assert.equal(gatedCopy.isActive, false);
    assert.match(gatedCopy.code, /^BOM-\d{2}-\d{5}$/);

    fails(await call(bomAction(draft.id, "activate", {}, admin)), 409, /approve it before making it the active BOM/);
    fails(await call(bomAction(draft.id, "approve", {}, admin)), 409, /submit it first/);
    fails(await call(bomAction(draft.id, "revise", {}, admin)), 409, /Only an approved BOM can be revised/);
    const draftEdit = ok(await call(updateBom(draft.id, { notes: "Checked against the drawing", lines: [{ itemId: rmLo.id, qty: 2 }, { itemId: rmHi.id, qty: 1 }] }, author)));
    assert.deepEqual([draftEdit.revision, draftEdit.status], [1, "DRAFT"], "a draft keeps its revision while it is edited");
    assert.match((await lastAudit(draft.id)).action, /^EDIT r1 \(draft\): /);
    fails(await call(updateBom(draft.id, { isActive: true }, author)), 409, /is draft — approve it before making it the active BOM/);

    const submitted = ok(await call(bomAction(draft.id, "submit", {}, author)));
    assert.equal(submitted.status, "UNDER_REVIEW");
    const notified = await prisma.notification.findMany({ where: { link: `/boms/${draft.id}` }, select: { userId: true } });
    assert.ok(notified.some((n) => n.userId === manager.id) && notified.some((n) => n.userId === admin.id), "BOM approvers are notified");
    assert.ok(!notified.some((n) => n.userId === author.id), "the submitter is not notified of their own submission");
    assert.match((await lastAudit(draft.id)).action, /^SUBMIT r1 for approval$/);
    fails(await call(bomAction(draft.id, "submit", {}, author)), 409, /Only a draft or rejected BOM can be submitted/);
    fails(await call(updateBom(draft.id, { notes: "late change" }, author)), 409, /is under review/);

    // STAFF / DEPARTMENT_HEAD without the APPROVE_BOM grant: 403, nothing changes.
    fails(await call(bomAction(draft.id, "approve", {}, reviewer)), 403, /You need the .+ right/);
    fails(await call(bomAction(draft.id, "approve", {}, head)), 403, /You need the .+ right/);
    fails(await call(bomAction(draft.id, "reject", { reason: "Not mine to judge" }, reviewer)), 403, /You need the .+ right/);
    assert.equal((await bomRow(draft.id)).status, "UNDER_REVIEW");
    await prisma.userGrant.create({ data: { userId: author.id, grant: "APPROVE_BOM", grantedById: admin.id } });
    await prisma.userGrant.create({ data: { userId: reviewer.id, grant: "APPROVE_BOM", grantedById: admin.id } });
    // Self-approval: refused even with the grant (ADMIN excepted, below).
    fails(await call(bomAction(draft.id, "approve", {}, author)), 403, /^You submitted this BOM — another approver must approve it$/);
    row = await bomRow(draft.id);
    const view = { status: row.status, isActive: row.isActive, submittedById: row.submittedById, hasOpenRevision: false };
    const asAuthor = await bomPermissions(view, author);
    assert.deepEqual([asAuthor.canApprove, asAuthor.canReject, asAuthor.canWithdraw, asAuthor.canEdit], [false, false, true, false]);
    const asReviewer = await bomPermissions(view, reviewer);
    assert.deepEqual([asReviewer.canApprove, asReviewer.canReject, asReviewer.canWithdraw, asReviewer.canEdit], [true, true, false, false]);
    const asHead = await bomPermissions(view, head);
    assert.deepEqual([asHead.canApprove, asHead.canWrite], [false, false]);

    // Reject needs a reason; the rejected BOM is edited back to DRAFT and resubmitted.
    fails(await call(bomAction(draft.id, "reject", {}, reviewer)), 422, /Give a reason/);
    fails(await call(bomAction(draft.id, "reject", { reason: "  " }, reviewer)), 422, /Give a reason/);
    const rejected = ok(await call(bomAction(draft.id, "reject", { reason: "Use the 2 mm gasket" }, reviewer)));
    assert.deepEqual([rejected.status, rejected.withdrawn], ["REJECTED", false]);
    assert.equal((await bomRow(draft.id)).rejectReason, "Use the 2 mm gasket");
    assert.match((await lastAudit(draft.id)).action, /^REJECT r1: Use the 2 mm gasket$/);
    assert.ok(await prisma.notification.findFirst({ where: { userId: author.id, link: `/boms/${draft.id}`, title: { contains: "sent back" } } }), "the submitter hears about it");
    const fixed = ok(await call(updateBom(draft.id, { notes: "2 mm gasket" }, author)));
    assert.equal(fixed.status, "DRAFT");
    assert.match((await lastAudit(draft.id)).action, /^EDIT r1 \(rejected\): /);
    ok(await call(bomAction(draft.id, "submit", {}, author)));
    assert.equal((await bomRow(draft.id)).rejectReason, null);

    // Approval by another holder of the grant freezes the standard cost and activates the BOM.
    assert.equal((await computeBomCosts()).get(draft.id)?.perUnit, 140);
    const approved = ok(await call(bomAction(draft.id, "approve", {}, reviewer)));
    assert.deepEqual([approved.status, approved.isActive, approved.standardCostPerUnit, approved.superseded], ["APPROVED", true, 140, null]);
    row = await bomRow(draft.id);
    assert.deepEqual([row.status, row.isActive, row.approvedById, Number(row.standardCostPerUnit)], ["APPROVED", true, reviewer.id, 140]);
    assert.ok(row.approvedAt && row.effectiveFrom && !row.effectiveTo);
    assert.match((await lastAudit(draft.id)).action, /^APPROVE r1$/);
    fails(await call(updateBom(draft.id, { notes: "tweak" }, admin)), 409, /^Approved BOMs are read-only; use Revise$/);
    fails(await call(updateBom(draft.id, { lines: [{ itemId: rmLo.id, qty: 9 }] }, manager)), 409, /^Approved BOMs are read-only; use Revise$/);
    assert.deepEqual(await bomUnitCost(draft.id).then((c) => [c.source, c.perUnit]), ["FROZEN", 140]);

    // The submitter may withdraw their own submission without the grant.
    const withdrawable = ok(await call(createBom({ finishedItemId: fgD.id, code: "BOM-FG-LD-W", lines: [{ itemId: rmLo.id, qty: 4 }] }, author2)));
    ok(await call(bomAction(withdrawable.id, "submit", {}, author2)));
    const withdrawn = ok(await call(bomAction(withdrawable.id, "reject", { reason: "Wrong drawing revision" }, author2)));
    assert.deepEqual([withdrawn.status, withdrawn.withdrawn], ["REJECTED", true]);
    assert.match((await lastAudit(withdrawable.id)).action, /^WITHDRAW r1: Wrong drawing revision$/);

    // ADMIN may approve their own submission.
    const adminBom = ok(await call(createBom({ finishedItemId: fgD.id, code: "BOM-FG-LD-A", lines: [{ itemId: rmHi.id, qty: 2 }] }, admin)));
    ok(await call(bomAction(adminBom.id, "submit", {}, admin)));
    const selfApproved = ok(await call(bomAction(adminBom.id, "approve", {}, admin)));
    assert.deepEqual([selfApproved.status, selfApproved.isActive], ["APPROVED", true]);

    // Approving a second BOM of the same item: 409 ACTIVE_BOM_EXISTS (nothing changes), or approve it as an alternate.
    ok(await call(bomAction(explicit.id, "submit", {}, author)));
    const clash = fails(await call(bomAction(explicit.id, "approve", {}, manager)), 409, /FG-LD already has an active BOM \(BOM-FG-LD-A\)/);
    assert.equal(clash.code, "ACTIVE_BOM_EXISTS");
    assert.equal((await bomRow(explicit.id)).status, "UNDER_REVIEW", "a refused approval changes nothing");
    const alternate = ok(await call(bomAction(explicit.id, "approve", { isActive: false }, manager)));
    assert.deepEqual([alternate.status, alternate.isActive], ["APPROVED", false]);
    assert.equal((await bomRow(adminBom.id)).isActive, true);
    fails(await call(bomAction(explicit.id, "activate", {}, admin)), 409, /already has an active BOM/);
    ok(await call(bomAction(explicit.id, "activate", { replaceActive: true }, admin)));
    assert.equal((await bomRow(adminBom.id)).isActive, false);
    assert.match((await lastAudit(adminBom.id)).action, /^DEACTIVATE \(replaced by BOM-FG-LD-X\)$/);

    /* ── 5. Revise → draft revision → approve supersedes the old BOM ── */
    const rev = ok(await call(bomAction(draft.id, "revise", {}, author)));
    assert.deepEqual(rev, { id: rev.id, code: `${draft.code}/R2`, revision: 2, status: "DRAFT", supersedesId: draft.id });
    row = await bomRow(rev.id);
    assert.deepEqual([row.isActive, row.finishedItemId, row.kind], [false, fgC.id, "STANDARD"]);
    assert.equal(await prisma.bomItem.count({ where: { bomId: rev.id } }), 2, "the revision starts with the approved lines");
    fails(await call(bomAction(draft.id, "revise", {}, author)), 409, /already has revision .*\/R2 \(draft\)/);
    fails(await call(bomAction(rev.id, "revise", {}, author)), 409, /Only an approved BOM can be revised/);
    fails(await call(updateBom(rev.id, { finishedItemId: fgD.id }, author)), 422, /A revision keeps the finished item/);
    fails(await call(updateBom(rev.id, { projectId: project.id }, author)), 422, /A revision keeps the project/);
    const revLines = await prisma.bomItem.findMany({ where: { bomId: rev.id }, orderBy: { sequence: "asc" } });
    ok(await call(updateBom(rev.id, { lines: [{ id: revLines[0].id, itemId: rmLo.id, qty: 5 }, { id: revLines[1].id, itemId: rmHi.id, qty: 1 }] }, author)));
    assert.equal((await bomRow(rev.id)).revision, 2);
    assert.equal((await bomRow(draft.id)).isActive, true, "the approved BOM stays live while its revision is drafted");
    ok(await call(bomAction(rev.id, "submit", {}, author)));
    const revApproved = ok(await call(bomAction(rev.id, "approve", {}, manager)));
    assert.deepEqual(revApproved.superseded, { id: draft.id, code: draft.code });
    assert.equal(revApproved.isActive, true, "the revision of the active BOM becomes the active BOM");
    assert.equal(revApproved.standardCostPerUnit, 200);
    const old = await bomRow(draft.id);
    assert.deepEqual([old.status, old.isActive, Number(old.standardCostPerUnit)], ["SUPERSEDED", false, 140]);
    assert.ok(old.effectiveTo, "the superseded BOM gets its end date");
    assert.match((await lastAudit(draft.id)).action, /^SUPERSEDED by .*\/R2 r2$/);
    assert.deepEqual((await revisionChain(rev.id)).map((c) => [c.code, c.revision, c.status, c.standardCostPerUnit]), [
      [draft.code, 1, "SUPERSEDED", 140],
      [`${draft.code}/R2`, 2, "APPROVED", 200],
    ]);
    assert.deepEqual((await revisionChain(draft.id)).map((c) => c.id), [draft.id, rev.id]);
    fails(await call(updateBom(draft.id, { notes: "x" }, admin)), 409, /^Approved BOMs are read-only; use Revise$/);
    fails(await call(bomAction(draft.id, "activate", {}, admin)), 409, /Only approved BOMs can be activated/);
    fails(await call(bomAction(draft.id, "revise", {}, admin)), 409, /is superseded/);
    const rev3 = ok(await call(bomAction(rev.id, "revise", {}, author)));
    assert.equal(rev3.code, `${draft.code}/R3`);
    assert.equal(rev3.revision, 3);

    // Frozen cost vs live roll-up.
    await prisma.item.update({ where: { id: rmLo.id }, data: { purchaseRate: 30 } });
    const frozen = await bomUnitCost(rev.id);
    assert.deepEqual([frozen.source, frozen.perUnit], ["FROZEN", 200]);
    assert.ok(frozen.frozenAt instanceof Date);
    const live = await bomUnitCost(rev.id, prisma, { live: true });
    assert.deepEqual([live.source, live.perUnit], ["ROLLUP", 250]);
    assert.deepEqual(await bomUnitCost(series2.id).then((c) => [c.source, c.perUnit]), ["ROLLUP", 30], "a draft has no frozen cost");
    assert.equal(await call(bomUnitCost(987654) as unknown as Promise<Response>).then((r) => r.status), 404);
    await prisma.item.update({ where: { id: rmLo.id }, data: { purchaseRate: 20 } });

    /* ── 6. Project BOMs under the flag: the project gate applies at approval ── */
    const held = ok(await call(createBom({ finishedItemId: fgC.id, code: "BOM-FG-LC-HOLD", projectId: onHold.id, lines: [{ itemId: rmHi.id, qty: 1 }] }, author)));
    assert.equal(held.status, "DRAFT", "a draft only needs an open project");
    ok(await call(bomAction(held.id, "submit", {}, author)));
    fails(await call(bomAction(held.id, "approve", {}, manager)), 409, /^Project PRJ-T-004 is on hold — can't approve a BOM for it$/);
    await prisma.project.update({ where: { id: onHold.id }, data: { status: "ACTIVE" } });
    const heldOk = ok(await call(bomAction(held.id, "approve", {}, manager)));
    assert.equal(heldOk.isActive, true, "a project BOM is active next to the standard BOM");
    assert.equal((await bomRow(rev.id)).isActive, true);
    await prisma.company.update({ where: { id: company.id }, data: { requireProjectApproval: true } });
    const planned = ok(await call(createBom({ finishedItemId: fgC.id, code: "BOM-FG-LC-P5", projectId: planning.id, lines: [{ itemId: rmLo.id, qty: 1 }] }, author)));
    ok(await call(bomAction(planned.id, "submit", {}, author)));
    fails(await call(bomAction(planned.id, "approve", {}, manager)), 409, /PRJ-T-005 is not approved yet/);
    await prisma.company.update({ where: { id: company.id }, data: { requireProjectApproval: false } });
    ok(await call(bomAction(planned.id, "approve", {}, manager)));
    await prisma.project.update({ where: { id: cancelled.id }, data: { status: "CANCELLED" } });
    fails(await call(createBom({ finishedItemId: fgC.id, projectId: cancelled.id, lines: [{ itemId: rmLo.id, qty: 1 }] }, author)), 409, /PRJ-T-003 is cancelled/);

    /* ── 7. Flag back off: approved BOMs are editable in place again ── */
    await prisma.company.update({ where: { id: company.id }, data: { requireBomApproval: false } });
    const reopened = ok(await call(updateBom(held.id, { notes: "Edited in place with approvals off" }, admin)));
    assert.equal(reopened.revision, 2, "flag off: an in-place edit of an approved BOM bumps the revision as before");
    assert.equal((await bomRow(held.id)).status, "APPROVED");
    fails(await call(updateBom(rev.id, { notes: "x" }, admin)), 409, /has an open revision .*\/R3 \(draft\) — make the change there/);
    fails(await call(bomAction(rev3.id, "activate", {}, admin)), 409, /approve it before making it the active BOM/);
    const drafted = ok(await call(createBom({ finishedItemId: fgA.id, code: "BOM-FG-LA-OFF", isActive: false, lines: [{ itemId: rmHi.id, qty: 1 }] }, admin)));
    assert.deepEqual(drafted, { id: drafted.id, code: "BOM-FG-LA-OFF", revision: 1, isActive: false }, "flag off: new BOMs are approved again");

    /* ── 8. Pickers: unapproved / superseded rows drop out; rows without a status behave as before ── */
    const rows = [
      { id: 1, code: "B", isActive: true, finishedItem: { name: "Flange" }, status: "APPROVED" },
      { id: 2, code: "A", isActive: false, finishedItem: { name: "Flange" }, status: "DRAFT" },
      { id: 3, code: "C", isActive: false, finishedItem: { name: "Flange" }, status: "SUPERSEDED" },
      { id: 4, code: "D", isActive: false, finishedItem: { name: "Flange" }, status: "UNDER_REVIEW" },
      { id: 5, code: "E", isActive: false, finishedItem: { name: "Flange" }, status: "REJECTED" },
      { id: 6, code: "F", isActive: false, finishedItem: { name: "Shaft" } },
      { id: 7, code: "G", isActive: true, finishedItem: { name: "Spool" }, status: "APPROVED", projectId: 9, project: { code: "PRJ-9" } },
      { id: 8, code: "H", isActive: true, finishedItem: { name: "Spool" }, status: "APPROVED", projectId: 3, project: { code: "PRJ-3" } },
    ];
    assert.deepEqual(bomSelectOptions(rows), [
      { value: 1, label: "B → Flange" },
      { value: 7, label: "G → Spool · PRJ-9" },
      { value: 8, label: "H → Spool · PRJ-3" },
      { value: 6, label: "F → Shaft (inactive alternate)" },
    ]);
    assert.deepEqual(bomSelectOptions(rows, { projectId: null }).map((o) => o.value), [1, 6], "standard only");
    assert.deepEqual(bomSelectOptions(rows, { projectId: 9 }).map((o) => o.value), [1, 7, 6], "same project or standard");
    assert.deepEqual(rows.map((r) => r.id), [1, 2, 3, 4, 5, 6, 7, 8], "the input is not reordered");

    /* ── Review regressions (approvals still off from section 7) ── */

    /* ── 9. Q-Avail is the ATP of lib/reservations: held lots and inactive stores are not free ── */
    const { availableToPromise } = await import("../src/lib/reservations");
    const rmLot = await mk("RM-LOT", "RAW_MATERIAL", { purchaseRate: 10 });
    const spare = await prisma.warehouse.create({ data: { code: "WH-SPARE", name: "Spare stores" } });
    await prisma.stockLedger.createMany({
      data: [
        { itemId: rmLot.id, warehouseId: main.id, date: day, refType: "OPENING", qtyIn: 10, balance: 10 },
        { itemId: rmLot.id, warehouseId: spare.id, date: day, refType: "OPENING", qtyIn: 3, balance: 3 },
      ],
    });
    avail = (await itemAvailability([rmLot.id])).get(rmLot.id)!;
    assert.deepEqual([avail.onHand, avail.free, avail.reserved], [13, 13, 0]);
    const quarantined = await prisma.inventoryLot.create({
      data: { lotNo: "LOT-Q-1", itemId: rmLot.id, warehouseId: main.id, status: "QUARANTINE", sourceType: "OPENING", qtyReceived: 4, qtyAvailable: 4 },
    });
    await prisma.lotMovement.create({ data: { itemId: rmLot.id, lotId: quarantined.id, warehouseId: main.id, date: day, refType: "OPENING", qtyIn: 4 } });
    avail = (await itemAvailability([rmLot.id])).get(rmLot.id)!;
    assert.deepEqual([avail.onHand, avail.free, avail.reserved], [13, 9, 4], "stock in a quarantined lot is on hand but not free");
    await prisma.warehouse.update({ where: { id: spare.id }, data: { isActive: false } });
    avail = (await itemAvailability([rmLot.id])).get(rmLot.id)!;
    assert.deepEqual([avail.onHand, avail.free, avail.reserved], [13, 6, 7], "stock in an inactive store is not free");
    assert.equal(avail.free, await availableToPromise(rmLot.id, null), "the BOM screens and issue / dispatch agree on what is free");
    await prisma.inventoryLot.update({ where: { id: quarantined.id }, data: { status: "RELEASED" } });
    avail = (await itemAvailability([rmLot.id])).get(rmLot.id)!;
    assert.deepEqual([avail.onHand, avail.free, avail.reserved], [13, 10, 3], "a released lot is free again");

    /* ── 10. Approvals off: a superseded BOM is history — no in-place edit, no activation ── */
    const fgE = await mk("FG-LE", "FINISHED");
    const rmZero = await mk("RM-ZR", "RAW_MATERIAL"); // no purchase rate yet
    const baseE = ok(await call(createBom({ finishedItemId: fgE.id, lines: [{ itemId: rmZero.id, qty: 3 }] }, admin)));
    assert.equal(baseE.code, "BOM-FG-LE");
    const revE = ok(await call(bomAction(baseE.id, "revise", {}, author)));
    assert.deepEqual([revE.code, revE.status], ["BOM-FG-LE/R2", "DRAFT"]);
    ok(await call(bomAction(revE.id, "submit", {}, author)));
    const revEOk = ok(await call(bomAction(revE.id, "approve", {}, manager)));
    assert.deepEqual([revEOk.status, revEOk.isActive, revEOk.standardCostPerUnit, revEOk.superseded?.code], ["APPROVED", true, 0, "BOM-FG-LE"]);
    fails(await call(updateBom(baseE.id, { notes: "still editable?" }, admin)), 409,
      /^BOM BOM-FG-LE is superseded by BOM-FG-LE\/R2 — it is kept for the record; change the current revision instead$/);
    fails(await call(updateBom(baseE.id, { lines: [{ itemId: rmLo.id, qty: 1 }] }, admin)), 409, /is superseded by BOM-FG-LE\/R2/);
    fails(await call(updateBom(baseE.id, { isActive: true, replaceActive: true }, admin)), 409, /is superseded by BOM-FG-LE\/R2/);
    fails(await call(bomAction(baseE.id, "activate", { replaceActive: true }, admin)), 409,
      /^Only approved BOMs can be activated — BOM BOM-FG-LE is superseded; revise the current BOM instead$/);
    row = await bomRow(baseE.id);
    assert.deepEqual([row.status, row.isActive, row.revision], ["SUPERSEDED", false, 1], "a refused change leaves the superseded BOM as it was");
    assert.equal((await bomRow(revE.id)).isActive, true, "the current revision stays the active BOM");
    const supPerm = await bomPermissions({ status: row.status, isActive: row.isActive, submittedById: row.submittedById, hasOpenRevision: false }, admin);
    assert.deepEqual([supPerm.canEdit, supPerm.canActivate, supPerm.canRevise], [false, false, false]);
    assert.match(String(supPerm.readOnlyReason), /^Superseded by a newer revision/);
    const approvedPerm = await bomPermissions({ status: "APPROVED", isActive: false, submittedById: null, hasOpenRevision: false }, admin);
    assert.deepEqual([approvedPerm.canEdit, approvedPerm.canActivate, approvedPerm.readOnlyReason], [true, true, null], "approvals off: an approved BOM is editable as before");

    /* ── 11. A frozen standard cost of 0 means "none frozen": costing uses the live roll-up, as lib/valuation does ── */
    assert.equal(Number((await bomRow(revE.id)).standardCostPerUnit), 0);
    assert.deepEqual(await bomUnitCost(revE.id).then((c) => [c.source, c.perUnit]), ["ROLLUP", 0]);
    await prisma.item.update({ where: { id: rmZero.id }, data: { purchaseRate: 15 } });
    assert.deepEqual(await bomUnitCost(revE.id).then((c) => [c.source, c.perUnit]), ["ROLLUP", 45], "the rate set after approval is used");

    /* ── 12. Approvals off: an in-place edit of an approved BOM re-freezes its standard cost ── */
    assert.equal(Number((await bomRow(held.id)).standardCostPerUnit), 100);
    const heldEdit = ok(await call(updateBom(held.id, { lines: [{ itemId: rmHi.id, qty: 2 }] }, admin)));
    assert.deepEqual([heldEdit.revision, heldEdit.status], [3, "APPROVED"]);
    assert.equal(Number((await bomRow(held.id)).standardCostPerUnit), 200, "the frozen cost follows the lines it now has");
    const heldAudit = await lastAudit(held.id);
    assert.match(heldAudit.action, /^REVISE r2→r3: /);
    assert.deepEqual(JSON.parse(heldAudit.details ?? "{}").standardCostPerUnit, { from: 100, to: 200 });
    assert.deepEqual(await bomUnitCost(held.id).then((c) => [c.source, c.perUnit]), ["FROZEN", 200]);
    ok(await call(updateBom(held.id, { notes: "Rates unchanged" }, admin)));
    assert.equal(JSON.parse((await lastAudit(held.id)).details ?? "{}").standardCostPerUnit, undefined, "no re-freeze is recorded when the cost is unchanged");
    ok(await call(updateBom(legacy.id, { lines: [{ itemId: rmHi.id, qty: 1 }] }, admin)));
    assert.equal((await bomRow(legacy.id)).standardCostPerUnit, null, "a legacy BOM never gets a frozen cost from an edit");

    /* ── 13. Submit / approve re-check what Revise and Copy carry over from legacy BOMs ── */
    const fgF = await mk("FG-LF", "FINISHED");
    const oldF = await prisma.bom.create({
      data: { code: "BOM-FG-LF", name: "Legacy scrap", finishedItemId: fgF.id, items: { create: [{ itemId: rmLo.id, qty: 1, scrapPct: 60, sequence: 1 }] } },
    });
    const revF = ok(await call(bomAction(oldF.id, "revise", {}, author)));
    fails(await call(bomAction(revF.id, "submit", {}, author)), 422, /^Line 1 · Scrap %: must be at most 50 — edit the BOM first$/);
    assert.equal((await bomRow(revF.id)).status, "DRAFT");
    const revFLine = await prisma.bomItem.findFirstOrThrow({ where: { bomId: revF.id } });
    ok(await call(updateBom(revF.id, { lines: [{ id: revFLine.id, itemId: rmLo.id, qty: 1, scrapPct: 10 }] }, author)));
    ok(await call(bomAction(revF.id, "submit", {}, author)));
    await prisma.item.update({ where: { id: fgF.id }, data: { isActive: false } });
    fails(await call(bomAction(revF.id, "approve", {}, manager)), 422, /^Finished item FG-LF is inactive$/);
    assert.deepEqual([(await bomRow(revF.id)).status, (await bomRow(oldF.id)).status], ["UNDER_REVIEW", "APPROVED"], "a refused approval supersedes nothing");
    await prisma.item.update({ where: { id: fgF.id }, data: { isActive: true } });
    assert.equal(ok(await call(bomAction(revF.id, "approve", {}, manager))).superseded?.code, "BOM-FG-LF");

    /* ── 14. A project BOM goes live only while its project is open ── */
    const prj6 = await prisma.project.create({ data: { code: "PRJ-T-006", name: "Short-lived project", status: "ACTIVE" } });
    const prjAlt = ok(await call(createBom({ finishedItemId: fgD.id, code: "BOM-FG-LD-P6", projectId: prj6.id, isActive: false, lines: [{ itemId: rmLo.id, qty: 1 }] }, admin)));
    assert.equal(prjAlt.isActive, false);
    await prisma.project.update({ where: { id: prj6.id }, data: { status: "CANCELLED" } });
    fails(await call(bomAction(prjAlt.id, "activate", {}, admin)), 409, /^Project PRJ-T-006 is cancelled — can't activate a BOM for it$/);
    fails(await call(updateBom(prjAlt.id, { isActive: true }, admin)), 409, /^Project PRJ-T-006 is cancelled — can't activate a BOM for it$/);
    assert.equal((await bomRow(prjAlt.id)).isActive, false);
    await prisma.project.update({ where: { id: prj6.id }, data: { status: "ACTIVE" } });
    assert.equal(ok(await call(bomAction(prjAlt.id, "activate", {}, admin))).isActive, true);
  } finally {
    await db.cleanup();
  }
});
