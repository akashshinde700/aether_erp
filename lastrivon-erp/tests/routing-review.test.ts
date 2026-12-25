import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";
import { toRow, validateRows, type EditorOperation, type EditorProcess, type EditorVendor, type EditorWorkCenter } from "../src/components/routing/routingRows";

// Regression tests for the review fixes of the routing / capacity module.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DynamicJson = any;
type CallResult = { status: number; body: DynamicJson };

async function call(promise: Promise<Response | unknown>): Promise<CallResult> {
  try {
    const value = await promise;
    if (value instanceof Response) return { status: value.status, body: await value.json() };
    return { status: 200, body: value };
  } catch (error) {
    if (error instanceof Response) return { status: error.status, body: await error.json() };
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

const DAY = 86_400_000;

it("routing editor rows flag a step whose process or vendor was deactivated after it was saved", () => {
  const op = (extra: Partial<EditorOperation>): EditorOperation => ({
    id: 1, sequence: 10, operationName: "Step", workCenterId: null, processId: null, setupMinutes: 0, runMinutesPerUnit: 1,
    queueMinutes: 0, moveMinutes: 0, isOutsourced: false, vendorId: null, outsourceRate: null, inspectionRequired: false,
    instructions: null, usedOnJobcards: 0, ...extra,
  });
  const processes: EditorProcess[] = [
    { id: 1, code: "TURN", name: "Turning", departmentName: null, isActive: true },
    { id: 2, code: "OLDP", name: "Old process", departmentName: null, isActive: false },
  ];
  const vendors: EditorVendor[] = [
    { id: 5, code: "S-1", name: "Heat Treaters", blockedReason: null },
    { id: 6, code: "S-2", name: "Closed Supplier", blockedReason: "inactive" },
  ];
  const workCenters: EditorWorkCenter[] = [{ id: 9, code: "WC-OLD", name: "Old", costPerHour: 0, isActive: false, departmentName: null }];
  const masters = {
    wcById: new Map(workCenters.map((w) => [w.id, w])),
    processById: new Map(processes.map((p) => [p.id, p])),
    vendorById: new Map(vendors.map((v) => [v.id, v])),
  };
  const rows = [
    op({ id: 1, sequence: 10, processId: 1 }),
    op({ id: 2, sequence: 20, processId: 2 }),
    op({ id: 3, sequence: 30, isOutsourced: true, vendorId: 6 }),
    op({ id: 4, sequence: 40, isOutsourced: false, vendorId: 6 }),
    op({ id: 5, sequence: 50, isOutsourced: true, vendorId: 5, workCenterId: 9 }),
  ].map(toRow);
  const errors = validateRows(rows, masters);
  assert.deepEqual(errors[0], {}, "an active process is fine");
  assert.match(errors[1].processId ?? "", /OLDP is inactive/);
  assert.match(errors[2].vendorId ?? "", /Closed Supplier is inactive/);
  assert.equal(errors[3].vendorId, undefined, "the vendor only matters on an outsourced step");
  assert.equal(errors[4].vendorId, undefined);
  assert.match(errors[4].workCenterId ?? "", /WC-OLD is inactive/);
});

async function run() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createWorkCenter, updateWorkCenter, saveRouting, loadRouting, copyRouting, loadCapacity } = await import("../src/server/api/routing");
    const { routingExt } = await import("../src/server/api/ext/routing");
    const { businessDay, todayISO } = await import("../src/lib/format");
    const { dayKey } = await import("../src/lib/capacity");
    const { NextRequest } = await import("next/server");

    const user = await prisma.user.create({ data: { email: "admin@review.test", name: "Admin", role: "ADMIN", passwordHash: "unused" } });
    const admin: SessionUser = { id: user.id, email: user.email, name: user.name, role: "ADMIN" };
    const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
    const mkItem = (code: string) => prisma.item.create({ data: { code, name: `${code} name`, type: "FINISHED", uomId: pcs.id } });

    /* ── a work center whose department was deactivated stays editable ── */
    const shop = await prisma.department.create({ data: { code: "SHOP", name: "Old shop" } });
    const other = await prisma.department.create({ data: { code: "GONE", name: "Gone shop", isActive: false } });
    const wc = ok(await call(createWorkCenter({ code: "WC-R1", name: "Review cell", departmentId: shop.id, capacityHoursPerDay: 8 }, admin)));
    await prisma.department.update({ where: { id: shop.id }, data: { isActive: false } });
    // The edit form always sends the current department back.
    ok(await call(updateWorkCenter(wc.id, { departmentId: shop.id, name: "Review cell (renamed)", costPerHour: 500 }, admin)));
    const after = await prisma.workCenter.findUniqueOrThrow({ where: { id: wc.id } });
    assert.equal(after.name, "Review cell (renamed)");
    assert.equal(Number(after.costPerHour), 500);
    assert.equal(after.departmentId, shop.id);
    fails(await call(updateWorkCenter(wc.id, { departmentId: other.id }, admin)), 422, /Department Gone shop is inactive/);
    ok(await call(updateWorkCenter(wc.id, { departmentId: null }, admin)));
    assert.equal((await prisma.workCenter.findUniqueOrThrow({ where: { id: wc.id } })).departmentId, null, "a department can still be removed");

    /* ── a saved step listed twice is refused, not silently merged ── */
    const fg = await mkItem("FG-R1");
    ok(await call(saveRouting(fg.id, { operations: [{ sequence: 10, operationName: "Cut" }, { sequence: 20, operationName: "Weld" }] }, admin)));
    const route = (await loadRouting(fg.id))!;
    const [cut, weld] = route.operations;
    fails(await call(saveRouting(fg.id, {
      operations: [
        { id: cut.id, sequence: 10, operationName: "Cut" },
        { id: cut.id, sequence: 15, operationName: "Cut again" },
        { id: weld.id, sequence: 20, operationName: "Weld" },
      ],
    }, admin)), 422, new RegExp(`Operation #${cut.id} is listed twice`));
    const unchanged = (await loadRouting(fg.id))!;
    assert.deepEqual(unchanged.operations.map((o) => [o.id, o.sequence, o.operationName]), [[cut.id, 10, "Cut"], [weld.id, 20, "Weld"]]);

    /* ── copy "append" keeps the 100-step limit of a routing ── */
    const big = await mkItem("FG-R-BIG");
    ok(await call(saveRouting(big.id, { operations: Array.from({ length: 99 }, (_, i) => ({ sequence: (i + 1) * 10, operationName: `Step ${i + 1}` })) }, admin)));
    fails(await call(copyRouting(big.id, fg.id, { mode: "append" }, admin)), 422, /would have 101 steps — a routing can have at most 100/);
    assert.equal((await loadRouting(big.id))!.operations.length, 99, "the refused copy changes nothing");
    const small = await mkItem("FG-R-SMALL");
    ok(await call(saveRouting(small.id, { operations: [{ sequence: 10, operationName: "Pack" }] }, admin)));
    const appended = ok(await call(copyRouting(small.id, fg.id, { mode: "append" }, admin)));
    assert.equal(appended.copied, 2);
    assert.deepEqual((await loadRouting(small.id))!.operations.map((o) => o.sequence), [10, 20, 30]);

    /* ── capacity with a later "from": load due before it is not past due and not squeezed ── */
    const today = businessDay();
    const inDays = (n: number) => new Date(today.getTime() + n * DAY);
    const every = ok(await call(createWorkCenter({ code: "WC-EVERY", name: "Every day", capacityHoursPerDay: 8 }, admin)));
    await prisma.shift.create({ data: { code: "S-EVERY", name: "Every day", startTime: "08:00", endTime: "16:00", daysMask: "1111111", workCenterId: every.id } });
    // A holiday between today and the plan start must still be skipped when the load is spread.
    await prisma.holiday.create({ data: { date: inDays(2), name: "Review holiday" } });
    const jc = await prisma.jobcard.create({ data: { number: "JC-R-001", date: today, itemDescription: "Review job", qtyOrdered: 1, status: "DRAFT" } });
    const spread = await prisma.jobcardOperation.create({
      data: { jobcardId: jc.id, sequence: 10, processName: "Spread job", workCenterId: every.id, estimatedHours: 8, plannedStart: inDays(1), plannedEnd: inDays(5) },
    });
    const overdue = await prisma.jobcardOperation.create({
      data: { jobcardId: jc.id, sequence: 20, processName: "Overdue job", workCenterId: every.id, estimatedHours: 3, plannedStart: inDays(-9), plannedEnd: inDays(-2) },
    });
    const from = dayKey(inDays(4));
    const cap = await loadCapacity(admin, { from, weeks: 2 });
    assert.equal(cap.plan.today, todayISO());
    assert.equal(cap.plan.from, from);
    assert.equal(cap.plan.weeks[0].start, from);
    const row = cap.plan.rows.find((r) => r.workCenterId === every.id)!;
    // 8 h over days +1..+5 without the +2 holiday = 4 working days → 2 h a day: +1 and +3 fall before the plan start.
    assert.equal(row.beforeHours, 4);
    assert.equal(row.cells.reduce((s, c) => s + c.requiredHours, 0), 4, "only the days from the plan start are in the horizon");
    assert.equal(row.pastDueHours, 3, "past due means the window ended before today");
    const drillBefore = (await loadCapacity(admin, { from, weeks: 2, workCenter: every.id, bucket: "BEFORE" })).drill!;
    assert.deepEqual(drillBefore.rows.map((r) => [r.operationId, r.hours]), [[spread.id, 4]]);
    const drillPast = (await loadCapacity(admin, { from, weeks: 2, workCenter: every.id, bucket: "PAST_DUE" })).drill!;
    assert.deepEqual(drillPast.rows.map((r) => r.operationId), [overdue.id]);

    // Planning from today: nothing is before the horizon, the whole spread job is in it.
    const now = await loadCapacity(admin, { weeks: 2 });
    const nowRow = now.plan.rows.find((r) => r.workCenterId === every.id)!;
    assert.equal(now.plan.from, todayISO());
    assert.equal(nowRow.beforeHours, 0);
    assert.equal(nowRow.cells.reduce((s, c) => s + c.requiredHours, 0), 8);
    assert.equal(nowRow.pastDueHours, 3);

    // A day that does not exist is ignored (no roll-over into the next month); past days mean today.
    assert.equal((await loadCapacity(admin, { from: "2030-02-31", weeks: 1 })).query.from, todayISO());
    assert.equal((await loadCapacity(admin, { from: "2020-01-01", weeks: 1 })).query.from, todayISO());
    assert.equal((await loadCapacity(admin, { from: "2030-03-01", weeks: 1 })).query.from, "2030-03-01");

    // Through the API extension.
    const req = (url: string) => new NextRequest(new URL(url, "http://localhost"));
    const res = await routingExt.get!(req(`/api/capacity?weeks=2&from=${from}`), ["capacity"], admin);
    assert.equal(res?.status, 200);
    const body = (await res!.json()) as DynamicJson;
    assert.equal(body.plan.from, from);
    assert.equal(body.plan.rows.find((r: DynamicJson) => r.workCenterId === every.id).beforeHours, 4);

    const fkErrors = await prisma.$queryRawUnsafe<{ count: number }[]>("PRAGMA foreign_key_check");
    assert.equal(fkErrors.length, 0);
  } finally {
    await db.cleanup();
  }
}

it("review fixes: department edits, duplicate step ids, copy limit, capacity from a later day", { timeout: 180_000 }, run);
