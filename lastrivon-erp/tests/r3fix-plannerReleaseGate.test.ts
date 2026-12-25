import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round 3 fix · plannerReleaseGate (L-25: only released work orders, with their material, are
 * scheduled). With Company.requireWorkOrderRelease on and releaseRequiresSchedule off, the finite
 * planner skips unreleased DRAFT jobcards (explicit and default mode), the commit refuses them (409)
 * and so does a manual move (clearing a slot stays allowed); IN_PROGRESS jobcards count as released.
 * With releaseRequiresSchedule on, unreleased work orders are planned (release needs their dates).
 * While releaseRequiresMaterial is off, a planned jobcard whose open material requirement is short is
 * a preview warning, not a block. Every flag off: unchanged. Database from prisma/migrations only (no
 * seed); the plan week is Monday 7 Jan 2030 (IST) with a plant shift 09:00–17:00 Monday to Saturday.
 */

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
  assert.ok(result.body?.error, "an error message");
  if (pattern) assert.match(String(result.body.error), pattern);
}

const MON = "2030-01-07", TUE = "2030-01-08";
const IST = 330 * 60_000;
/** Instant of an IST wall-clock time. */
const T = (day: string, hhmm: string) => Date.parse(`${day}T${hhmm}:00.000Z`) - IST;
const isoAt = (day: string, hhmm: string) => new Date(T(day, hhmm)).toISOString();
const NOW = T(MON, "06:00");
const NOT_RELEASED = (number: string) => `${number} is not released — release the work order before planning it`;

type MrStatusName = "OPEN" | "PARTIALLY_ISSUED" | "ISSUED" | "CANCELLED" | "CLOSED";

