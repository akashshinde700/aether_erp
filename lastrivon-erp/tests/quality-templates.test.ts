import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import {
  aqlCodeLetter, aqlPlan, evaluateReadings, judgeReading, ncrCloseBlockers, parseAql, rankTemplates, readingSummary, samplingPlan,
  specText, stageForSource, type ParamSpec,
} from "../src/lib/qualityTemplates";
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

/* ═════════════ pure rules (no database) ═════════════ */

describe("AQL level II table lookup", () => {
  it("picks the code letter by lot size", () => {
    assert.equal(aqlCodeLetter(1), "A");
    assert.equal(aqlCodeLetter(8), "A");
    assert.equal(aqlCodeLetter(9), "B");
    assert.equal(aqlCodeLetter(40), "D");
    assert.equal(aqlCodeLetter(500), "H");
    assert.equal(aqlCodeLetter(501), "J");
    assert.equal(aqlCodeLetter(10000), "L");
    assert.equal(aqlCodeLetter(600000), "Q");
  });

  it("returns n / Ac / Re from Table II-A and follows the arrows", () => {
    const h = aqlPlan(500, "2.5");
    assert.deepEqual([h.codeLetter, h.planLetter, h.sampleSize, h.ac, h.re, h.fullInspection], ["H", "H", 50, 3, 4, false]);
    const j1 = aqlPlan(1000, "1.0");
    assert.deepEqual([j1.codeLetter, j1.sampleSize, j1.ac, j1.re], ["J", 80, 2, 3]);
    const j4 = aqlPlan(1000, "4.0");
    assert.deepEqual([j4.sampleSize, j4.ac], [80, 7]);
    assert.equal(aqlPlan(3000, "1.0").ac, 3);
    // D at AQL 2.5 is an up arrow: use plan C (n = 5, Ac 0).
    const d = aqlPlan(40, "2.5");
    assert.deepEqual([d.codeLetter, d.planLetter, d.sampleSize, d.ac], ["D", "C", 5, 0]);
    // E at AQL 2.5 is a down arrow: use plan F (n = 20, Ac 1).
    const e = aqlPlan(60, "2.5");
    assert.deepEqual([e.codeLetter, e.planLetter, e.sampleSize, e.ac], ["E", "F", 20, 1]);
    // N at AQL 4.0 points up to M (n = 315, Ac 21).
    const n = aqlPlan(100000, "4.0");
    assert.deepEqual([n.codeLetter, n.planLetter, n.sampleSize, n.ac], ["N", "M", 315, 21]);
  });

  it("inspects the whole lot when the plan sample is not smaller than the lot", () => {
    const small = aqlPlan(10, "1.0");
    assert.equal(small.planLetter, "E");
    assert.equal(small.tableSampleSize, 13);
    assert.equal(small.sampleSize, 10);
    assert.equal(small.fullInspection, true);
    assert.equal(small.ac, 0);
    assert.equal(aqlPlan(1, "2.5").sampleSize, 1);
  });

  it("parses AQL notations and rejects unsupported values", () => {
    assert.equal(parseAql("II/2.5"), "2.5");
    assert.equal(parseAql("II / 2.5 %"), "2.5");
    assert.equal(parseAql(4), "4.0");
    assert.equal(parseAql("1"), "1.0");
    assert.equal(parseAql("6.5"), null);
    assert.equal(parseAql("abc"), null);
    assert.equal(parseAql(null), null);
  });

  it("sizes fixed, percent, 100% and AQL samples from the lot", () => {
    const fixed = samplingPlan({ samplingMethod: "FIXED", sampleSize: 5 }, 3);
    assert.ok(fixed.ok && fixed.plan.sampleSize === 3 && fixed.plan.fullInspection && fixed.plan.acceptanceNumber === 0);
    const pct = samplingPlan({ samplingMethod: "PERCENT", samplePercent: 10 }, 42);
    assert.ok(pct.ok && pct.plan.sampleSize === 5);
    const full = samplingPlan({ samplingMethod: "FULL" }, 12.4);
    assert.ok(full.ok && full.plan.sampleSize === 13 && !full.plan.adjustable);
    const aql = samplingPlan({ samplingMethod: "AQL", aqlLevel: "II/2.5" }, 100);
    assert.ok(aql.ok && aql.plan.sampleSize === 20 && aql.plan.acceptanceNumber === 1 && aql.plan.codeLetter === "F");
    const noLot = samplingPlan({ samplingMethod: "AQL", aqlLevel: "II/2.5" }, null);
    assert.ok(!noLot.ok && /lot quantity/.test(noLot.error));
    const tooBig = samplingPlan({ samplingMethod: "FULL" }, 600);
    assert.ok(!tooBig.ok && /more than the 500/.test(tooBig.error));
  });
});

