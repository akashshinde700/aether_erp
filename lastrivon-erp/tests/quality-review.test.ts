import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { MAX_PARAMETERS, MAX_SAMPLES, specText, type ParamSpec } from "../src/lib/qualityTemplates";
import { CELL_CHECK_BASE, CELL_INPUT_BASE, CELL_VIEW_BASE, cellTone, checkTone, type CellState } from "../src/components/quality/gridTone";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Regression tests for the review of the quality templates / measured inspection / NCR module:
 * vendor work-order GRN checks were unreachable (422), the inspected item of a multi-item source was
 * forgotten, decided inspections were re-judged against later template revisions, grid saves could
 * overwrite someone else's readings, parameter types could change under recorded readings, override
 * notes were dated in UTC, NCR cost impact was not rounded, and the grid's NG colours never showed.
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
  assert.ok(result.body?.error, "error message expected");
  if (pattern) assert.match(String(result.body.error), pattern);
}

/* ═════════════ pure helpers ═════════════ */

describe("measurement grid cell colours", () => {
  // Non-variant colour utilities of one property; variants (focus:, placeholder:) do not compete.
  const colours = (classes: string, prefix: "bg" | "text" | "ring") => classes.split(/\s+/).filter(Boolean)
    .filter((c) => !c.includes(":"))
    .filter((c) => new RegExp(`^${prefix}-(white|black|transparent|[a-z]+-\\d{2,3}(/\\d+)?)!?$`).test(c));
  const states: CellState[] = [];
  for (const ng of [false, true]) for (const invalid of [false, true]) for (const missing of [false, true]) for (const okState of [false, true]) {
    states.push({ ng, invalid, missing, ok: okState });
  }

  it("keeps colours out of the layout classes, so the tone is the only colour on a cell", () => {
    for (const base of [CELL_INPUT_BASE, CELL_VIEW_BASE, CELL_CHECK_BASE]) {
      for (const prefix of ["bg", "text", "ring"] as const) assert.deepEqual(colours(base, prefix), [], `${prefix} colour in "${base}"`);
    }
  });

  it("gives every cell state exactly one background, text and ring colour", () => {
    for (const s of states) {
      const classes = `${CELL_INPUT_BASE} ${cellTone(s)}`;
      for (const prefix of ["bg", "text", "ring"] as const) assert.equal(colours(classes, prefix).length, 1, `${prefix} for ${JSON.stringify(s)}: ${classes}`);
    }
    for (const pf of [true, false, null]) for (const missing of [false, true]) {
      const classes = `${CELL_CHECK_BASE} ${checkTone(pf, missing)}`;
      for (const prefix of ["bg", "text", "ring"] as const) assert.equal(colours(classes, prefix).length, 1, `${prefix} for ${pf}/${missing}`);
    }
  });

  it("shows NG readings in red, ahead of invalid / missing / OK", () => {
    const ng = cellTone({ ng: true, invalid: false, missing: true, ok: false }).split(" ");
    for (const c of ["bg-rose-50", "text-rose-700", "ring-rose-400"]) assert.ok(ng.includes(c), c);
    assert.ok(cellTone({ ng: false, invalid: true, missing: true, ok: false }).includes("ring-amber-400"));
    assert.ok(checkTone(false, false).includes("ring-rose-400"));
    assert.ok(checkTone(true, true).includes("ring-emerald-200"));
  });
});

/* ═════════════ database ═════════════ */