describe("planner release gate (L-25)", () => {
  let db: TestDb;
  let planner: typeof import("../src/server/api/planner");
  const u = {} as Record<"admin" | "pe", SessionUser>;
  let companyId = 0;
  let itemId = 0;
  let jcSeq = 0, mcSeq = 0, mrSeq = 0;
  const flags = (data: { requireWorkOrderRelease?: boolean; releaseRequiresSchedule?: boolean; releaseRequiresMaterial?: boolean }) =>
    db.prisma.company.update({ where: { id: companyId }, data });

  /** A machine of its own (no work centre), so one test's bookings cannot collide with another's. */
  async function machine(): Promise<number> {
    mcSeq += 1;
    const code = `RG-M${mcSeq}`;
    return (await db.prisma.machine.create({ data: { code, name: `Machine ${code}`, status: "ACTIVE" } })).id;
  }
  /** A work order with one not-started 2 h operation on the machine. */
  async function workOrder(machineId: number, spec: { status?: "DRAFT" | "IN_PROGRESS"; released?: boolean; pe?: number } = {}) {
    jcSeq += 1;
    const jc = await db.prisma.jobcard.create({
      data: {
        number: `JC-RG-${String(jcSeq).padStart(4, "0")}`, date: new Date(`${MON}T00:00:00.000Z`), itemDescription: `Gate job ${jcSeq}`, qtyOrdered: 10,
        status: spec.status ?? "DRAFT", priority: "MEDIUM", projectEngineerId: spec.pe ?? null,
        releasedAt: spec.released ? new Date(NOW - 3_600_000) : null, releasedById: spec.released ? u.admin.id : null,
      },
    });
    const op = await db.prisma.jobcardOperation.create({ data: { jobcardId: jc.id, sequence: 10, processName: "Turning", estimatedHours: 2, machineId } });
    return { ...jc, op };
  }
  /** A material requirement of the jobcard with one line short by `shortQty`. */
  async function requirement(jobcardId: number, spec: { shortQty: number; status?: MrStatusName }) {
    mrSeq += 1;
    return db.prisma.materialRequirement.create({
      data: {
        number: `MR-RG-${String(mrSeq).padStart(4, "0")}`, date: new Date(`${MON}T00:00:00.000Z`), source: "WO_RELEASE", status: spec.status ?? "OPEN",
        jobcardId, qty: 10, createdById: u.admin.id,
        lines: { create: [{ itemId, requiredQty: 10, reservedQty: 10 - spec.shortQty, shortQty: spec.shortQty }] },
      },
    });
  }
  const preview = (ids: number[] | undefined, user: SessionUser = u.admin) =>
    planner.scheduleJobcards({ jobcardIds: ids, from: MON, horizonDays: 14 }, { user, now: NOW });
  type Preview = Awaited<ReturnType<typeof preview>>;
  const proposalOf = (p: Preview, opId: number) => p.proposals.find((x) => x.operationId === opId);
  const skippedOf = (p: Preview, jobcardId: number) => p.skipped.find((s) => s.jobcardId === jobcardId);
  const commit = (p: Preview, user: SessionUser = u.admin) => call(planner.commitSchedule({
    from: p.from,
    previewedAt: p.generatedAt,
    proposals: p.proposals.map((x) => ({ operationId: x.operationId, plannedStart: x.plannedStart, plannedEnd: x.plannedEnd, resourceKey: x.resourceKey })),
  }, user, db.prisma, NOW));
  /** A hand-made proposal (Tuesday 09:00–11:00) for one operation. */
  const craftedCommit = (opId: number, user: SessionUser = u.admin) => call(planner.commitSchedule({
    from: new Date(NOW).toISOString(),
    proposals: [{ operationId: opId, plannedStart: isoAt(TUE, "09:00"), plannedEnd: isoAt(TUE, "11:00") }],
  }, user, db.prisma, NOW));
  const planOp = (opId: number, body: Record<string, unknown>, user: SessionUser = u.admin) => call(planner.planOperation(opId, body, user, db.prisma, NOW));
  const board = async () => (await planner.plannerBoard(u.admin, { from: MON, days: 7 }, db.prisma, NOW)).candidates;
  const plannedStartOf = async (opId: number) => (await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: opId } })).plannedStart?.toISOString() ?? null;

  before(async () => {
    db = await setupPrismaTestDb();
    planner = await import("../src/server/api/planner");
    for (const [key, role] of [["admin", "ADMIN"], ["pe", "PROJECT_ENGINEER"]] as const) {
      const row = await db.prisma.user.create({ data: { email: `${key}@release-gate.test`, name: `Gate ${key}`, passwordHash: "unused", role } });
      u[key] = { id: row.id, email: row.email, name: row.name, role };
    }
    await db.prisma.shift.create({ data: { code: "G", name: "General", startTime: "09:00", endTime: "17:00", breakMinutes: 0, daysMask: "1111110" } });
    itemId = (await db.prisma.item.create({ data: { code: "RG-PLATE-10", name: "MS plate 10 mm", type: "RAW_MATERIAL" } })).id;
  });

  after(async () => {
    await db?.cleanup();
  });

  // Committed while every flag was off (test a), unreleased: the legacy schedule of tests b and c.
  let legacy: Awaited<ReturnType<typeof workOrder>>;
  let legacyMachine = 0;

  it("(a) flags off: an unreleased draft work order is planned, committed and moved as before", async () => {
    legacyMachine = await machine();
    legacy = await workOrder(legacyMachine);
    // No Company row at all: every control is off.
    const bare = await preview([legacy.id]);
    assert.equal(proposalOf(bare, legacy.op.id)?.plannedStart, isoAt(MON, "09:00"));
    assert.deepEqual(bare.skipped, []);

    // A Company row with the controls at their SQL defaults.
    companyId = (await db.prisma.company.create({ data: { name: "Release Gate Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } })).id;
    const company = await db.prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    assert.deepEqual([company.requireWorkOrderRelease, company.releaseRequiresSchedule, company.releaseRequiresMaterial], [false, false, false]);
    const p = await preview([legacy.id]);
    assert.deepEqual(p.skipped, []);
    assert.equal(p.jobcards.find((j) => j.id === legacy.id)?.mode, "REPLAN");
    const auto = await preview(undefined);
    assert.equal(auto.jobcards.find((j) => j.id === legacy.id)?.mode, "REPLAN", "the default preview plans it too");
    assert.deepEqual(auto.skipped, []);
    assert.equal(auto.warnings.some((w) => /not released|short of material/.test(w)), false, JSON.stringify(auto.warnings));
    assert.equal((await board()).find((c) => c.id === legacy.id)?.awaitingRelease, false);

    const res = ok(await commit(p));
    assert.equal(res.committed, 1);
    assert.equal(await plannedStartOf(legacy.op.id), isoAt(MON, "09:00"));
    assert.ok((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: legacy.id } })).scheduleCommittedAt);
    // The manual plan moves it (and back to Monday 09:00–11:00 for the next tests).
    const moved = ok(await planOp(legacy.op.id, { plannedStart: `${MON}T13:00` }));
    assert.equal(moved.operation.plannedStart, isoAt(MON, "13:00"));
    ok(await planOp(legacy.op.id, { plannedStart: `${MON}T09:00` }));
    assert.equal(await plannedStartOf(legacy.op.id), isoAt(MON, "09:00"));
  });

  it("(b) requireWorkOrderRelease: unreleased draft work orders are skipped and refused; released and in-progress ones are planned", async () => {
    const shared = await machine(), other = await machine();
    const unreleased = await workOrder(shared);
    // A preview taken before the rule came in still proposes the unreleased work order.
    const stale = await preview([unreleased.id]);
    assert.ok(proposalOf(stale, unreleased.op.id));
    await flags({ requireWorkOrderRelease: true });

    // The commit re-reads the rule inside its transaction: 409, nothing written.
    rejected(await commit(stale), 409, new RegExp(`^Jobcard ${unreleased.number} is not released — release the work order before committing its schedule$`));
    assert.equal(await plannedStartOf(unreleased.op.id), null);
    assert.equal((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: unreleased.id } })).scheduleCommittedAt, null, "the refused commit rolls back");
    assert.equal(await db.prisma.auditLog.count({ where: { action: "COMMIT_SCHEDULE", entityId: unreleased.id } }), 0);

    const released = await workOrder(shared, { released: true });
    const running = await workOrder(other, { status: "IN_PROGRESS" });
    // Explicit mode: the unreleased one is skipped with the reason, the others are planned.
    const p = await preview([unreleased.id, released.id, running.id]);
    assert.deepEqual(p.skipped, [{ jobcardId: unreleased.id, jobcardNumber: unreleased.number, reason: NOT_RELEASED(unreleased.number) }]);
    assert.equal(p.jobcards.some((j) => j.id === unreleased.id), false);
    assert.equal(proposalOf(p, unreleased.op.id), undefined);
    assert.equal(proposalOf(p, released.op.id)?.plannedStart, isoAt(MON, "09:00"), "a released work order is planned (on the slot the unreleased one would have taken)");
    assert.equal(proposalOf(p, running.op.id)?.plannedStart, isoAt(MON, "09:00"), "an in-progress jobcard counts as released");

    // Default mode: the same entry; work with live committed slots is not a candidate, so it is not listed.
    const auto = await preview(undefined);
    assert.deepEqual(skippedOf(auto, unreleased.id), { jobcardId: unreleased.id, jobcardNumber: unreleased.number, reason: NOT_RELEASED(unreleased.number) });
    assert.equal(auto.jobcards.some((j) => j.id === unreleased.id), false);
    assert.equal(auto.jobcards.find((j) => j.id === released.id)?.mode, "REPLAN");
    assert.equal(auto.jobcards.find((j) => j.id === running.id)?.mode, "REPLAN");
    assert.equal(skippedOf(auto, legacy.id), undefined);
    // The planner page marks the candidate that waits for release.
    const candidates = await board();
    assert.equal(candidates.find((c) => c.id === unreleased.id)?.awaitingRelease, true);
    assert.equal(candidates.find((c) => c.id === released.id)?.awaitingRelease, false);
    assert.equal(candidates.find((c) => c.id === running.id)?.awaitingRelease, false);

    // A crafted proposal for the unreleased work order is refused as well; released work commits.
    rejected(await craftedCommit(unreleased.op.id), 409, /not released — release the work order before committing its schedule/);
    const res = ok(await commit(p));
    assert.equal(res.committed, 2);
    assert.equal(await plannedStartOf(released.op.id), isoAt(MON, "09:00"));
    assert.ok((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: running.id } })).scheduleCommittedAt);

    // Once released it is planned like any other work order (after the released one's committed slot).
    await db.prisma.jobcard.update({ where: { id: unreleased.id }, data: { releasedAt: new Date(NOW), releasedById: u.admin.id } });
    const later = await preview([unreleased.id]);
    assert.deepEqual(later.skipped, []);
    assert.equal(proposalOf(later, unreleased.op.id)?.plannedStart, isoAt(MON, "11:00"));
  });

  it("(b) skipped entries follow the row scope; a legacy committed slot keeps its machine and may only be cleared", async () => {
    const bench = await machine();
    const mine = await workOrder(bench, { pe: u.pe.id });
    const foreign = await workOrder(bench);
    const pe = await preview(undefined, u.pe);
    assert.deepEqual(pe.skipped, [{ jobcardId: mine.id, jobcardNumber: mine.number, reason: NOT_RELEASED(mine.number) }], "only jobcards the engineer can see are listed");
    assert.deepEqual(pe.jobcards, []);
    assert.ok(pe.warnings.includes("Nothing to plan: 1 jobcard(s) waiting to be planned are not released — release their work orders first"), JSON.stringify(pe.warnings));
    const admin = await preview(undefined);
    assert.ok(skippedOf(admin, mine.id) && skippedOf(admin, foreign.id), JSON.stringify(admin.skipped));
    // Access is checked before the release rule: a jobcard the engineer may not change is a 403.
    rejected(await craftedCommit(foreign.op.id, u.pe), 403);
    rejected(await craftedCommit(mine.op.id, u.pe), 409, new RegExp(`^Jobcard ${mine.number} is not released`));

    // The legacy schedule (Monday 09:00–11:00): re-planning it is skipped and its slot still holds the machine.
    const next = await workOrder(legacyMachine, { released: true });
    const p = await preview([legacy.id, next.id]);
    assert.deepEqual(p.skipped.map((s) => [s.jobcardId, s.reason]), [[legacy.id, NOT_RELEASED(legacy.number)]]);
    assert.ok(p.bookings.some((b) => b.operationId === legacy.op.id && b.kind === "COMMITTED" && b.start === isoAt(MON, "09:00")), JSON.stringify(p.bookings));
    assert.equal(proposalOf(p, next.op.id)?.plannedStart, isoAt(MON, "11:00"), "released work waits for the committed slot");
    // A manual move is refused; clearing the slot is allowed.
    rejected(await planOp(legacy.op.id, { plannedStart: `${TUE}T09:00` }), 409, new RegExp(`^Jobcard ${legacy.number} is not released — release the work order before planning it`));
    assert.equal(await plannedStartOf(legacy.op.id), isoAt(MON, "09:00"), "the refused move changes nothing");
    const cleared = ok(await planOp(legacy.op.id, { clear: true }));
    assert.equal(cleared.operation.plannedStart, null);
    assert.ok(await db.prisma.auditLog.findFirst({ where: { action: "UNPLAN_OPERATION", entityId: legacy.op.id } }));
    // Committed with an unplanned operation: the default preview would fill it, and skips it instead.
    const auto = await preview(undefined);
    assert.equal(skippedOf(auto, legacy.id)?.reason, NOT_RELEASED(legacy.number));
    assert.equal(auto.jobcards.some((j) => j.id === legacy.id), false);
  });

  it("(c) with releaseRequiresSchedule on as well, unreleased work orders are planned (release needs their dates)", async () => {
    await flags({ requireWorkOrderRelease: true, releaseRequiresSchedule: true });
    const own = await machine();
    const unreleased = await workOrder(own);
    const p = await preview([unreleased.id]);
    assert.deepEqual(p.skipped, []);
    assert.equal(proposalOf(p, unreleased.op.id)?.plannedStart, isoAt(MON, "09:00"));
    const auto = await preview(undefined);
    assert.equal(auto.jobcards.find((j) => j.id === unreleased.id)?.mode, "REPLAN");
    assert.equal(auto.skipped.some((s) => s.reason.includes("not released")), false, JSON.stringify(auto.skipped));
    assert.equal((await board()).find((c) => c.id === unreleased.id)?.awaitingRelease, false);
    ok(await commit(p));
    assert.equal((await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: unreleased.op.id } })).plannedEnd?.toISOString(), isoAt(MON, "11:00"));
    // The manual plan takes unreleased work too: the legacy operation cleared above is planned again.
    const moved = ok(await planOp(legacy.op.id, { plannedStart: `${TUE}T09:00` }));
    assert.equal(moved.operation.plannedStart, isoAt(TUE, "09:00"));
  });

  it("(d) a short open material requirement is a warning on the planned jobcard, not a block", async () => {
    await flags({ requireWorkOrderRelease: false, releaseRequiresSchedule: false, releaseRequiresMaterial: false });
    const line = await machine();
    const short = await workOrder(line, { released: true });
    const covered = await workOrder(line, { released: true });
    const cancelled = await workOrder(line, { released: true });
    const issued = await workOrder(line);
    const retired = (await db.prisma.machine.create({ data: { code: "RG-OLD", name: "Old lathe", status: "RETIRED" } })).id;
    const unplaced = await workOrder(retired, { released: true });
    const mr1 = await requirement(short.id, { shortQty: 4 });
    const mr2 = await requirement(short.id, { shortQty: 1.5, status: "PARTIALLY_ISSUED" });
    await requirement(covered.id, { shortQty: 0 });
    await requirement(cancelled.id, { shortQty: 3, status: "CANCELLED" });
    await requirement(issued.id, { shortQty: 2, status: "ISSUED" });
    await requirement(unplaced.id, { shortQty: 5 });
    const ids = [short.id, covered.id, cancelled.id, issued.id, unplaced.id];
    const text = `${short.number} is short of material (${mr1.number}, ${mr2.number}) — it may not start on its planned slot`;

    const p = await preview(ids);
    assert.deepEqual(p.warnings.filter((w) => w.includes("short of material")), [text]);
    assert.ok(proposalOf(p, short.op.id), "the short jobcard is still planned");
    assert.deepEqual(p.skipped, []);
    for (const j of [covered, cancelled, issued]) assert.ok(proposalOf(p, j.op.id), `${j.number} is planned`);
    assert.equal(p.issues.find((i) => i.operationId === unplaced.op.id)?.status, 422, "a jobcard that could not be placed gets no material warning");

    // Under releaseRequiresMaterial a short release is refused, so the preview does not warn.
    await flags({ releaseRequiresMaterial: true });
    assert.equal((await preview(ids)).warnings.some((w) => w.includes("short of material")), false);
    await flags({ releaseRequiresMaterial: false });

    // Under the release gate: the unreleased one is skipped, the released short one is planned with the warning and commits.
    await flags({ requireWorkOrderRelease: true });
    const gated = await preview([short.id, issued.id]);
    assert.deepEqual(gated.skipped.map((s) => s.jobcardId), [issued.id]);
    assert.ok(gated.warnings.includes(text), JSON.stringify(gated.warnings));
    const res = ok(await commit(gated));
    assert.equal(res.committed, 1);
    assert.equal(await plannedStartOf(short.op.id), isoAt(MON, "09:00"));
    await flags({ requireWorkOrderRelease: false });
  });
});
