import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null> | undefined): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult, why?: string): Json {
  assert.ok(result.status >= 200 && result.status < 300, `${why ? `${why}: ` : ""}expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, message?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (message) assert.match(result.body.error, message);
}

it("stock entries: reason codes, direction and kind rules, maker-checker approval, reversal-only cancel", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { stockEntriesExt } = await import("../src/server/api/ext/stockEntries");
    const { stockEntriesAwaitingApproval } = await import("../src/server/api/stockEntryFlow");
    const { currentBalance } = await import("../src/lib/stock");
    const { businessDay } = await import("../src/lib/format");

    // Only Stock exists: 3200 / 5060 are created on first use (older charts of accounts).
    await prisma.account.create({ data: { code: "1300", name: "Stock", type: "ASSET" } });
    const company = await prisma.company.create({ data: { name: "Stores Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const mkUser = async (email: string, role: SessionUser["role"]): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], role, passwordHash: "x" } });
      return { id: u.id, email: u.email, name: u.name, role };
    };
    const admin = await mkUser("se-admin@test", "ADMIN");
    const manager = await mkUser("se-manager@test", "MANAGER");
    const keeper = await mkUser("se-keeper@test", "STAFF"); // store keeper: the maker
    const storeManager = await mkUser("se-store-manager@test", "STAFF"); // Store Manager persona
    const clerk = await mkUser("se-clerk@test", "STAFF"); // no grant
    const engineer = await mkUser("se-pe@test", "PROJECT_ENGINEER");
    await prisma.userGrant.create({ data: { userId: storeManager.id, grant: "APPROVE_STOCK_ENTRY", grantedById: admin.id } });

    const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const bay = await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop floor" } }); // WIP by code
    const qcHold = await prisma.warehouse.create({ data: { code: "WH-QC", name: "QC hold" } }); // QC_HOLD by code
    const scrapYard = await prisma.warehouse.create({ data: { code: "WH-SCRAPYARD", name: "Scrap yard", kind: "REJECTED" } });
    const spare = await prisma.warehouse.create({ data: { code: "WH-SPARE", name: "Spare store" } });
    const closed = await prisma.warehouse.create({ data: { code: "WH-OLD", name: "Old store", isActive: false } });
    const rm = await prisma.item.create({ data: { code: "SE-RM", name: "Round bar", type: "RAW_MATERIAL", gstRate: 18, purchaseRate: 50 } });
    const bolt = await prisma.item.create({ data: { code: "SE-BOLT", name: "Bolt", type: "CONSUMABLE", gstRate: 18, purchaseRate: 2.5 } });
    const svc = await prisma.item.create({ data: { code: "SE-SVC", name: "Machining service", type: "SERVICE", gstRate: 18 } });
    const old = await prisma.item.create({ data: { code: "SE-OLD", name: "Retired part", type: "RAW_MATERIAL", gstRate: 18, purchaseRate: 10, isActive: false } });

    const date = "2026-12-18";
    const fakeReq = new NextRequest("http://localhost/api/stock-entries");
    const act = (id: number, action: string, user: SessionUser, body: Record<string, unknown> = {}) =>
      call(stockEntriesExt.post?.(fakeReq, ["stock-entries", String(id), action], body, user));
    const post = (id: number, user: SessionUser) => call(runAction("stock-entries", id, "post", undefined, {}, user));
    const create = (body: Record<string, unknown>, user: SessionUser = keeper) => call(createDoc("stock-entries", { date, ...body }, user));
    const entry = (id: number) => prisma.stockEntry.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { id: "asc" } } } });
    const journalLines = async (narration: string) => {
      const journal = await prisma.journalEntry.findFirstOrThrow({ where: { narration }, include: { lines: { include: { account: true } } } });
      return Object.fromEntries(journal.lines.map((line) => [line.account.code, Number(line.debit) - Number(line.credit)]));
    };
    const ledger = (refType: string, refId: number) => prisma.stockLedger.findMany({ where: { refType, refId }, orderBy: { id: "asc" } });

    // ── 0. Opening stock posts directly: Dr Stock / Cr Opening Balance Equity ──
    const opening = ok(await create({ warehouseId: main.id, type: "OPENING", date: "2026-12-01", lines: [{ itemId: rm.id, qty: 100, rate: 50 }, { itemId: bolt.id, qty: 1000 }] }, admin));
    ok(await post(opening.id, admin));
    const openingRow = await entry(opening.id);
    assert.equal(openingRow.status, "POSTED");
    assert.equal(openingRow.reasonCode, null, "opening balances carry no adjustment reason");
    assert.deepEqual(openingRow.lines.map((l) => Number(l.postedRate)), [50, 2.5], "entered rate, else the valuation rate");
    assert.deepEqual(await journalLines(`Stock entry ${openingRow.number} (opening)`), { "1300": 7500, "3200": -7500 });

    // ── 1. Legacy request shapes and messages are unchanged ──
    rejected(await create({ type: "ADJUSTMENT", lines: [{ itemId: rm.id, qty: 1 }] }), 400, /Select a warehouse/);
    rejected(await create({ warehouseId: main.id, lines: [{ itemId: rm.id, qty: 0 }] }), 400, /non-zero quantity/);
    rejected(await create({ warehouseId: main.id, type: "OPENING", lines: [{ itemId: rm.id, qty: -1 }] }), 422, /must be positive/);
    rejected(await create({ warehouseId: 99999, lines: [{ itemId: rm.id, qty: 1 }] }), 404, /Warehouse not found/);

    // ── 2. A missing reason code defaults to PHYSICAL_COUNT (either direction); createdById is stored ──
    const count = ok(await create({ warehouseId: main.id, type: "ADJUSTMENT", lines: [{ itemId: rm.id, qty: -3 }, { itemId: bolt.id, qty: 10, rate: 3 }] }));
    const countRow = await entry(count.id);
    assert.equal(countRow.reasonCode, "PHYSICAL_COUNT");
    assert.equal(countRow.createdById, keeper.id);
    assert.equal(countRow.status, "DRAFT");
    ok(await post(count.id, keeper)); // flag off: posts directly, exactly as before
    const countPosted = await entry(count.id);
    assert.equal(countPosted.status, "POSTED");
    assert.deepEqual(countPosted.lines.map((l) => Number(l.postedRate)), [50, 3], "decrease at the valuation rate, increase at its rate");
    assert.deepEqual(await journalLines(`Stock entry ${countRow.number} (adjustment)`), { "5060": 120, "1300": -120 });
    assert.equal(await currentBalance(rm.id, main.id, prisma), 97);
    rejected(await post(count.id, keeper), 409, /already posted/);

    // ── 3. Direction rules apply only to an explicit code ──
    rejected(await create({ warehouseId: main.id, reasonCode: "FOUND", lines: [{ itemId: rm.id, qty: 2 }, { itemId: bolt.id, qty: -1 }] }), 422, /adds stock/);
    for (const code of ["DAMAGE", "EXPIRY", "THEFT_LOSS", "SCRAP"]) {
      rejected(await create({ warehouseId: main.id, reasonCode: code, lines: [{ itemId: rm.id, qty: 1 }] }), 422, /removes stock/);
      const minus = ok(await create({ warehouseId: main.id, reasonCode: code, lines: [{ itemId: rm.id, qty: -1 }] }));
      assert.equal((await entry(minus.id)).reasonCode, code);
    }
    const found = ok(await create({ warehouseId: main.id, reasonCode: "FOUND", lines: [{ itemId: rm.id, qty: 2 }] }));
    assert.equal((await entry(found.id)).reasonCode, "FOUND");
    ok(await create({ warehouseId: main.id, reasonCode: "PHYSICAL_COUNT", lines: [{ itemId: rm.id, qty: 1 }, { itemId: bolt.id, qty: -1 }] }));
    rejected(await create({ warehouseId: main.id, reasonCode: "OTHER", lines: [{ itemId: rm.id, qty: 1 }] }), 422, /notes/);
    ok(await create({ warehouseId: main.id, reasonCode: "OTHER", notes: "Supplier sent a free sample bar", lines: [{ itemId: rm.id, qty: 1 }] }));
    rejected(await create({ warehouseId: main.id, reasonCode: "BOGUS", lines: [{ itemId: rm.id, qty: 1 }] }), 422, /Unknown adjustment reason/);
    const lower = ok(await create({ warehouseId: main.id, reasonCode: "damage", lines: [{ itemId: rm.id, qty: -1 }] }));
    assert.equal((await entry(lower.id)).reasonCode, "DAMAGE", "codes are case-insensitive");
    const openingWithCode = ok(await create({ warehouseId: main.id, type: "OPENING", reasonCode: "DAMAGE", lines: [{ itemId: rm.id, qty: 1 }] }));
    assert.equal((await entry(openingWithCode.id)).reasonCode, null);

    // ── 4. WIP, QC_HOLD and REJECTED stores allow only PHYSICAL_COUNT and SCRAP ──
    rejected(await create({ warehouseId: bay.id, reasonCode: "DAMAGE", lines: [{ itemId: rm.id, qty: -1 }] }), 422, /physical count or scrap/);
    ok(await create({ warehouseId: bay.id, reasonCode: "SCRAP", lines: [{ itemId: rm.id, qty: -1 }] }));
    ok(await create({ warehouseId: bay.id, reasonCode: "PHYSICAL_COUNT", lines: [{ itemId: rm.id, qty: 1 }] }));
    ok(await create({ warehouseId: bay.id, lines: [{ itemId: rm.id, qty: 1 }] }), "the default code is allowed everywhere");
    rejected(await create({ warehouseId: qcHold.id, reasonCode: "FOUND", lines: [{ itemId: rm.id, qty: 1 }] }), 422, /QC hold/);
    rejected(await create({ warehouseId: scrapYard.id, reasonCode: "OTHER", notes: "x", lines: [{ itemId: rm.id, qty: 1 }] }), 422, /Rejection store/);

    // ── 5. Masters and values are validated ──
    rejected(await create({ warehouseId: closed.id, lines: [{ itemId: rm.id, qty: 1 }] }), 422, /inactive/);
    rejected(await create({ warehouseId: main.id, lines: [{ itemId: svc.id, qty: 1 }] }), 422, /service item/);
    rejected(await create({ warehouseId: main.id, lines: [{ itemId: old.id, qty: 1 }] }), 422, /inactive/);
    ok(await create({ warehouseId: main.id, reasonCode: "SCRAP", lines: [{ itemId: old.id, qty: -1 }] }), "an inactive item may still be written off");
    rejected(await create({ warehouseId: main.id, lines: [{ itemId: rm.id, qty: 1, rate: -5 }] }), 422, /cannot be negative/);
    rejected(await create({ warehouseId: main.id, lines: [{ itemId: 99999, qty: 1 }] }), 422, /not found/);
    const rated = ok(await create({ warehouseId: main.id, reasonCode: "DAMAGE", lines: [{ itemId: rm.id, qty: -2, rate: 999 }] }));
    assert.equal((await entry(rated.id)).lines[0].rate, null, "a decrease is valued at the valuation rate; its entered rate is dropped");
    ok(await post(rated.id, keeper));
    assert.deepEqual(await journalLines(`Stock entry ${(await entry(rated.id)).number} (adjustment)`), { "5060": 100, "1300": -100 });

    // ── 6. Route rules: write for submit/cancel, read + the grant (in the handler) for approve/reject ──
    const seg = (id: number, action: string) => ["stock-entries", String(id), action];
    assert.equal(authorizeRoute("POST", seg(1, "submit"), keeper), null);
    assert.equal(authorizeRoute("POST", seg(1, "approve"), clerk), null, "route allows any stock-entries reader; the handler checks the grant");
    assert.equal(authorizeRoute("POST", seg(1, "submit"), engineer)?.status, 403);
    assert.equal(authorizeRoute("POST", seg(1, "approve"), engineer)?.status, 403);
    assert.equal(authorizeRoute("POST", seg(1, "cancel"), engineer)?.status, 403);
    assert.equal(authorizeRoute("GET", ["stock-entries", "1"], engineer)?.status, 403);
    assert.equal(authorizeRoute("GET", ["stock-entries", "1"], clerk), null);
    assert.equal(authorizeRoute("POST", seg(1, "post"), keeper), null, "post keeps the built-in rule");
    assert.equal(authorizeRoute("POST", seg(1, "explode"), admin)?.status, 404, "undeclared actions stay unknown");

    // Submit is refused while approval is not required.
    const early = ok(await create({ warehouseId: main.id, reasonCode: "DAMAGE", lines: [{ itemId: rm.id, qty: -1 }] }));
    rejected(await act(early.id, "submit", keeper), 409, /do not need approval/);

    // ── 7. requireStockEntryApproval: adjustments go through maker-checker; OPENING still posts directly ──
    await prisma.company.update({ where: { id: company.id }, data: { requireStockEntryApproval: true } });
    const damage = ok(await create({ warehouseId: main.id, reasonCode: "DAMAGE", notes: "Bent in handling", lines: [{ itemId: rm.id, qty: -5 }] }));
    rejected(await post(damage.id, keeper), 409, /needs approval — submit it/);
    rejected(await post(damage.id, admin), 409, /needs approval/);
    const openingUnderFlag = ok(await create({ warehouseId: spare.id, type: "OPENING", lines: [{ itemId: bolt.id, qty: 40, rate: 2 }] }));
    ok(await post(openingUnderFlag.id, keeper));
    assert.equal((await entry(openingUnderFlag.id)).status, "POSTED", "OPENING needs no approval");
    rejected(await act(openingUnderFlag.id, "submit", keeper), 409, /Opening entries post directly/);

    ok(await act(damage.id, "submit", keeper));
    const pending = await entry(damage.id);
    assert.equal(pending.status, "PENDING_APPROVAL");
    assert.ok(pending.submittedAt);
    const notified = await prisma.notification.findMany({ where: { title: `Stock adjustment ${pending.number} awaits approval` } });
    assert.deepEqual(notified.map((n) => n.userId).sort((a, b) => a - b), [admin.id, manager.id, storeManager.id].sort((a, b) => a - b),
      "grant holders are notified, not the maker");
    rejected(await act(damage.id, "submit", keeper), 409, /cannot be submitted/);
    rejected(await post(damage.id, keeper), 409, /waiting for approval/);
    rejected(await act(damage.id, "approve", clerk), 403, /Stock-entry approval right/);
    rejected(await act(damage.id, "approve", keeper), 403, /Stock-entry approval right/);
    rejected(await act(damage.id, "reject", storeManager), 422, /reason/);
    const asKeeper = ok(await call(stockEntriesExt.get?.(fakeReq, ["stock-entries", String(damage.id)], keeper)));
    assert.equal(asKeeper.allowedActions.approve, false);
    assert.equal(asKeeper.allowedActions.cancel, true, "the maker may withdraw a pending entry");
    assert.equal(asKeeper.lines[0].onHand, 97 - 2, "on hand shown for an unposted entry (the drafts above never posted)");
    const asApprover = ok(await call(stockEntriesExt.get?.(fakeReq, ["stock-entries", String(damage.id)], storeManager)));
    assert.equal(asApprover.allowedActions.approve, true);
    assert.equal(asApprover.value, -250, "estimated write-off value at the valuation rate");

    const approved = ok(await act(damage.id, "approve", storeManager));
    assert.equal(approved.status, "POSTED");
    const damageRow = await entry(damage.id);
    assert.equal(damageRow.status, "POSTED");
    assert.equal(damageRow.approvedById, storeManager.id);
    assert.ok(damageRow.approvedAt);
    assert.equal(Number(damageRow.lines[0].postedRate), 50);
    const damageMoves = await ledger("ADJUSTMENT", damage.id);
    assert.deepEqual(damageMoves.map((m) => [m.warehouseId, Number(m.qtyIn), Number(m.qtyOut)]), [[main.id, 0, 5]]);
    assert.deepEqual(await journalLines(`Stock entry ${damageRow.number} (adjustment)`), { "5060": 250, "1300": -250 });
    assert.equal(await prisma.notification.count({ where: { userId: keeper.id, title: `Stock adjustment ${damageRow.number} approved` } }), 1);
    rejected(await act(damage.id, "approve", storeManager), 409, /waiting for approval/);
    assert.equal(await prisma.auditLog.count({ where: { entity: "StockEntry", entityId: damage.id, action: { in: ["CREATE", "SUBMIT", "APPROVE", "POST"] } } }), 4);
    const approveAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "StockEntry", entityId: damage.id, action: "APPROVE" } });
    assert.equal(approveAudit.userId, storeManager.id);
    assert.equal(JSON.parse(approveAudit.details ?? "{}").value, -250);

    // The approver cannot approve their own adjustment (unless Admin); another approver can.
    const ownLoss = ok(await create({ warehouseId: main.id, reasonCode: "THEFT_LOSS", lines: [{ itemId: bolt.id, qty: -4 }] }, storeManager));
    ok(await act(ownLoss.id, "submit", storeManager));
    rejected(await act(ownLoss.id, "approve", storeManager), 403, /another approver/);
    rejected(await act(ownLoss.id, "reject", storeManager, { reason: "Changed my mind" }), 403, /another approver/);
    const ownView = ok(await call(stockEntriesExt.get?.(fakeReq, ["stock-entries", String(ownLoss.id)], storeManager)));
    assert.equal(ownView.allowedActions.ownEntry, true);
    assert.equal((await stockEntriesAwaitingApproval(storeManager, prisma)).some((e) => e.id === ownLoss.id), false, "own entries are not in the queue");
    const queued = (await stockEntriesAwaitingApproval(manager, prisma)).find((e) => e.id === ownLoss.id);
    assert.ok(queued, "another approver sees it");
    assert.equal(queued.createdById, storeManager.id);
    assert.equal(queued.createdBy, storeManager.name);
    assert.equal(queued.reason, "Theft or loss");
    assert.ok(queued.value < 0, "estimated write-off value");
    assert.equal(queued.approveEndpoint, `/api/stock-entries/${ownLoss.id}/approve`);
    assert.equal(queued.rejectEndpoint, `/api/stock-entries/${ownLoss.id}/reject`);
    assert.deepEqual(await stockEntriesAwaitingApproval(clerk, prisma), [], "no grant, no queue");
    ok(await act(ownLoss.id, "approve", manager));
    assert.equal((await entry(ownLoss.id)).approvedById, manager.id);

    const adminOwn = ok(await create({ warehouseId: main.id, reasonCode: "EXPIRY", lines: [{ itemId: bolt.id, qty: -6 }] }, admin));
    ok(await act(adminOwn.id, "submit", admin));
    ok(await act(adminOwn.id, "approve", admin), "an Admin may approve their own entry");

    // Reject keeps the stock untouched and records the reason.
    const loss = ok(await create({ warehouseId: main.id, reasonCode: "THEFT_LOSS", lines: [{ itemId: bolt.id, qty: -4 }] }));
    ok(await act(loss.id, "submit", keeper));
    ok(await act(loss.id, "reject", storeManager, { reason: "Recount the bin first" }));
    const lossRow = await entry(loss.id);
    assert.equal(lossRow.status, "REJECTED");
    assert.equal(lossRow.rejectReason, "Recount the bin first");
    assert.equal(await prisma.stockLedger.count({ where: { refType: "ADJUSTMENT", refId: loss.id } }), 0);
    assert.equal(await prisma.notification.count({ where: { userId: keeper.id, title: `Stock adjustment ${lossRow.number} rejected` } }), 1);
    rejected(await act(loss.id, "approve", storeManager), 409);
    rejected(await post(loss.id, keeper), 409, /rejected/);
    rejected(await act(loss.id, "cancel", keeper, { reason: "Not needed" }), 409, /rejected/);

    // Submit checks today's stock so approvers never get an entry that cannot post.
    const tooMuch = ok(await create({ warehouseId: main.id, reasonCode: "DAMAGE", lines: [{ itemId: rm.id, qty: -100000 }] }));
    rejected(await act(tooMuch.id, "submit", keeper), 409, /Only .* of SE-RM is in WH-MAIN/);
    assert.equal((await entry(tooMuch.id)).status, "DRAFT");

    // A pending entry can still be decided after the flag is turned off.
    const waiting = ok(await create({ warehouseId: main.id, reasonCode: "SCRAP", lines: [{ itemId: bolt.id, qty: -2 }] }));
    ok(await act(waiting.id, "submit", keeper));
    await prisma.company.update({ where: { id: company.id }, data: { requireStockEntryApproval: false } });
    rejected(await post(waiting.id, keeper), 409, /waiting for approval/);
    ok(await act(waiting.id, "approve", storeManager));

    // ── 8. Cancel: drafts and pending entries close without stock effect ──
    const draft = ok(await create({ warehouseId: main.id, reasonCode: "FOUND", lines: [{ itemId: bolt.id, qty: 3 }] }));
    rejected(await act(draft.id, "cancel", clerk, { reason: "Duplicate entry" }), 403, /created this entry/);
    rejected(await act(draft.id, "cancel", keeper, {}), 422, /reason/);
    ok(await act(draft.id, "cancel", keeper, { reason: "Duplicate entry" }));
    const draftRow = await entry(draft.id);
    assert.equal(draftRow.status, "CANCELLED");
    assert.equal(draftRow.cancelReason, "Duplicate entry");
    assert.ok(draftRow.cancelledAt);
    rejected(await act(draft.id, "cancel", keeper, { reason: "Again" }), 409, /already cancelled/);
    rejected(await post(draft.id, keeper), 409);
    await prisma.company.update({ where: { id: company.id }, data: { requireStockEntryApproval: true } });
    const withdraw = ok(await create({ warehouseId: main.id, reasonCode: "DAMAGE", lines: [{ itemId: bolt.id, qty: -1 }] }));
    ok(await act(withdraw.id, "submit", keeper));
    ok(await act(withdraw.id, "cancel", keeper, { reason: "Raised by mistake" }));
    assert.equal((await entry(withdraw.id)).status, "CANCELLED");
    await prisma.company.update({ where: { id: company.id }, data: { requireStockEntryApproval: false } });

    // ── 9. Cancel of a POSTED entry: manager or approver; STOCK_ENTRY_CANCEL mirror + journal reversal ──
    rejected(await act(damage.id, "cancel", clerk, { reason: "Wrong bar" }), 403, /manager or the Stock-entry approval right/);
    rejected(await act(damage.id, "cancel", keeper, { reason: "Wrong bar" }), 403, /manager or the Stock-entry approval right/);
    const rmBefore = await currentBalance(rm.id, main.id, prisma);
    const cancelled = ok(await act(damage.id, "cancel", manager, { reason: "Bar was straightened and reused" }));
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(cancelled.reversed, true);
    assert.equal(cancelled.mirrorDate, businessDay().toISOString().slice(0, 10));
    const mirror = await ledger("STOCK_ENTRY_CANCEL", damage.id);
    assert.deepEqual(mirror.map((m) => [m.itemId, m.warehouseId, Number(m.qtyIn), Number(m.qtyOut)]), [[rm.id, main.id, 5, 0]]);
    assert.equal(await currentBalance(rm.id, main.id, prisma), rmBefore + 5, "the written-off stock is back");
    assert.deepEqual(await journalLines(`Stock entry ${damageRow.number} cancelled (reversal)`), { "1300": 250, "5060": -250 });
    const originalJe = await prisma.journalEntry.findFirstOrThrow({ where: { narration: `Stock entry ${damageRow.number} (adjustment)` }, include: { reversedBy: true } });
    assert.equal(originalJe.reversedBy?.narration, `Stock entry ${damageRow.number} cancelled (reversal)`, "the reversal links to the original journal");
    const damageCancelled = await entry(damage.id);
    assert.equal(damageCancelled.cancelReason, "Bar was straightened and reused");
    rejected(await act(damage.id, "cancel", manager, { reason: "Again" }), 409, /already cancelled/);
    const cancelledView = ok(await call(stockEntriesExt.get?.(fakeReq, ["stock-entries", String(damage.id)], manager)));
    assert.deepEqual(cancelledView.ledger.map((r: Json) => [r.refType, r.qtyIn, r.qtyOut]), [["ADJUSTMENT", 0, 5], ["STOCK_ENTRY_CANCEL", 5, 0]],
      "the detail shows the posting and its mirror");
    assert.deepEqual(cancelledView.journals.map((j: Json) => j.reversal), [false, true], "posting journal, then its reversal");
    assert.equal(cancelledView.lines[0].onHand, null, "no on-hand column once posted or cancelled");
    assert.equal(cancelledView.allowedActions.cancel, false);

    // Cancel is refused once the stock it added has been used; the entry stays POSTED.
    const foundSpare = ok(await create({ warehouseId: spare.id, reasonCode: "FOUND", lines: [{ itemId: rm.id, qty: 7, rate: 40 }] }));
    ok(await post(foundSpare.id, keeper));
    const usedSpare = ok(await create({ warehouseId: spare.id, reasonCode: "PHYSICAL_COUNT", lines: [{ itemId: rm.id, qty: -5 }] }));
    ok(await post(usedSpare.id, keeper));
    rejected(await act(foundSpare.id, "cancel", storeManager, { reason: "Was a duplicate find" }), 409, /already been used.*SE-RM has 2 left in WH-SPARE/);
    assert.equal((await entry(foundSpare.id)).status, "POSTED", "the failed cancel rolled back");
    assert.equal(await prisma.stockLedger.count({ where: { refType: "STOCK_ENTRY_CANCEL", refId: foundSpare.id } }), 0);
    ok(await act(usedSpare.id, "cancel", storeManager, { reason: "Recounted" }));
    ok(await act(foundSpare.id, "cancel", storeManager, { reason: "Was a duplicate find" }));
    assert.equal(await currentBalance(rm.id, spare.id, prisma), 0);
    assert.deepEqual(await journalLines(`Stock entry ${(await entry(foundSpare.id)).number} cancelled (reversal)`), { "1300": -280, "5060": 280 });

    // Books lock: neither posting nor a reversal may land on a locked day.
    const lockedDraft = ok(await create({ warehouseId: main.id, reasonCode: "SCRAP", lines: [{ itemId: bolt.id, qty: -1 }] }));
    await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: businessDay() } });
    rejected(await post(lockedDraft.id, keeper), 409, /Books are locked/);
    rejected(await act(countRow.id, "cancel", manager, { reason: "Recount" }), 409, /Books are locked/);
    rejected(await create({ warehouseId: main.id, lines: [{ itemId: rm.id, qty: 1 }] }), 409, /Books are locked/);
    assert.equal((await entry(countRow.id)).status, "POSTED");
    await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: null } });

    // A legacy posted entry without postedRate reverses its original journal.
    const legacy = ok(await create({ warehouseId: main.id, lines: [{ itemId: rm.id, qty: 4, rate: 60 }] }));
    ok(await post(legacy.id, keeper));
    await prisma.stockEntryLine.updateMany({ where: { stockEntryId: legacy.id }, data: { postedRate: null } });
    ok(await act(legacy.id, "cancel", admin, { reason: "Legacy correction" }));
    const legacyNo = (await entry(legacy.id)).number;
    assert.deepEqual(await journalLines(`Stock entry ${legacyNo} cancelled (reversal)`), { "1300": -240, "5060": 240 });

    // An original journal that was already reversed is never reversed twice.
    const twice = ok(await create({ warehouseId: main.id, lines: [{ itemId: rm.id, qty: 2, rate: 55 }] }));
    ok(await post(twice.id, keeper));
    const twiceNo = (await entry(twice.id)).number;
    const twiceJe = await prisma.journalEntry.findFirstOrThrow({ where: { narration: `Stock entry ${twiceNo} (adjustment)` } });
    const manual = await prisma.journalEntry.create({ data: { number: "JE-MANUAL-REV", date: new Date(`${date}T00:00:00.000Z`), narration: "Manual reversal", status: "POSTED", reversalOfId: twiceJe.id } });
    const twiceCancel = ok(await act(twice.id, "cancel", admin, { reason: "Already reversed by hand" }));
    assert.equal(twiceCancel.journal, manual.number);
    assert.equal(await prisma.journalEntry.count({ where: { narration: `Stock entry ${twiceNo} cancelled (reversal)` } }), 0);
    assert.equal(await prisma.stockLedger.count({ where: { refType: "STOCK_ENTRY_CANCEL", refId: twice.id } }), 1, "stock is still mirrored");

    // A cancelled OPENING reverses against Opening Balance Equity.
    ok(await act(openingUnderFlag.id, "cancel", manager, { reason: "Counted in the wrong store" }));
    assert.deepEqual(await journalLines(`Stock entry ${(await entry(openingUnderFlag.id)).number} cancelled (reversal)`), { "1300": -80, "3200": 80 });
    assert.equal(await currentBalance(bolt.id, spare.id, prisma), 0);

    // Every mirror row uses the registered refType.
    const { refCategory } = await import("../src/lib/stockRefTypes");
    assert.equal(refCategory("STOCK_ENTRY_CANCEL"), "ADJUSTMENT");

    // ── 10. Review fixes: approval re-checks stock, terminal views, reversal of an entry in a locked period ──
    // (Same database: src/lib/db binds its client to the first test database of the process.)
    const { stockEntryView } = await import("../src/server/api/stockEntryFlow");
    await prisma.company.update({ where: { id: company.id }, data: { requireStockEntryApproval: true, booksLockedUntil: null } });
    const head = await mkUser("se-dh@test", "DEPARTMENT_HEAD");
    const bar = await prisma.item.create({ data: { code: "SER-BAR", name: "Bright bar", type: "RAW_MATERIAL", gstRate: 18, purchaseRate: 40 } });
    const view = async (id: number, user: SessionUser = manager) => {
      const v = await stockEntryView(id, user, prisma);
      assert.ok(v, `view of #${id}`);
      return v;
    };

    const barOpening = ok(await create({ warehouseId: main.id, type: "OPENING", date: "2026-11-02", lines: [{ itemId: bar.id, qty: 30, rate: 40 }] }, admin));
    ok(await post(barOpening.id, admin), "OPENING posts directly under the approval flag");
    // A write-off in November, approved then; November is locked further down.
    const novLoss = ok(await create({ warehouseId: main.id, reasonCode: "DAMAGE", date: "2026-11-10", lines: [{ itemId: bar.id, qty: -2 }] }));
    ok(await act(novLoss.id, "submit", keeper));
    ok(await act(novLoss.id, "approve", manager)); // 30 − 2 = 28

    // Route and handler denials for reject / read.
    assert.equal(authorizeRoute("POST", seg(1, "reject"), engineer)?.status, 403);
    assert.equal(authorizeRoute("POST", seg(1, "reject"), head)?.status, 403);
    assert.equal(authorizeRoute("GET", ["stock-entries", "1"], head)?.status, 403);
    rejected(await call(stockEntriesExt.get?.(fakeReq, ["stock-entries", "99999"], manager)), 404, /not found/);
    rejected(await create({ warehouseId: main.id, reasonCode: "DAMAGE", lines: [{ itemId: bar.id, qty: -1, notes: "x".repeat(301) }] }), 422, /^Line 1: notes/);

    // ── Approval re-checks today's stock: a clear 409, nothing posted, still pending ──
    const big = ok(await create({ warehouseId: main.id, reasonCode: "DAMAGE", lines: [{ itemId: bar.id, qty: -20 }] }));
    ok(await act(big.id, "submit", keeper));
    const issue = ok(await create({ warehouseId: main.id, type: "OPENING", lines: [{ itemId: bar.id, qty: 1, rate: 40 }] }, admin));
    ok(await post(issue.id, admin));
    const usedUp = ok(await create({ warehouseId: main.id, reasonCode: "SCRAP", lines: [{ itemId: bar.id, qty: -23 }] }));
    ok(await act(usedUp.id, "submit", keeper));
    ok(await act(usedUp.id, "approve", manager)); // 28 + 1 − 23 = 6 left
    rejected(await act(big.id, "reject", clerk, { reason: "No right to decide" }), 403, /Stock-entry approval right/);
    rejected(await act(big.id, "approve", manager), 409, /Only 6 of SER-BAR is in WH-MAIN; this adjustment removes 20 — reject it or ask for a recount/);
    const bigRow = await prisma.stockEntry.findUniqueOrThrow({ where: { id: big.id }, include: { lines: true } });
    assert.equal(bigRow.status, "PENDING_APPROVAL", "the failed approval rolled back");
    assert.equal(bigRow.approvedById, null);
    assert.equal(bigRow.lines[0].postedRate, null);
    assert.equal(await prisma.stockLedger.count({ where: { refType: "ADJUSTMENT", refId: big.id } }), 0);
    assert.equal(await prisma.journalEntry.count({ where: { narration: `Stock entry ${bigRow.number} (adjustment)` } }), 0);
    assert.equal((await view(big.id)).lines[0].onHand, 6, "a pending entry shows today's on hand");

    // ── Terminal entries that never posted: no on-hand (no "posting will fail" warning), not shown as posted ──
    ok(await act(big.id, "reject", manager, { reason: "Recount rack 2 first" }));
    const rejectedView = await view(big.id);
    assert.equal(rejectedView.status, "REJECTED");
    assert.deepEqual(rejectedView.lines.map((l) => l.onHand), [null], "a rejected entry can never post: no on-hand");
    assert.equal(rejectedView.posted, false);
    assert.equal(rejectedView.valueBasis, "ESTIMATE");
    const withdrawn = ok(await create({ warehouseId: main.id, reasonCode: "FOUND", lines: [{ itemId: bar.id, qty: 2, rate: 35 }] }));
    ok(await act(withdrawn.id, "cancel", keeper, { reason: "Raised twice" }));
    const withdrawnView = await view(withdrawn.id);
    assert.equal(withdrawnView.status, "CANCELLED");
    assert.equal(withdrawnView.posted, false, "a withdrawn draft never wrote stock");
    assert.equal(withdrawnView.lines[0].onHand, null);
    assert.deepEqual(withdrawnView.ledger, []);

    // ── Posted entries: valued at postedRate; still "posted" once cancelled; legacy rows are estimates ──
    const usedView = await view(usedUp.id);
    assert.equal(usedView.posted, true);
    assert.equal(usedView.valueBasis, "POSTED");
    assert.equal(usedView.value, -920, "23 × 40 written off at the posted rate");
    await prisma.stockEntryLine.updateMany({ where: { stockEntryId: issue.id }, data: { postedRate: null } });
    assert.equal((await view(issue.id)).valueBasis, "ESTIMATE", "posted before postedRate existed: value is an estimate");

    // ── Lock November: the opening cannot be cancelled once its stock is used; a November write-off
    //    still reverses, on today's (open) date rather than its locked entry date ──
    await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: new Date("2026-11-30T00:00:00.000Z") } });
    rejected(await create({ warehouseId: main.id, type: "OPENING", date: "2026-11-15", lines: [{ itemId: bar.id, qty: 1 }] }, admin), 409, /Books are locked up to 30-11-2026/);
    rejected(await act(barOpening.id, "cancel", manager, { reason: "Opening counted in the wrong store" }), 409,
      /already been used: SER-BAR has 6 left in WH-MAIN, the entry added 30/);
    const today = businessDay();
    const reversed = ok(await act(novLoss.id, "cancel", manager, { reason: "Bars were re-straightened" }));
    assert.equal(reversed.reversed, true);
    assert.equal(reversed.mirrorDate, today.toISOString().slice(0, 10), "the mirror posts on today's open date, not the locked entry date");
    assert.equal(reversed.value, -80, "2 × 40 at the posted rate");
    const novNo = (await prisma.stockEntry.findUniqueOrThrow({ where: { id: novLoss.id } })).number;
    const reversal = await prisma.journalEntry.findFirstOrThrow({ where: { narration: `Stock entry ${novNo} cancelled (reversal)` }, include: { lines: { include: { account: true } } } });
    assert.equal(reversal.date.toISOString(), today.toISOString());
    assert.deepEqual(Object.fromEntries(reversal.lines.map((l) => [l.account.code, Number(l.debit) - Number(l.credit)])), { "1300": 80, "5060": -80 });
    const novMirror = await prisma.stockLedger.findMany({ where: { refType: "STOCK_ENTRY_CANCEL", refId: novLoss.id } });
    assert.deepEqual(novMirror.map((m) => [m.date.toISOString(), Number(m.qtyIn), Number(m.qtyOut)]), [[today.toISOString(), 2, 0]]);
    assert.equal(await currentBalance(bar.id, main.id, prisma), 8);
    const novView = await view(novLoss.id);
    assert.equal(novView.status, "CANCELLED");
    assert.equal(novView.posted, true, "cancelled after posting: it did write stock");
    assert.equal(novView.valueBasis, "POSTED");
    assert.equal(novView.lines[0].onHand, null);
    await prisma.company.update({ where: { id: company.id }, data: { booksLockedUntil: null } });
  } finally {
    await db.cleanup();
  }
});