describe("reading judgement and the automatic result", () => {
  const dia: ParamSpec = { id: 1, name: "Diameter", kind: "NUMERIC", unit: "mm", nominal: 40, minValue: 39.5, maxValue: 40.5, isCritical: true, isRequired: true, sequence: 10 };
  const flat: ParamSpec = { id: 2, name: "Flatness", kind: "NUMERIC", unit: "mm", maxValue: 0.2, isCritical: false, isRequired: true, sequence: 20 };
  const vis: ParamSpec = { id: 3, name: "Surface", kind: "VISUAL", isCritical: false, isRequired: true, sequence: 30 };
  const heat: ParamSpec = { id: 4, name: "Heat no.", kind: "TEXT", expectedText: "H-2291", isCritical: false, isRequired: false, sequence: 40 };
  const params = [dia, flat, vis, heat];
  const all = (n: number, ng: { p: number; s: number }[] = [], skip: { p: number; s: number }[] = []) => {
    const out: { parameterId: number; sampleNo: number; result: "OK" | "NG" }[] = [];
    for (const p of params) for (let s = 1; s <= n; s++) {
      if (skip.some((x) => x.p === p.id && x.s === s)) continue;
      out.push({ parameterId: p.id, sampleNo: s, result: ng.some((x) => x.p === p.id && x.s === s) ? "NG" : "OK" });
    }
    return out;
  };

  it("judges readings by kind with inclusive limits", () => {
    assert.equal(judgeReading(dia, { value: 39.5 }), "OK");
    assert.equal(judgeReading(dia, { value: 40.5 }), "OK");
    assert.equal(judgeReading(dia, { value: 40.51 }), "NG");
    assert.equal(judgeReading(dia, { value: null }), null);
    assert.equal(judgeReading(flat, { value: 0.25 }), "NG");
    assert.equal(judgeReading(vis, { passFail: false }), "NG");
    assert.equal(judgeReading(vis, {}), null);
    assert.equal(judgeReading(heat, { text: " h-2291 " }), "OK");
    assert.equal(judgeReading(heat, { text: "H-1000" }), "NG");
    assert.equal(specText(dia), "40 ± 0.5 mm");
    assert.equal(specText(flat), "≤ 0.2 mm");
    assert.equal(readingSummary(dia, [{ sampleNo: 1, numericValue: 40.1, result: "OK" }, { sampleNo: 2, numericValue: 41, result: "NG" }]), "40.1, 41 mm · 1 NG");
  });

  it("fails on any critical NG, even with readings missing", () => {
    const ev = evaluateReadings(params, all(5, [{ p: 1, s: 3 }], [{ p: 2, s: 5 }]), 5, 1);
    assert.equal(ev.autoResult, "FAIL");
    assert.deepEqual(ev.criticalNg.map((c) => c.sampleNo), [3]);
    assert.equal(ev.complete, false);
  });

  it("compares non-critical NG readings with the acceptance number", () => {
    assert.equal(evaluateReadings(params, all(5, [{ p: 2, s: 1 }]), 5, 1).autoResult, "PASS");
    const over = evaluateReadings(params, all(5, [{ p: 2, s: 1 }, { p: 3, s: 2 }]), 5, 1);
    assert.equal(over.autoResult, "FAIL");
    assert.equal(over.nonCriticalNg, 2);
    assert.equal(evaluateReadings(params, all(5, [{ p: 2, s: 1 }]), 5, 0).autoResult, "FAIL");
  });

  it("stays incomplete while required readings are missing; optional ones may be blank", () => {
    const missing = evaluateReadings(params, all(3, [], [{ p: 3, s: 2 }]), 3, 0);
    assert.equal(missing.autoResult, "INCOMPLETE");
    assert.deepEqual(missing.missing, [{ parameterId: 3, name: "Surface", sampleNo: 2 }]);
    assert.equal(evaluateReadings(params, all(3, [], [{ p: 4, s: 1 }, { p: 4, s: 2 }]), 3, 0).autoResult, "PASS");
  });

  it("NCR close needs a disposition, the root cause and the corrective action", () => {
    assert.deepEqual(ncrCloseBlockers({}), ["a disposition", "the root cause", "the corrective action"]);
    assert.deepEqual(ncrCloseBlockers({ disposition: "SCRAP", rootCause: "Tool wear", correctiveAction: " " }), ["the corrective action"]);
  });
});

describe("template matching order", () => {
  const t = (id: number, over: Partial<{ stage: string; itemId: number | null; categoryId: number | null; processId: number | null; isActive: boolean; updatedAt: string }>) => ({
    id, stage: "INCOMING", itemId: null, categoryId: null, processId: null, isActive: true, updatedAt: "2026-12-01T00:00:00Z", ...over,
  });
  const templates = [
    t(1, {}),
    t(2, { categoryId: 7 }),
    t(3, { itemId: 70 }),
    t(4, { itemId: 71 }),
    t(5, { stage: "IN_PROCESS", processId: 9 }),
    t(6, { stage: "IN_PROCESS" }),
    t(7, { itemId: 70, isActive: false, updatedAt: "2026-12-20T00:00:00Z" }),
    t(8, { updatedAt: "2026-12-10T00:00:00Z" }),
  ];

  it("ranks item > process > category > stage default and skips inactive or out-of-scope templates", () => {
    const forItem = rankTemplates(templates, { stage: "INCOMING", itemId: 70, categoryId: 7 });
    assert.deepEqual(forItem.map((m) => m.template.id), [3, 2, 8, 1]);
    assert.deepEqual(forItem.map((m) => m.matchedBy), ["item", "category", "stage", "stage"]);
    assert.deepEqual(rankTemplates(templates, { stage: "INCOMING", itemId: 72, categoryId: 7 }).map((m) => m.template.id), [2, 8, 1]);
    assert.deepEqual(rankTemplates(templates, { stage: "INCOMING", itemId: 72, categoryId: 99 }).map((m) => m.template.id), [8, 1]);
    const inProcess = rankTemplates(templates, { stage: "IN_PROCESS", processId: 9 });
    assert.deepEqual(inProcess.map((m) => [m.template.id, m.matchedBy]), [[5, "process"], [6, "stage"]]);
    assert.equal(stageForSource("GRN"), "INCOMING");
    assert.equal(stageForSource("JOBCARD", "IN_PROGRESS"), "IN_PROCESS");
    assert.equal(stageForSource("JOBCARD", "COMPLETED"), "FINAL");
  });
});