describe("quality inspection review fixes (database)", () => {
  let db: TestDb;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let api: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ext: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let createDoc: any;
  const users: Record<string, SessionUser> = {};
  const ids: Record<string, number> = {};
  const date = new Date("2026-12-20T09:00:00.000Z");

  const asUser = (row: { id: number; email: string; name: string; role: string }): SessionUser => ({
    id: row.id, email: row.email, name: row.name, role: row.role as SessionUser["role"], departmentId: null,
  });
  const auditActions = async (entity: string, entityId: number) =>
    (await db.prisma.auditLog.findMany({ where: { entity, entityId }, orderBy: { id: "asc" } })).map((a) => a.action);
  const template = async (id: number) => ok(await call(api.getTemplate(id)));
  const post = (segments: (string | number)[], body: Record<string, unknown>, user: SessionUser) =>
    call(ext.post({} as NextRequest, segments.map(String), body, user));
  const get = (segments: (string | number)[], user: SessionUser) =>
    call(ext.get(new NextRequest(`http://localhost/api/${segments.join("/")}`), segments.map(String), user));
  /** Readings by parameter name: numbers for numeric parameters, booleans for checks. */
  const readings = (params: Json[], cells: Record<string, unknown[]>) => {
    const out: Json[] = [];
    for (const p of params) (cells[p.name] ?? []).forEach((v, i) => {
      if (v === undefined || v === null) return;
      out.push(p.kind === "NUMERIC" ? { parameterId: p.id, sampleNo: i + 1, value: v } : { parameterId: p.id, sampleNo: i + 1, passFail: v });
    });
    return out;
  };
  const flangeFinal = (over: Record<string, unknown> = {}) => ({
    code: "QT-R-FIN", name: "Flange final", stage: "FINAL", itemId: ids.flange, samplingMethod: "FIXED", sampleSize: 2,
    parameters: [
      { name: "Bore", kind: "NUMERIC", unit: "mm", nominal: 50, minValue: 49.9, maxValue: 50.1, isCritical: true },
      { name: "Burrs", kind: "VISUAL", expectedText: "No burrs" },
    ],
    ...over,
  });

  before(async () => {
    db = await setupPrismaTestDb();
    const { prisma } = db;
    api = await import("../src/server/api/qualityTemplates");
    ext = (await import("../src/server/api/ext/qualityTemplates")).qualityTemplatesExt;
    createDoc = (await import("../src/server/api/documents")).createDoc;

    for (const [key, role] of [["admin", "ADMIN"], ["manager", "MANAGER"], ["staff", "STAFF"], ["op", "OPERATOR"], ["op2", "OPERATOR"]] as const) {
      users[key] = asUser(await prisma.user.create({ data: { email: `qr-${key}@test.example`, name: `QR ${key}`, role, passwordHash: "unused" } }));
    }
    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    const bar = await prisma.itemCategory.create({ data: { name: "Bar stock" } });
    const finished = await prisma.itemCategory.create({ data: { name: "Finished" } });
    ids.rb40 = (await prisma.item.create({ data: { code: "RB-40-R", name: "Round bar 40", categoryId: bar.id, uomId: nos.id } })).id;
    ids.rb20 = (await prisma.item.create({ data: { code: "RB-20-R", name: "Round bar 20", categoryId: bar.id, uomId: nos.id } })).id;
    ids.flange = (await prisma.item.create({ data: { code: "FL-50-R", name: "Flange 50", categoryId: finished.id, type: "FINISHED", uomId: nos.id } })).id;
    ids.supplier = (await prisma.party.create({ data: { code: "S-QR01", name: "Review Platers", type: "SUPPLIER" } })).id;
    ids.customer = (await prisma.party.create({ data: { code: "C-QR01", name: "Review Pumps", type: "CUSTOMER" } })).id;
    ids.jc = (await prisma.jobcard.create({
      data: {
        number: "JC-QR-1", date, partyId: ids.customer, itemId: ids.flange, itemDescription: "Flange 50", qtyOrdered: 120, qtyProduced: 100,
        status: "IN_PROGRESS", assignedOperatorId: users.op.id,
      },
    })).id;
    const vwo = await prisma.vendorWorkOrder.create({ data: { number: "VWO-QR-1", date, partyId: ids.supplier, jobcardId: ids.jc } });
    ids.grnVwo = (await prisma.gRN.create({
      data: { number: "GRN-QR-VWO", date, partyId: ids.supplier, vendorWorkOrderId: vwo.id, lines: { create: [{ itemId: ids.flange, qty: 20 }] } },
    })).id;
    ids.grnMulti = (await prisma.gRN.create({
      data: { number: "GRN-QR-MULTI", date, partyId: ids.supplier, lines: { create: [{ itemId: ids.rb40, qty: 10 }, { itemId: ids.rb20, qty: 25 }] } },
    })).id;

    const { admin } = users;
    ids.tGen = ok(await call(api.createTemplate({
      code: "QT-R-GEN", name: "General incoming", stage: "INCOMING", samplingMethod: "FIXED", sampleSize: 2,
      parameters: [{ name: "Packing and tags", kind: "PASS_FAIL" }],
    }, admin))).id;
    ids.tPlating = ok(await call(api.createTemplate({
      code: "QT-R-PLATE", name: "Plated flange incoming", stage: "INCOMING", itemId: ids.flange, samplingMethod: "FIXED", sampleSize: 2,
      parameters: [
        { name: "Bore", kind: "NUMERIC", unit: "mm", nominal: 50, minValue: 49.9, maxValue: 50.1, isCritical: true },
        { name: "Coating", kind: "VISUAL", expectedText: "Even, no peel" },
      ],
    }, admin))).id;
    ids.tFin = ok(await call(api.createTemplate(flangeFinal(), admin))).id;
  });

  after(async () => {
    await db?.cleanup();
  });

  /* Pure helpers of the server module: it must only be imported after the test database is set up
     (src/lib/db binds its client on first import). */
  const at = (iso: string) => new Date(iso);

  it("reads the item, the planned revision and the recorded decision back from the audit rows", () => {
    const trail = api.parseQcTrail([
      { id: 3, action: "MEASURE 10 readings", createdAt: at("2026-12-20T10:00:00Z"), userEmail: "a@x" },
      { id: 1, action: "CREATE · template QT-A r3 · n=5 · item RB-20 (#12)", createdAt: at("2026-12-20T09:00:00Z"), userEmail: "a@x" },
      { id: 4, action: "RESULT_OVERRIDE FAIL→PASS: Concession CN-12 · signed", createdAt: at("2026-12-20T11:00:00Z"), userEmail: "qa@x" },
    ]);
    assert.equal(trail.itemId, 12);
    assert.equal(trail.plannedRevision, 3);
    assert.deepEqual(
      { auto: trail.decision.autoResult, result: trail.decision.result, overridden: trail.decision.overridden, reason: trail.decision.reason, by: trail.decision.by, id: trail.decision.auditId },
      { auto: "FAIL", result: "PASS", overridden: true, reason: "Concession CN-12 · signed", by: "qa@x", id: 4 },
    );
    const replanned = api.parseQcTrail([
      { id: 1, action: "CREATE", createdAt: at("2026-12-20T09:00:00Z") },
      { id: 2, action: "TEMPLATE QT-B r1 · n=2 · item FL-50 (#7) · 4 readings reset", createdAt: at("2026-12-20T09:30:00Z") },
      { id: 5, action: "TEMPLATE QT-C r2 · n=3", createdAt: at("2026-12-20T09:40:00Z") },
      { id: 6, action: "RESULT FAIL (auto)", createdAt: at("2026-12-20T12:00:00Z") },
    ]);
    assert.equal(replanned.itemId, null, "the latest plan wins, and it named no item");
    assert.equal(replanned.plannedRevision, 2);
    assert.equal(replanned.decision.autoResult, "FAIL");
    assert.equal(replanned.decision.overridden, false);
    assert.equal(api.parseQcTrail([{ action: "RESULT PASS", createdAt: at("2026-12-20T12:00:00Z") }]).decision, null, "legacy free-form results are not template decisions");
  });

  it("dates an override note on the business (IST) day", () => {
    const note = api.overrideNote("FAIL", "PASS", at("2026-12-20T20:00:00.000Z"), "QA lead", "Concession CN-12");
    assert.equal(note, "Result overridden from FAIL to PASS by 2026-12-21 QA lead: Concession CN-12");
    assert.match(api.overrideNote("INCOMPLETE", "FAIL", at("2026-12-21T05:00:00.000Z"), "QA", "Broken gauge"), /\(readings incomplete\) to FAIL by 2026-12-21 QA/);
  });

  it("shows the limits a reading was judged against when the template has moved on", () => {
    const bore: ParamSpec = { id: 1, name: "Bore", kind: "NUMERIC", unit: "mm", nominal: 50, minValue: 49.95, maxValue: 50.05, isCritical: true, isRequired: true };
    const finish: ParamSpec = { id: 2, name: "Finish", kind: "VISUAL", isCritical: false, isRequired: true };
    const [asJudged, same] = api.paramsAsJudged([bore, finish], [
      { parameterId: 1, minValue: 49.9, maxValue: 50.1 }, { parameterId: 1, minValue: 49.9, maxValue: 50.1 },
      { parameterId: 2, minValue: null, maxValue: null },
    ]);
    assert.equal(specText(asJudged), "50 ± 0.1 mm");
    assert.equal(same, finish);
    const [shifted] = api.paramsAsJudged([bore], [{ parameterId: 1, minValue: 50.1, maxValue: 50.3 }]);
    assert.equal(shifted.nominal, null, "a nominal outside the old limits is dropped instead of printing a negative tolerance");
    const [untouched] = api.paramsAsJudged([bore], [{ parameterId: 1, minValue: 49.95, maxValue: 50.05 }]);
    assert.equal(untouched, bore);
  });

  it("opens, measures, decides and raises NCRs on checks of vendor work-order GRNs", async () => {
    const { admin, staff, op, op2 } = users;
    const started = ok(await call(api.startInspection({ grnId: ids.grnVwo }, staff)));
    assert.equal(started.templateId, ids.tPlating);
    const qc = await db.prisma.qualityCheck.findUniqueOrThrow({ where: { id: started.id } });
    assert.deepEqual([qc.refType, qc.grnId, qc.jobcardId], ["GRN", ids.grnVwo, ids.jc], "the GRN check also stores the work order's jobcard");

    assert.equal(await api.qcAccessError(admin, qc), null);
    assert.equal((await api.qcAccessError(op2, qc))?.status, 403, "the GRN's jobcard still scopes operators");
    const view = ok(await get(["quality", qc.id, "inspection"], admin));
    assert.equal(view.item.id, ids.flange);
    assert.equal(view.source.jobcardNumber, "JC-QR-1");

    const params = (await template(ids.tPlating)).parameters;
    const cells = readings(params, { Bore: [50.3, 50.0], Coating: [true, true] });
    rejected(await post(["quality", qc.id, "measurements"], { measurements: cells }, op2), 403);
    const saved = ok(await post(["quality", qc.id, "measurements"], { measurements: cells }, op));
    assert.equal(saved.evaluation.autoResult, "FAIL");
    const done = ok(await post(["quality", qc.id, "evaluate"], {}, op));
    assert.equal(done.result, "FAIL");

    const ncr = ok(await call(api.createNcr({ checkId: qc.id, description: "Bore oversize after plating" }, staff)));
    const row = await db.prisma.qualityNcr.findUniqueOrThrow({ where: { id: ncr.id } });
    assert.deepEqual([row.itemId, row.partyId, row.jobcardId, Number(row.qty), row.source], [ids.flange, ids.supplier, ids.jc, 20, "INCOMING"]);
  });

  it("remembers the inspected item of a multi-item GRN", async () => {
    const { staff } = users;
    const started = ok(await call(api.startInspection({ grnId: ids.grnMulti, itemId: ids.rb20 }, staff)));
    assert.equal(started.templateId, ids.tGen, "only the general incoming template applies to RB-20");
    assert.match((await auditActions("QualityCheck", started.id))[0], new RegExp(` · item RB-20-R \\(#${ids.rb20}\\)$`));
    const view = await api.inspectionView(started.id, staff);
    assert.equal(view.item?.id, ids.rb20, "a general template cannot tell the item; the audit trail does");
    assert.equal(api.ncrPrefillFromView(view).itemId, ids.rb20);

    // Applying a template to a free-form check follows the same item rules as starting one.
    const free = ok(await call(createDoc("quality", { date, refType: "GRN", grnId: ids.grnMulti, lines: [] }, staff)));
    rejected(await post(["quality", free.id, "template"], { templateId: ids.tGen, inspectedQty: 5 }, staff), 422, /pick the item/);
    const applied = ok(await post(["quality", free.id, "template"], { templateId: ids.tGen, itemId: ids.rb40 }, staff));
    assert.equal(applied.sampleSize, 2);
    const freeView = await api.inspectionView(free.id, staff);
    assert.equal(freeView.item?.id, ids.rb40);
    assert.equal(freeView.qc.inspectedQty, 10, "the lot defaults to the picked item's received quantity");

    // Re-planning onto the other item of the GRN: readings taken on RB-40 do not carry over to RB-20.
    const packing = (await template(ids.tGen)).parameters;
    ok(await post(["quality", free.id, "measurements"], { measurements: readings(packing, { "Packing and tags": [true, true] }) }, staff));
    rejected(await post(["quality", free.id, "template"], { templateId: ids.tGen, itemId: ids.rb20, inspectedQty: 25 }, staff), 409, /2 readings already recorded would be discarded/);
    ok(await post(["quality", free.id, "template"], { templateId: ids.tGen, itemId: ids.rb40, inspectedQty: 10 }, staff));
    assert.equal(await db.prisma.qualityMeasurement.count({ where: { checkId: free.id } }), 2, "same item and template keep their readings");
    ok(await post(["quality", free.id, "template"], { templateId: ids.tGen, itemId: ids.rb20, inspectedQty: 25, reset: true }, staff));
    assert.equal(await db.prisma.qualityMeasurement.count({ where: { checkId: free.id } }), 0);
    assert.equal((await api.inspectionView(free.id, staff)).item?.id, ids.rb20);
  });

  it("refuses to change the type of a parameter that already has readings", async () => {
    const { admin } = users;
    const plating = await template(ids.tPlating);
    rejected(await call(api.updateTemplate(ids.tPlating, {
      ...plating, parameters: plating.parameters.map((p: Json) => (p.name === "Bore" ? { ...p, kind: "PASS_FAIL", isCritical: false } : p)),
    }, admin)), 409, /"Bore" already has readings on past inspections, so its type cannot be changed/);
    assert.equal((await template(ids.tPlating)).revision, plating.revision, "nothing saved");

    const fin = await template(ids.tFin);
    const retyped = ok(await call(api.updateTemplate(ids.tFin, {
      ...fin, parameters: fin.parameters.map((p: Json) => (p.name === "Burrs" ? { ...p, kind: "PASS_FAIL" } : p)),
    }, admin)));
    assert.equal(retyped.revision, fin.revision + 1, "a parameter without readings may change type");
    const back = await template(ids.tFin);
    ok(await call(api.updateTemplate(ids.tFin, { ...back, parameters: back.parameters.map((p: Json) => (p.name === "Burrs" ? { ...p, kind: "VISUAL" } : p)) }, admin)));
    const now = await template(ids.tFin);
    ok(await call(api.updateTemplate(ids.tFin, { ...now, parameters: [...now.parameters].reverse().map((p: Json, i: number) => ({ ...p, sequence: (i + 1) * 10 })) }, admin)));
    assert.match((await auditActions("QualityTemplate", ids.tFin)).at(-1)!, /: parameters reordered$/);
  });

  it("shows a decided inspection as it was judged, not as later template revisions would judge it", async () => {
    const { admin, staff } = users;
    const t1 = ok(await call(api.createTemplate(flangeFinal({ code: "QT-R-FIN2", name: "Flange final (revisions)" }), admin)));
    const tId = t1.id;
    const params = (await template(tId)).parameters;
    const bore = params.find((p: Json) => p.name === "Bore");
    const revise = async (patch: (p: Json) => Json) => {
      const t = await template(tId);
      return ok(await call(api.updateTemplate(tId, { ...t, parameters: t.parameters.map((p: Json) => (p.name === "Bore" ? patch(p) : p)) }, admin)));
    };

    // r1: 50.08 is inside 49.9–50.1 → PASS. Then r2 tightens the bore to ±0.05.
    const a = ok(await call(api.startInspection({ jobcardId: ids.jc, stage: "FINAL", templateId: tId, inspectedQty: 10 }, staff)));
    ok(await post(["quality", a.id, "evaluate"], { measurements: readings(params, { Bore: [50.08, 50.0], Burrs: [true, true] }) }, staff));
    assert.equal((await revise((p) => ({ ...p, minValue: 49.95, maxValue: 50.05 }))).revision, 2);
    const viewA = await api.inspectionView(a.id, staff);
    const boreA = viewA.parameters.find((p: Json) => p.id === bore.id);
    assert.deepEqual([boreA.minValue, boreA.maxValue, specText(boreA)], [49.9, 50.1, "50 ± 0.1 mm"]);
    assert.equal(viewA.measurements.find((m: Json) => m.parameterId === bore.id && m.sampleNo === 1).result, "OK");
    assert.equal(viewA.evaluation.autoResult, "PASS");
    assert.deepEqual([viewA.decision.autoResult, viewA.decision.overridden], ["PASS", false]);
    assert.deepEqual([viewA.decidedRevision, viewA.template.revision], [1, 2]);

    // Planned at r2, revised to r3 before the decision, decided with an override, then r4 widens the bore.
    const b = ok(await call(api.startInspection({ jobcardId: ids.jc, stage: "FINAL", templateId: tId, inspectedQty: 10 }, staff)));
    const cells = readings(params, { Bore: [50.2, 50.0], Burrs: [true, true] });
    ok(await post(["quality", b.id, "measurements"], { measurements: cells }, staff));
    const t3 = await template(tId);
    ok(await call(api.updateTemplate(tId, { ...t3, instructions: "Measure bore at 3 positions" }, admin)));
    const done = ok(await post(["quality", b.id, "evaluate"], { measurements: cells, result: "PASS", overrideReason: "Customer concession CN-7 accepted" }, staff));
    assert.deepEqual([done.autoResult, done.result, done.overridden], ["FAIL", "PASS", true]);
    await revise((p) => ({ ...p, minValue: 49.5, maxValue: 50.5 }));
    const viewB = await api.inspectionView(b.id, staff);
    assert.deepEqual(
      [viewB.decision.autoResult, viewB.decision.result, viewB.decision.overridden, viewB.decision.reason],
      ["FAIL", "PASS", true, "Customer concession CN-7 accepted"],
    );
    assert.deepEqual([viewB.decidedRevision, viewB.template.revision], [3, 4]);
    const boreB = viewB.parameters.find((p: Json) => p.id === bore.id);
    assert.deepEqual([boreB.minValue, boreB.maxValue], [49.95, 50.05], "limits in force at the decision");
    assert.equal(viewB.measurements.find((m: Json) => m.parameterId === bore.id && m.sampleNo === 1).result, "NG");

    // A pending inspection still shows (and judges against) the current revision.
    const c = ok(await call(api.startInspection({ jobcardId: ids.jc, stage: "FINAL", templateId: tId, inspectedQty: 10 }, staff)));
    ok(await post(["quality", c.id, "measurements"], { measurements: cells }, staff));
    const viewC = await api.inspectionView(c.id, staff);
    assert.deepEqual([viewC.parameters.find((p: Json) => p.id === bore.id).maxValue, viewC.decision, viewC.decidedRevision], [50.5, null, null]);
  });

  it("refuses a grid save over readings someone else saved in the meantime", async () => {
    const { staff, op } = users;
    const params = (await template(ids.tFin)).parameters;
    const qc = ok(await call(api.startInspection({ jobcardId: ids.jc, stage: "FINAL", templateId: ids.tFin, inspectedQty: 10 }, staff)));
    const v0 = (await api.inspectionView(qc.id, staff)).readingsVersion;
    assert.equal(v0, "0.0");
    const first = ok(await post(["quality", qc.id, "measurements"], { measurements: readings(params, { Bore: [50.0] }), baseVersion: v0 }, op));
    assert.notEqual(first.readingsVersion, v0);
    assert.equal((await api.inspectionView(qc.id, staff)).readingsVersion, first.readingsVersion);
    rejected(await post(["quality", qc.id, "measurements"], { measurements: readings(params, { Burrs: [true] }), baseVersion: v0 }, staff), 409,
      /Someone else saved readings/);
    assert.equal(await db.prisma.qualityMeasurement.count({ where: { checkId: qc.id } }), 1, "the operator's reading survived");
    const second = ok(await post(["quality", qc.id, "measurements"], { measurements: readings(params, { Bore: [50.0, 50.02], Burrs: [true, true] }), baseVersion: first.readingsVersion }, staff));
    rejected(await post(["quality", qc.id, "evaluate"], { baseVersion: first.readingsVersion }, staff), 409, /Someone else saved readings/);
    const unversioned = ok(await post(["quality", qc.id, "measurements"], { measurements: readings(params, { Bore: [50.0, 50.01], Burrs: [true, true] }) }, staff));
    assert.notEqual(unversioned.readingsVersion, second.readingsVersion, "saves without a version still work (API clients)");
    const done = ok(await post(["quality", qc.id, "evaluate"], { baseVersion: unversioned.readingsVersion }, staff));
    assert.equal(done.result, "PASS");
  });

  it("accepts a full grid of the largest size a template allows", async () => {
    const { admin, staff } = users;
    assert.ok(MAX_SAMPLES * MAX_PARAMETERS > 10_000);
    const width = 21;
    const n = 480;
    const t = ok(await call(api.createTemplate({
      code: "QT-R-WIDE", name: "Wide record sheet", stage: "IN_PROCESS", samplingMethod: "FIXED", sampleSize: n,
      parameters: Array.from({ length: width }, (_, i) => ({ name: `Dimension ${i + 1}`, kind: "NUMERIC", unit: "mm" })),
    }, admin)));
    const qc = ok(await call(api.startInspection({ jobcardId: ids.jc, templateId: t.id, inspectedQty: 1000 }, staff)));
    assert.equal(qc.sampleSize, n);
    const params = (await template(t.id)).parameters;
    const grid: Json[] = [];
    for (const p of params) for (let s = 1; s <= n; s++) grid.push({ parameterId: p.id, sampleNo: s, value: 10 + s / 1000 });
    assert.equal(grid.length, width * n);
    const saved = ok(await post(["quality", qc.id, "measurements"], { measurements: grid }, staff));
    assert.equal(saved.saved, width * n);
    assert.equal(saved.evaluation.autoResult, "PASS");
  });

  it("stores NCR cost impact to the paisa", async () => {
    const { staff } = users;
    const created = ok(await call(api.createNcr({ jobcardId: ids.jc, description: "Scrapped flanges", costImpact: 1234.567 }, staff)));
    const cost = async () => Number((await db.prisma.qualityNcr.findUniqueOrThrow({ where: { id: created.id } })).costImpact);
    assert.equal(await cost(), 1234.57);
    ok(await call(api.updateNcr(created.id, { costImpact: "0.123" }, staff)));
    assert.equal(await cost(), 0.12);
    ok(await call(api.ncrAction(created.id, "close", {
      disposition: "SCRAP", rootCause: "Worn facing tool", correctiveAction: "Tool change every 200 pieces", costImpact: 99.999,
    }, staff)));
    assert.equal(await cost(), 100);
  });
});