/* ═════════════ server flows on a migrated SQLite database ═════════════ */

describe("quality templates, inspections and NCRs (database)", () => {
  let db: TestDb;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let api: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ext: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let createDoc: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let authorizeRoute: any;
  const users: Record<string, SessionUser> = {};
  const ids: Record<string, number> = {};
  const date = new Date("2026-12-20T09:00:00.000Z");

  const asUser = (row: { id: number; email: string; name: string; role: string; departmentId?: number | null }): SessionUser => ({
    id: row.id, email: row.email, name: row.name, role: row.role as SessionUser["role"], departmentId: row.departmentId ?? null,
  });
  const auditActions = async (entity: string, entityId: number) =>
    (await db.prisma.auditLog.findMany({ where: { entity, entityId }, orderBy: { id: "asc" } })).map((a) => a.action);

  /** One reading per (parameter, sample): numbers default to the middle of the limits, checks to OK. */
  const grid = (params: Json[], n: number, overrides: Record<string, Record<number, unknown>> = {}) => {
    const rows: Json[] = [];
    for (const p of params) for (let s = 1; s <= n; s++) {
      const o = overrides[p.name]?.[s];
      if (o === "skip") continue;
      if (p.kind === "NUMERIC") {
        const mid = p.minValue !== null && p.maxValue !== null ? (p.minValue + p.maxValue) / 2 : p.maxValue !== null ? p.maxValue / 2 : (p.minValue ?? 0) + 1;
        rows.push({ parameterId: p.id, sampleNo: s, value: o ?? mid });
      } else if (p.kind === "TEXT") rows.push({ parameterId: p.id, sampleNo: s, text: o ?? "H-2291" });
      else rows.push({ parameterId: p.id, sampleNo: s, passFail: o ?? true });
    }
    return rows;
  };
  const itemTemplate = (over: Record<string, unknown> = {}) => ({
    code: "qt-rb40", name: "RB-40 SS316 incoming", stage: "INCOMING", itemId: ids.rb40, samplingMethod: "FIXED", sampleSize: 5,
    parameters: [
      { name: "Diameter", kind: "NUMERIC", unit: "mm", nominal: 40, minValue: 39.5, maxValue: 40.5, isCritical: true, instrument: "Vernier 0–150" },
      { name: "Mo content", kind: "NUMERIC", unit: "%", minValue: 2, maxValue: 3, isCritical: true, method: "PMI gun" },
      { name: "Straightness", kind: "NUMERIC", unit: "mm/m", maxValue: 1.5 },
      { name: "Surface", kind: "VISUAL", expectedText: "No cracks, pits or seams" },
      { name: "Heat no.", kind: "TEXT", isRequired: false },
    ],
    ...over,
  });
  const template = async (id: number) => ok(await call(api.getTemplate(id)));
  const post = (segments: (string | number)[], body: Record<string, unknown>, user: SessionUser) =>
    call(ext.post({} as NextRequest, segments.map(String), body, user));
  const get = (segments: (string | number)[], query: string, user: SessionUser) =>
    call(ext.get(new NextRequest(`http://localhost/api/${segments.join("/")}${query}`), segments.map(String), user));

  before(async () => {
    db = await setupPrismaTestDb();
    const { prisma } = db;
    api = await import("../src/server/api/qualityTemplates");
    ext = (await import("../src/server/api/ext/qualityTemplates")).qualityTemplatesExt;
    createDoc = (await import("../src/server/api/documents")).createDoc;
    authorizeRoute = (await import("../src/server/api/rbac")).authorizeRoute;

    for (const [key, role] of [["admin", "ADMIN"], ["manager", "MANAGER"], ["staff", "STAFF"], ["op", "OPERATOR"], ["op2", "OPERATOR"], ["vendor", "VENDOR"], ["dh", "DEPARTMENT_HEAD"]] as const) {
      const row = await prisma.user.create({ data: { email: `qt-${key}@test.example`, name: `QT ${key}`, role, passwordHash: "unused" } });
      users[key] = asUser(row);
    }
    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    const roundBar = await prisma.itemCategory.create({ data: { name: "Round Bar" } });
    const finished = await prisma.itemCategory.create({ data: { name: "Finished Goods" } });
    ids.roundBar = roundBar.id;
    ids.rb40 = (await prisma.item.create({ data: { code: "RB-40-SS316", name: "Round bar 40 SS316", categoryId: roundBar.id, uomId: nos.id } })).id;
    ids.rb20 = (await prisma.item.create({ data: { code: "RB-20-SS304", name: "Round bar 20 SS304", categoryId: roundBar.id, uomId: nos.id } })).id;
    ids.flange = (await prisma.item.create({ data: { code: "FG-FLANGE-DN50", name: "Flange DN50", categoryId: finished.id, type: "FINISHED", uomId: nos.id } })).id;
    ids.supplier = (await prisma.party.create({ data: { code: "S-QT01", name: "Test Steels", type: "SUPPLIER" } })).id;
    ids.customer = (await prisma.party.create({ data: { code: "C-QT01", name: "Test Pumps", type: "CUSTOMER" } })).id;
    ids.grn = (await prisma.gRN.create({ data: { number: "GRN-QT-1", date, partyId: ids.supplier, lines: { create: [{ itemId: ids.rb40, qty: 40 }] } } })).id;
    ids.grnMulti = (await prisma.gRN.create({
      data: { number: "GRN-QT-2", date, partyId: ids.supplier, lines: { create: [{ itemId: ids.rb40, qty: 10 }, { itemId: ids.rb20, qty: 25 }] } },
    })).id;
    ids.jc = (await prisma.jobcard.create({
      data: {
        number: "JC-QT-1", date, partyId: ids.customer, itemId: ids.flange, itemDescription: "Flange DN50", qtyOrdered: 120, qtyProduced: 100,
        status: "IN_PROGRESS", assignedOperatorId: users.op.id,
      },
    })).id;
    ids.turn = (await prisma.process.create({ data: { code: "TURN", name: "CNC turning" } })).id;
  });

  after(async () => {
    await db?.cleanup();
  });

  it("declares route permissions: templates are a manager master, inspections and NCRs follow quality", () => {
    const allowed = (method: string, segments: string[], key: string) => authorizeRoute(method, segments, users[key]) === null;
    const status = (method: string, segments: string[], key: string) => authorizeRoute(method, segments, users[key])?.status ?? 200;
    assert.ok(allowed("GET", ["quality-templates"], "staff"));
    assert.ok(allowed("GET", ["quality-templates", "match"], "op"));
    assert.ok(allowed("POST", ["quality-templates"], "manager"));
    assert.equal(status("POST", ["quality-templates"], "staff"), 403);
    assert.equal(status("PUT", ["quality-templates", "1"], "dh"), 403);
    assert.equal(status("POST", ["quality-templates", "1", "copy"], "op"), 403);
    assert.equal(status("DELETE", ["quality-templates", "1"], "staff"), 403);
    assert.equal(status("GET", ["quality-templates"], "vendor"), 403);
    assert.equal(status("GET", ["quality-templates", "1", "nope"], "admin"), 404);
    assert.ok(allowed("POST", ["quality", "inspections"], "op"));
    assert.ok(allowed("POST", ["quality", "1", "measurements"], "op"));
    assert.ok(allowed("POST", ["quality", "1", "evaluate"], "dh"));
    assert.ok(allowed("GET", ["quality", "1", "inspection"], "staff"));
    assert.equal(status("POST", ["quality", "1", "evaluate"], "vendor"), 403);
    assert.equal(status("POST", ["quality", "1", "result"], "vendor"), 403);
    assert.ok(allowed("POST", ["quality-ncrs"], "staff"));
    assert.ok(allowed("POST", ["quality-ncrs", "1", "close"], "op"));
    assert.equal(status("POST", ["quality-ncrs", "1", "reopen"], "staff"), 403);
    assert.ok(allowed("POST", ["quality-ncrs", "1", "reopen"], "manager"));
    assert.equal(status("DELETE", ["quality-ncrs", "1"], "staff"), 403);
    assert.equal(status("GET", ["quality-ncrs"], "vendor"), 403);
  });

  it("validates templates and bumps the revision on every edit", async () => {
    const { admin } = users;
    rejected(await call(api.createTemplate(itemTemplate({ categoryId: ids.roundBar }), admin)), 422, /one item or to one item category/);
    rejected(await call(api.createTemplate(itemTemplate({ sampleSize: null }), admin)), 422, /Fixed sampling needs a sample size/);
    rejected(await call(api.createTemplate(itemTemplate({ samplingMethod: "AQL", aqlLevel: "6.5" }), admin)), 422, /AQL of 1.0, 2.5 or 4.0/);
    rejected(await call(api.createTemplate(itemTemplate({ parameters: [] }), admin)), 400, /at least one parameter/);
    rejected(await call(api.createTemplate(itemTemplate({ parameters: [{ name: "OD", minValue: 5, maxValue: 4 }] }), admin)), 422, /minimum is above the maximum/);
    rejected(await call(api.createTemplate(itemTemplate({ parameters: [{ name: "OD", isCritical: true }] }), admin)), 422, /needs a minimum or a maximum/);
    rejected(await call(api.createTemplate(itemTemplate({ parameters: [{ name: "OD", maxValue: 1 }, { name: " od ", maxValue: 2 }] }), admin)), 422, /listed twice/);
    rejected(await call(api.createTemplate(itemTemplate({ stage: "FINAL", processId: ids.turn }), admin)), 422, /in-process/);

    const created = ok(await call(api.createTemplate(itemTemplate(), admin)));
    assert.equal(created.code, "QT-RB40");
    assert.equal(created.revision, 1);
    ids.tItem = created.id;
    rejected(await call(api.createTemplate(itemTemplate({ name: "Duplicate" }), admin)), 409, /already used/);

    const t1 = await template(ids.tItem);
    assert.equal(t1.parameters.length, 5);
    assert.deepEqual(t1.parameters.map((p: Json) => p.sequence), [10, 20, 30, 40, 50]);
    const r2 = ok(await call(api.updateTemplate(ids.tItem, { ...t1, revision: 1, parameters: t1.parameters.map((p: Json) => (p.name === "Straightness" ? { ...p, maxValue: 1.2 } : p)) }, admin)));
    assert.equal(r2.revision, 2);
    const t2 = await template(ids.tItem);
    const r3 = ok(await call(api.updateTemplate(ids.tItem, { ...t2, revision: 2 }, admin)));
    assert.equal(r3.revision, 3, "a save without changes is still a new revision");
    rejected(await call(api.updateTemplate(ids.tItem, { ...t2, revision: 2 }, admin)), 409, /saved this template in the meantime/);
    const t3 = await template(ids.tItem);
    assert.equal(t3.revision, 3);
    assert.equal(t3.parameters.find((p: Json) => p.name === "Straightness").maxValue, 1.2);
    const log = await auditActions("QualityTemplate", ids.tItem);
    assert.equal(log[0], "CREATE r1 · 5 parameters");
    assert.equal(log[1], "REVISE r1→r2: 1 parameter changed");
    assert.equal(log[2], "REVISE r2→r3: saved without changes");

    const copy = ok(await call(api.copyTemplate(ids.tItem, {}, admin)));
    assert.equal(copy.code, "QT-RB40-COPY");
    assert.equal(copy.isActive, false);
    const copied = await template(copy.id);
    assert.equal(copied.revision, 1);
    assert.equal(copied.parameters.length, 5);
    assert.notDeepEqual(copied.parameters.map((p: Json) => p.id), t3.parameters.map((p: Json) => p.id));
    assert.match((await auditActions("QualityTemplate", copy.id))[0], /^COPY from QT-RB40 r3$/);
    ids.tCopy = copy.id;
    const copy2 = ok(await call(api.copyTemplate(ids.tItem, {}, admin)));
    assert.equal(copy2.code, "QT-RB40-COPY2");
    ok(await call(api.deleteTemplate(copy2.id, admin)));
  });

  it("matches the most specific active template: item > process > category > stage default", async () => {
    const { admin, op } = users;
    const cat = ok(await call(api.createTemplate({
      code: "QT-RB-GEN", name: "Round bar incoming (AQL)", stage: "INCOMING", categoryId: ids.roundBar, samplingMethod: "AQL", aqlLevel: "II / 2.5",
      parameters: [{ name: "Diameter", kind: "NUMERIC", unit: "mm", minValue: 19, maxValue: 41, isCritical: true }, { name: "Surface", kind: "VISUAL" }],
    }, admin)));
    ids.tCat = cat.id;
    ids.tGen = ok(await call(api.createTemplate({
      code: "QT-IN-GEN", name: "General incoming", stage: "INCOMING", samplingMethod: "FIXED", sampleSize: 2,
      parameters: [{ name: "Packing and identification", kind: "PASS_FAIL" }],
    }, admin))).id;
    ids.tProc = ok(await call(api.createTemplate({
      code: "QT-IP-TURN", name: "First-off after turning", stage: "IN_PROCESS", processId: ids.turn, samplingMethod: "FIXED", sampleSize: 1,
      parameters: [{ name: "OD after turning", kind: "NUMERIC", unit: "mm", nominal: 50, minValue: 49.95, maxValue: 50.05, isCritical: true }, { name: "Chamfer", kind: "PASS_FAIL" }],
    }, admin))).id;
    ids.tFin = ok(await call(api.createTemplate({
      code: "QT-FIN-FL50", name: "Flange DN50 final", stage: "FINAL", itemId: ids.flange, samplingMethod: "AQL", aqlLevel: "2.5",
      parameters: [
        { name: "Bore", kind: "NUMERIC", unit: "mm", minValue: 49.9, maxValue: 50.1, isCritical: true },
        { name: "Thickness", kind: "NUMERIC", unit: "mm", minValue: 17.8, maxValue: 18.2 },
      ],
    }, admin))).id;

    const m = async (query: string) => ok(await get(["quality-templates", "match"], query, op));
    assert.equal((await m(`?itemId=${ids.rb40}&stage=INCOMING`)).match.id, ids.tItem);
    assert.equal((await m(`?itemId=${ids.rb40}&stage=INCOMING`)).match.matchedBy, "item");
    assert.deepEqual((await m(`?itemId=${ids.rb40}&stage=INCOMING`)).candidates.map((c: Json) => c.id), [ids.tItem, ids.tCat, ids.tGen]);
    assert.equal((await m(`?itemId=${ids.rb20}&stage=INCOMING`)).match.id, ids.tCat);
    assert.equal((await m(`?itemId=${ids.flange}&stage=INCOMING`)).match.id, ids.tGen);
    assert.equal((await m(`?stage=IN_PROCESS&processId=${ids.turn}`)).match.id, ids.tProc);
    assert.equal((await m(`?itemId=${ids.flange}&stage=PRE_DISPATCH`)).match, null);
    rejected(await get(["quality-templates", "match"], "?stage=LATER", op), 400);
    ok(await call(api.setTemplateActive(ids.tItem, false, admin)));
    assert.equal((await m(`?itemId=${ids.rb40}&stage=INCOMING`)).match.id, ids.tCat, "inactive item template falls back to the category");
    ok(await call(api.setTemplateActive(ids.tItem, true, admin)));
    assert.equal((await template(ids.tItem)).revision, 3, "activation does not bump the revision");
    const aql = ok(await get(["quality-templates", "aql"], "?lotQty=100&aql=2.5", op));
    assert.deepEqual([aql.sampleSize, aql.ac, aql.codeLetter], [20, 1, "F"]);
  });

  it("starts a template inspection on a GRN, records readings and evaluates the automatic result", async () => {
    const { staff, op } = users;
    rejected(await call(api.startInspection({ grnId: ids.grnMulti }, staff)), 422, /pick the item/);
    rejected(await call(api.startInspection({ grnId: ids.grn }, op)), 403);
    rejected(await call(api.startInspection({ grnId: ids.grn, inspectedQty: 41 }, staff)), 422, /more than the 40 received/);
    const multi = ok(await call(api.startInspection({ grnId: ids.grnMulti, itemId: ids.rb20 }, staff)));
    assert.equal(multi.templateId, ids.tCat, "category template for RB-20");
    assert.equal(multi.sampleSize, 5, "lot 25 → AQL code C, n = 5");

    const started = ok(await call(api.startInspection({ grnId: ids.grn, remarks: "Heat H-2291" }, staff)));
    assert.equal(started.templateId, ids.tItem);
    assert.equal(started.sampleSize, 5);
    assert.equal(started.acceptanceNumber, 0);
    const qc = await db.prisma.qualityCheck.findUniqueOrThrow({ where: { id: started.id } });
    assert.equal(qc.result, "PENDING");
    assert.equal(qc.refType, "GRN");
    assert.equal(qc.grnId, ids.grn);
    assert.equal(Number(qc.inspectedQty), 40);
    assert.equal(qc.inspectorId, staff.id);
    assert.match(qc.number, /^QC-\d{2}-\d{5}$/);
    // The audit row also remembers the inspected item (a QC has no item column).
    assert.match((await auditActions("QualityCheck", qc.id))[0], new RegExp(`^CREATE · template QT-RB40 r3 · n=5 · item RB-40-SS316 \\(#${ids.rb40}\\)$`));
    ids.qcFail = qc.id;

    const params = (await template(ids.tItem)).parameters;
    const dia = params.find((p: Json) => p.name === "Diameter");
    rejected(await post(["quality", qc.id, "measurements"], { measurements: [{ parameterId: dia.id, sampleNo: 6, value: 40 }] }, staff), 422, /from 1 to 5/);
    rejected(await post(["quality", qc.id, "measurements"], { measurements: [{ parameterId: 999999, sampleNo: 1, value: 40 }] }, staff), 422, /not on this inspection's template/);
    rejected(await post(["quality", qc.id, "measurements"], { measurements: [{ parameterId: dia.id, sampleNo: 1, value: "4O.1" }] }, staff), 422, /enter a number/);
    rejected(await post(["quality", qc.id, "measurements"], { measurements: [{ parameterId: dia.id, sampleNo: 1, value: 40 }, { parameterId: dia.id, sampleNo: 1, value: 40.1 }] }, staff), 422, /entered twice/);

    const partial = ok(await post(["quality", qc.id, "measurements"], { measurements: grid(params, 5, { Surface: { 5: "skip" } }) }, staff));
    assert.equal(partial.evaluation.autoResult, "INCOMPLETE");
    rejected(await post(["quality", qc.id, "evaluate"], {}, staff), 422, /missing/);
    rejected(await post(["quality", qc.id, "evaluate"], { result: "PASS", overrideReason: "Supplier certificate accepted" }, staff), 422, /every required reading/);

    const saved = ok(await post(["quality", qc.id, "measurements"], { measurements: grid(params, 5, { "Mo content": { 3: 1.82 } }) }, staff));
    assert.equal(saved.saved, 25, "5 samples × 5 parameters (the optional heat number recorded too)");
    assert.equal(saved.evaluation.autoResult, "FAIL");
    assert.deepEqual(saved.evaluation.criticalNg.map((c: Json) => [c.name, c.sampleNo]), [["Mo content", 3]]);
    const stored = await db.prisma.qualityMeasurement.findFirstOrThrow({ where: { checkId: qc.id, parameterId: dia.id, sampleNo: 1 } });
    assert.equal(Number(stored.minValue), 39.5, "limits are snapshotted on the reading");

    rejected(await post(["quality", qc.id, "evaluate"], { result: "PASS" }, staff), 422, /Give a reason/);
    rejected(await post(["quality", qc.id, "evaluate"], { acceptedQty: 40, rejectedQty: 0 }, staff), 422, /rejected quantity/);
    rejected(await post(["quality", qc.id, "evaluate"], { acceptedQty: 10, rejectedQty: 20 }, staff), 422, /must equal the lot quantity 40/);
    const done = ok(await post(["quality", qc.id, "evaluate"], {}, staff));
    assert.equal(done.result, "FAIL");
    assert.equal(done.overridden, false);
    assert.equal(done.rejectedQty, 40);
    assert.equal(done.ncrSuggested, true);
    const after = await db.prisma.qualityCheck.findUniqueOrThrow({ where: { id: qc.id }, include: { lines: { orderBy: { id: "asc" } } } });
    assert.equal(after.result, "FAIL");
    assert.equal(Number(after.acceptedQty), 0);
    assert.equal(after.lines.length, 5, "one summary line per parameter");
    assert.deepEqual(after.lines.map((l) => l.result), ["PASS", "FAIL", "PASS", "PASS", "PASS"]);
    assert.equal(after.lines[0].expected, "40 ± 0.5 mm");
    assert.ok((await auditActions("QualityCheck", qc.id)).includes("RESULT FAIL (auto)"));
    assert.ok(await db.prisma.notification.count({ where: { title: { contains: "failed inspection" } } }) >= 1);
    rejected(await post(["quality", qc.id, "evaluate"], {}, staff), 409, /already recorded/);
    rejected(await post(["quality", qc.id, "measurements"], { measurements: [] }, staff), 409);

    const view = ok(await get(["quality", qc.id, "inspection"], "", staff));
    assert.equal(view.template.code, "QT-RB40");
    assert.equal(view.item.id, ids.rb40);
    assert.equal(view.source.partyId, ids.supplier);
    assert.equal(view.evaluation.autoResult, "FAIL");
  });

  it("lets the inspector override the automatic result only with a reason, and audits it", async () => {
    const { staff } = users;
    const started = ok(await call(api.startInspection({ grnId: ids.grn, templateId: ids.tItem, sampleSize: 2, inspectedQty: 40 }, staff)));
    assert.equal(started.sampleSize, 2, "fixed plans accept a smaller sample");
    rejected(await call(api.startInspection({ grnId: ids.grn, templateId: ids.tItem, sampleSize: 41 }, staff)), 422, /from 1 to 40/);
    const params = (await template(ids.tItem)).parameters;
    const readings = grid(params, 2, { Straightness: { 1: 1.35 } });
    const preview = ok(await post(["quality", started.id, "evaluate"], { measurements: readings, preview: true }, staff));
    assert.equal(preview.preview, true);
    assert.equal(preview.evaluation.autoResult, "FAIL", "1 non-critical NG > Ac 0");
    assert.equal((await db.prisma.qualityMeasurement.count({ where: { checkId: started.id } })), 0, "preview saves nothing");
    rejected(await post(["quality", started.id, "evaluate"], { measurements: readings, result: "PASS", overrideReason: "ok" }, staff), 422, /at least 5 characters/);
    const done = ok(await post(["quality", started.id, "evaluate"], {
      measurements: readings, result: "PASS", overrideReason: "Straightness within customer concession CN-12",
    }, staff));
    assert.equal(done.result, "PASS");
    assert.equal(done.autoResult, "FAIL");
    assert.equal(done.overridden, true);
    assert.equal(done.acceptedQty, 40);
    const qc = await db.prisma.qualityCheck.findUniqueOrThrow({ where: { id: started.id } });
    assert.equal(qc.result, "PASS");
    assert.match(qc.remarks ?? "", /Result overridden from FAIL to PASS by \d{4}-\d{2}-\d{2} QT staff: Straightness within customer concession CN-12/);
    const log = await auditActions("QualityCheck", started.id);
    assert.ok(log.includes("RESULT_OVERRIDE FAIL→PASS: Straightness within customer concession CN-12"), log.join(" | "));
    assert.equal(await db.prisma.qualityMeasurement.count({ where: { checkId: started.id } }), 10);
  });

  it("sizes AQL samples from the lot and applies the acceptance number", async () => {
    const { op, op2 } = users;
    rejected(await call(api.startInspection({ jobcardId: ids.jc, stage: "FINAL", sampleSize: 3 }, op)), 422, /set by the template's AQL plan/);
    rejected(await call(api.startInspection({ jobcardId: ids.jc, stage: "PRE_DISPATCH" }, op)), 422, /No active quality template/);
    rejected(await call(api.startInspection({ jobcardId: ids.jc, stage: "FINAL" }, op2)), 403);
    const started = ok(await call(api.startInspection({ jobcardId: ids.jc, stage: "FINAL" }, op)));
    assert.equal(started.templateId, ids.tFin);
    assert.equal(started.sampleSize, 20, "lot 100 → code F, n = 20");
    assert.equal(started.acceptanceNumber, 1);
    const params = (await template(ids.tFin)).parameters;
    rejected(await post(["quality", started.id, "measurements"], { measurements: [] }, op2), 403);
    const one = ok(await post(["quality", started.id, "measurements"], { measurements: grid(params, 20, { Thickness: { 7: 18.3 } }) }, op));
    assert.equal(one.evaluation.autoResult, "PASS", "1 non-critical NG within Ac 1");
    const two = ok(await post(["quality", started.id, "measurements"], { measurements: grid(params, 20, { Thickness: { 7: 18.3, 9: 17.7 } }) }, op));
    assert.equal(two.evaluation.autoResult, "FAIL", "2 non-critical NG above Ac 1");
    const done = ok(await post(["quality", started.id, "evaluate"], { acceptedQty: 92, rejectedQty: 8 }, op));
    assert.equal(done.result, "FAIL");
    assert.equal(done.rejectedQty, 8);
    ids.qcJc = started.id;
  });

  it("keeps the free-form QC path and applies a template to a pending free-form check", async () => {
    const { admin, op, op2 } = users;
    const legacy = ok(await call(createDoc("quality", { date, refType: "JOBCARD", refNo: "JC-QT-1", lines: [] }, op)));
    assert.equal(await ext.post({} as NextRequest, ["quality", String(legacy.id), "result"], { result: "PASS" }, admin), null, "free-form checks stay with the built-in handler");
    const withLines = ok(await call(createDoc("quality", {
      date, refType: "JOBCARD", refNo: "JC-QT-1", lines: [{ parameter: "OD", expected: "50", actual: "50.01", result: "PASS" }],
    }, op)));
    rejected(await post(["quality", withLines.id, "template"], { templateId: ids.tProc }, op), 409, /free-form parameters/);
    rejected(await post(["quality", legacy.id, "template"], { templateId: ids.tProc }, op2), 403);
    rejected(await post(["quality", legacy.id, "measurements"], { measurements: [] }, op), 422, /no template/);
    const applied = ok(await post(["quality", legacy.id, "template"], { templateId: ids.tProc, inspectedQty: 100 }, op));
    assert.equal(applied.sampleSize, 1);
    const params = (await template(ids.tProc)).parameters;
    ok(await post(["quality", legacy.id, "measurements"], { measurements: grid(params, 1) }, op));
    rejected(await post(["quality", legacy.id, "template"], { templateId: ids.tGen }, op), 409, /would be discarded/);
    // The built-in result route is intercepted for template checks: the verdict must agree with the readings.
    rejected(await post(["quality", legacy.id, "result"], { result: "FAIL" }, op), 422, /Give a reason/);
    rejected(await post(["quality", legacy.id, "result"], {}, op), 400, /Explicit result/);
    const done = ok(await post(["quality", legacy.id, "result"], { result: "PASS" }, op));
    assert.equal(done.result, "PASS");
    assert.equal(done.overridden, false);
    assert.ok((await auditActions("QualityCheck", legacy.id)).some((a) => a.startsWith("TEMPLATE QT-IP-TURN r1")));
  });

  it("protects templates that are in use", async () => {
    const { admin } = users;
    const t = await template(ids.tItem);
    rejected(await call(api.updateTemplate(ids.tItem, { ...t, parameters: t.parameters.filter((p: Json) => p.name !== "Mo content") }, admin)), 409, /"Mo content" already has readings/);
    rejected(await call(api.deleteTemplate(ids.tItem, admin)), 409, /deactivate it instead/);
    ok(await call(api.deleteTemplate(ids.tCopy, admin)));
    const dia = t.parameters.find((p: Json) => p.name === "Diameter");
    ok(await call(api.updateTemplate(ids.tItem, { ...t, parameters: t.parameters.map((p: Json) => (p.id === dia.id ? { ...p, minValue: 39.8, maxValue: 40.2, nominal: 40 } : p)) }, admin)));
    const stored = await db.prisma.qualityMeasurement.findFirstOrThrow({ where: { checkId: ids.qcFail, parameterId: dia.id, sampleNo: 1 } });
    assert.equal(Number(stored.minValue), 39.5, "past readings keep the limits they were judged against");
    assert.equal((await template(ids.tItem)).revision, 4);
  });

  it("runs the NCR lifecycle: raise from a failed QC, investigate, close with CAPA, reopen", async () => {
    const { admin, manager, staff, op } = users;
    rejected(await call(api.createNcr({ checkId: ids.qcFail }, staff)), 422, /Describe the non-conformance/);
    const created = ok(await call(api.createNcr({ checkId: ids.qcFail, description: "Mo content below 2.0% on sample 3", defectType: "Material / grade" }, staff)));
    assert.match(created.number, /^NCR-\d{2}-\d{5}$/);
    const ncr = await db.prisma.qualityNcr.findUniqueOrThrow({ where: { id: created.id } });
    assert.deepEqual([ncr.itemId, ncr.partyId, Number(ncr.qty), ncr.source, ncr.ownerId, ncr.status], [ids.rb40, ids.supplier, 40, "INCOMING", staff.id, "OPEN"]);

    rejected(await call(api.ncrAction(created.id, "close", {}, staff)), 422, /Record a disposition, the root cause and the corrective action/);
    rejected(await call(api.updateNcr(created.id, { partyId: ids.customer, disposition: "RETURN_TO_VENDOR" }, staff)), 422, /is a customer/);
    rejected(await call(api.getNcr(created.id, op)), 404, /NCR not found/);
    ok(await call(api.ncrAction(created.id, "start", {}, staff)));
    rejected(await call(api.ncrAction(created.id, "start", {}, staff)), 409, /only an open NCR/);
    ok(await call(api.updateNcr(created.id, { rootCause: "Mill supplied 304 bar in a 316 heat bundle" }, staff)));
    const otherOwner = ok(await call(api.createNcr({ jobcardId: ids.jc, description: "Thickness out on 2 of 20", ownerId: manager.id }, admin)));
    rejected(await call(api.ncrAction(otherOwner.id, "close", { disposition: "REWORK", rootCause: "Facing offset", correctiveAction: "Re-face" }, op)), 403, /owner/);
    ok(await call(api.ncrAction(created.id, "close", { disposition: "RETURN_TO_VENDOR", correctiveAction: "Supplier to segregate heat; PMI every bar" }, staff)));
    const closed = await db.prisma.qualityNcr.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(closed.status, "CLOSED");
    assert.equal(closed.closedById, staff.id);
    assert.ok(closed.closedAt);
    rejected(await call(api.updateNcr(created.id, { qty: 1 }, staff)), 409, /reopen it/);
    rejected(await call(api.ncrAction(created.id, "close", {}, staff)), 409, /already closed/);
    rejected(await call(api.ncrAction(created.id, "reopen", { reason: "Customer escalation" }, staff)), 403);
    rejected(await call(api.ncrAction(created.id, "reopen", { reason: "no" }, manager)), 422, /at least 5 characters/);
    ok(await call(api.ncrAction(created.id, "reopen", { reason: "Repeat failure on next heat" }, manager)));
    const reopened = await db.prisma.qualityNcr.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(reopened.status, "IN_PROGRESS");
    assert.equal(reopened.closedAt, null);
    const log = await auditActions("QualityNcr", created.id);
    assert.deepEqual(log, ["CREATE from " + (await db.prisma.qualityCheck.findUniqueOrThrow({ where: { id: ids.qcFail } })).number, "START", "UPDATE", "CLOSE · RETURN_TO_VENDOR", "REOPEN: Repeat failure on next heat"]);

    rejected(await call(api.deleteNcr(created.id, manager)), 409, /only an open NCR/);
    rejected(await call(api.deleteNcr(otherOwner.id, staff)), 403);
    // Row scoping: the operator sees the NCR on their jobcard only.
    const opList = ok(await call(api.listNcrs(op, new URLSearchParams())));
    assert.deepEqual(opList.map((n: Json) => n.id), [otherOwner.id]);
    assert.equal(ok(await call(api.listNcrs(staff, new URLSearchParams("status=IN_PROGRESS")))).length, 1);
    ok(await call(api.deleteNcr(otherOwner.id, manager)));
    assert.equal(await db.prisma.qualityNcr.count(), 1);
  });
});
