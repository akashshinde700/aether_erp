import type { NcrDisposition, NcrStatus } from "@prisma/client";
import {
  evaluateReadings, samplingPlan, type AqlValue, type NcrSourceKey, type ParamKindKey, type QualityStageKey, type SamplingMethodKey,
} from "../../src/lib/qualityTemplates";
import {
  overrideNote, paramSpecOf, parseTemplatePayload, prepareReadings, samplingOf, summaryLines, type RawReading,
} from "../../src/server/api/qualityTemplates";
import { setSequence, type SeedCtx } from "./types";

/*
 * Quality demo data (fictional):
 *  - eleven inspection templates: a general plan for every stage, category plans for round bar and
 *    consumables, item plans for the SS316 40 mm bar, the DN50 flange and the EN8 shaft, a process plan
 *    for turning and one superseded (inactive) incoming plan, each with its revision history in the audit log
 *  - three template inspections: a failed incoming inspection of the SS316 bar GRN (Mo below spec on
 *    one bar from a different heat), a passed in-process turning check on the DN50 flange jobcard whose
 *    automatic FAIL was overridden with a reason, and the final inspection of 40 flanges still being measured
 *  - four NCRs across the statuses: return-to-vendor for the bar lot, rework of the gear blanks from the
 *    older hardness check, a closed customer complaint with root cause and CAPA, and an open audit finding
 * Validation goes through the same template rules and reading checks as the API.
 */

const ADMIN = "admin@shreeforge.example.com";
const MANAGER = "manager@shreeforge.example.com";
const STAFF = "staff@shreeforge.example.com";
const PE = "pe.rahul@shreeforge.example.com";
const DH = "dh.suresh@shreeforge.example.com";

type ParamDef = {
  name: string; kind?: ParamKindKey; unit?: string; nominal?: number; min?: number; max?: number; expected?: string;
  method?: string; instrument?: string; critical?: boolean; optional?: boolean;
};
type TemplateDef = {
  code: string; name: string; stage: QualityStageKey; item?: string; category?: string; process?: string;
  sampling: SamplingMethodKey; n?: number; percent?: number; aql?: AqlValue; instructions?: string;
  /** Author, days since creation, then [days ago, change summary] per revision after r1. */
  by: string; created: number; revisions?: [number, string][]; deactivated?: number;
  params: ParamDef[];
};

const TEMPLATES: TemplateDef[] = [
  {
    code: "QT-IN-GEN", name: "Incoming material — general check", stage: "INCOMING", sampling: "FIXED", n: 3,
    instructions: "Fallback plan when no item or category plan applies. Check the documents first, then 3 pieces per lot (every piece if fewer).",
    by: MANAGER, created: 150, revisions: [[60, "1 added"]],
    params: [
      { name: "Test / conformity certificate", kind: "PASS_FAIL", expected: "Received, matches the heat / batch marking", method: "Document check", critical: true },
      { name: "Size as ordered", kind: "PASS_FAIL", expected: "Within the PO size and standard tolerance", instrument: "Vernier caliper 300 mm" },
      { name: "Surface condition", kind: "VISUAL", expected: "No cracks, laps, pitting or heavy rust" },
      { name: "Identification marking", kind: "VISUAL", expected: "Grade and heat / batch number legible" },
    ],
  },
  {
    code: "QT-IN-RB", name: "Incoming round bar — dimensions and surface", stage: "INCOMING", category: "Round Bar", sampling: "AQL", aql: "2.5",
    instructions: "Sample on the bar count. Measure the diameter at both ends and the middle and judge the worst reading.",
    by: MANAGER, created: 140,
    params: [
      { name: "Diameter within bar tolerance", kind: "PASS_FAIL", expected: "Within h11 / the PO tolerance at both ends and the middle", method: "3-point check", instrument: "Outside micrometer", critical: true },
      { name: "Ovality", unit: "mm", max: 0.3, instrument: "Outside micrometer" },
      { name: "Straightness", unit: "mm/m", max: 1.5, method: "Roll on the surface plate", instrument: "Feeler gauge" },
      { name: "Surface defects", kind: "VISUAL", expected: "No seams, laps or cracks" },
      { name: "Heat number on bar end", kind: "VISUAL", expected: "Stamped or painted, legible" },
    ],
  },
  {
    code: "QT-IN-RB40-316", name: "SS316 round bar 40 mm — incoming", stage: "INCOMING", item: "RB-40-SS316", sampling: "FIXED", n: 5,
    instructions: "PMI every sampled bar for molybdenum: SS316 / SS304 mix-ups are the main risk. Any critical NG rejects the whole consignment.",
    by: MANAGER, created: 120, revisions: [[30, "1 parameter changed, 1 added"]],
    params: [
      { name: "Diameter", unit: "mm", nominal: 40, min: 39.5, max: 40.5, method: "Both ends, worst reading", instrument: "Outside micrometer 25–50 mm", critical: true },
      { name: "Mo content", unit: "%", min: 2, max: 3, method: "PMI spot test", instrument: "Handheld XRF analyser", critical: true },
      { name: "Straightness", unit: "mm/m", max: 1.5, method: "Roll on the surface plate", instrument: "Feeler gauge" },
      { name: "Surface condition", kind: "VISUAL", expected: "No seams, laps, cracks or pitting" },
      { name: "Mill test certificate", kind: "PASS_FAIL", expected: "EN 10204 3.1, heat number matches the bar", method: "Document check", critical: true },
      { name: "Heat number", kind: "TEXT", method: "Read from the bar end", optional: true },
    ],
  },
  {
    code: "QT-FIN-FL50", name: "Machined flange DN50 SS304 — final inspection", stage: "FINAL", item: "FG-FLANGE-DN50-SS304", sampling: "AQL", aql: "2.5",
    instructions: "Drawing DRG-FL-450. Measure after deburring; PCD with the PCD gauge or on the CMM.",
    by: MANAGER, created: 110, revisions: [[75, "1 parameter changed"], [25, "instructions, 1 added"]],
    params: [
      { name: "Bore diameter", unit: "mm", nominal: 50, min: 49.9, max: 50.1, instrument: "Bore gauge 35–60 mm", critical: true },
      { name: "Bolt circle (PCD)", unit: "mm", nominal: 125, min: 124.95, max: 125.05, instrument: "PCD gauge / CMM", critical: true },
      { name: "Flange thickness", unit: "mm", nominal: 18, min: 17.8, max: 18.2, instrument: "Outside micrometer" },
      { name: "Face roughness Ra", unit: "µm", max: 3.2, instrument: "Surface roughness tester" },
      { name: "Burrs and dents", kind: "VISUAL", expected: "Edges deburred, no dents or chatter marks" },
      { name: "Marking", kind: "VISUAL", expected: "Part no., heat no. and size punched on the rim" },
    ],
  },
  {
    code: "QT-FIN-SHAFT", name: "Machined shaft EN8 40 mm — final inspection", stage: "FINAL", item: "FG-SHAFT-EN8-40", sampling: "AQL", aql: "1.0",
    instructions: "Keyway width is critical since the Koyna Hydraulics complaint: measure it on every sampled shaft.",
    by: MANAGER, created: 100, revisions: [[8, "instructions, 1 parameter changed, 1 added"]],
    params: [
      { name: "Journal diameter Ø40 h7", unit: "mm", nominal: 40, min: 39.975, max: 40, instrument: "Outside micrometer 25–50 mm", critical: true },
      { name: "Overall length", unit: "mm", nominal: 250, min: 249.8, max: 250.2, instrument: "Vernier caliper 300 mm" },
      { name: "Keyway width 12 N9", unit: "mm", nominal: 12, min: 11.957, max: 12, instrument: "Inside micrometer", critical: true },
      { name: "Runout", unit: "mm", max: 0.02, method: "Between centres", instrument: "Dial gauge 0.001 mm" },
      { name: "Hardness", unit: "HB", min: 201, max: 255, instrument: "Brinell hardness tester" },
      { name: "Dents, burrs, grinding burns", kind: "VISUAL", expected: "None" },
    ],
  },
  {
    code: "QT-IP-TURN", name: "In-process turning — first-off, mid-run, last-off", stage: "IN_PROCESS", process: "TURN", sampling: "FIXED", n: 3,
    instructions: "Sample 1 is the first-off (before the run continues), 2 mid-run and 3 the last-off. Stop the machine on any critical NG.",
    by: MANAGER, created: 90,
    params: [
      { name: "Critical diameters per drawing", kind: "PASS_FAIL", expected: "Every toleranced diameter within limits", instrument: "Micrometer / bore gauge", critical: true },
      { name: "Lengths and steps per drawing", kind: "PASS_FAIL", expected: "Within the drawing tolerance", instrument: "Vernier / height gauge" },
      { name: "Surface roughness Ra", unit: "µm", max: 3.2, instrument: "Surface roughness tester" },
      { name: "Chamfers and edge breaks", kind: "VISUAL", expected: "As per drawing, no sharp edges" },
      { name: "Chatter / tool marks", kind: "VISUAL", expected: "None visible" },
      { name: "Gauge used", kind: "TEXT", method: "Gauge ID from the calibration register", optional: true },
    ],
  },
  {
    code: "QT-IP-GEN", name: "In-process first-off approval — general", stage: "IN_PROCESS", sampling: "FIXED", n: 1,
    instructions: "First piece after every setup or tool change, before the batch continues.",
    by: MANAGER, created: 90,
    params: [
      { name: "First-off dimensions per drawing", kind: "PASS_FAIL", expected: "All drawing dimensions within tolerance", critical: true },
      { name: "Drawing revision at the machine", kind: "PASS_FAIL", expected: "Matches the jobcard drawing revision" },
      { name: "Visual condition", kind: "VISUAL", expected: "No burrs, dents or damage" },
    ],
  },
  {
    code: "QT-FIN-GEN", name: "Final inspection — general", stage: "FINAL", sampling: "AQL", aql: "2.5",
    instructions: "Fallback final plan for items without their own template, sampled on the lot quantity.",
    by: MANAGER, created: 130, revisions: [[40, "1 parameter changed"]],
    params: [
      { name: "Critical dimensions per drawing", kind: "PASS_FAIL", expected: "Within the drawing tolerance", critical: true },
      { name: "Other dimensions per drawing", kind: "PASS_FAIL", expected: "Within the drawing tolerance" },
      { name: "Surface finish", kind: "VISUAL", expected: "As per drawing" },
      { name: "Burrs, dents, rust", kind: "VISUAL", expected: "None" },
      { name: "Identification marking", kind: "VISUAL", expected: "Part no. and heat no. legible" },
    ],
  },
  {
    code: "QT-PD-GEN", name: "Pre-dispatch check — quantity, packing and documents", stage: "PRE_DISPATCH", sampling: "FIXED", n: 1,
    instructions: "One check per consignment, after packing and before loading.",
    by: MANAGER, created: 130,
    params: [
      { name: "Quantity matches the challan", kind: "PASS_FAIL", expected: "Counted quantity equals the delivery challan", critical: true },
      { name: "Test certificates enclosed", kind: "PASS_FAIL", expected: "One per heat, signed", critical: true },
      { name: "Rust preventive applied", kind: "PASS_FAIL", expected: "On all machined faces" },
      { name: "Packing and labels", kind: "VISUAL", expected: "Label shows PO, part no., quantity and heat no." },
      { name: "Gross weight", unit: "kg", instrument: "Platform scale", optional: true },
    ],
  },
  {
    code: "QT-IN-CONS", name: "Incoming consumables — basic check", stage: "INCOMING", category: "Consumables", sampling: "FIXED", n: 1,
    by: MANAGER, created: 125,
    params: [
      { name: "Brand and grade as ordered", kind: "PASS_FAIL", expected: "As on the purchase order", critical: true },
      { name: "Packing intact", kind: "VISUAL", expected: "Sealed, no leaks or damage" },
      { name: "Expiry / batch date", kind: "TEXT", optional: true },
    ],
  },
  {
    code: "QT-IN-OLD", name: "Incoming visual check (superseded by QT-IN-GEN)", stage: "INCOMING", sampling: "FIXED", n: 1,
    by: ADMIN, created: 300, revisions: [[260, "1 parameter changed"], [220, "1 added"], [180, "saved without changes"]], deactivated: 150,
    params: [
      { name: "Visual condition", kind: "VISUAL", expected: "No visible damage" },
      { name: "Documents received", kind: "PASS_FAIL", expected: "Invoice and test certificate" },
      { name: "Quantity counted", kind: "PASS_FAIL", expected: "Matches the delivery challan" },
    ],
  },
];

type Cell = number | boolean | string | null;
type InspectionDef = {
  template: string; refType: "GRN" | "JOBCARD"; refNo: string; grnId: number | null; jobcardId: number | null;
  date: Date; lot: number; inspector: string; remarks?: string;
  /** Readings per parameter name, one cell per sample (null = not taken yet). */
  cells: Record<string, Cell[]>;
  /** Finalise: the automatic result unless `result` overrides it (then `reason` is required). */
  finish?: { result?: "PASS" | "FAIL"; reason?: string };
};
type NcrDef = {
  date: Date; source: NcrSourceKey; checkId?: number | null; fromQc?: string | null; itemId?: number | null; partyId?: number | null;
  jobcardId?: number | null; description: string; defectType?: string; qty?: number; disposition?: NcrDisposition | null;
  rootCause?: string; correctiveAction?: string; preventiveAction?: string; costImpact?: number;
  owner: string; by: string; status: NcrStatus;
  /** [days after the NCR date, user email, audit action] after CREATE. A CLOSE event sets closedAt / closedById. */
  events?: [number, string, string][];
};

const DAY = 86_400_000;
const HOUR = 3_600_000;

export async function seedQualityTemplates(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  if (await prisma.qualityTemplate.count()) return; // already seeded (prisma/seed.ts clears these tables first)

  const notFuture = (d: Date) => (d.getTime() > Date.now() ? new Date(Date.now() - 5 * 60_000) : d);
  const after = (base: Date, ms: number) => notFuture(new Date(base.getTime() + ms));
  const userRows = await prisma.user.findMany({ where: { email: { in: [ADMIN, MANAGER, STAFF, PE, DH] } }, select: { id: true, email: true, name: true } });
  const people = new Map(userRows.map((u) => [u.email, u]));
  const fallback = people.get(ADMIN) ?? userRows[0];
  if (!fallback) return;
  const person = (email: string) => people.get(email) ?? fallback;
  const auditRows: { userEmail: string; action: string; entity: string; entityId: number; createdAt: Date }[] = [];
  const log = (email: string, action: string, entity: string, entityId: number, at: Date) => {
    auditRows.push({ userEmail: person(email).email, action: action.slice(0, 500), entity, entityId, createdAt: notFuture(at) });
  };

  /* ── templates ── */
  const categories = new Map((await prisma.itemCategory.findMany({ select: { id: true, name: true } })).map((c) => [c.name, c.id]));
  const processes = new Map((await prisma.process.findMany({ where: { isActive: true }, select: { id: true, code: true } })).map((p) => [p.code, p.id]));
  const templates = new Map<string, Awaited<ReturnType<typeof createTemplate>>>();

  async function createTemplate(def: TemplateDef, refs: { itemId: number | null; categoryId: number | null; processId: number | null }) {
    const t = parseTemplatePayload({
      code: def.code, name: def.name, stage: def.stage, ...refs, samplingMethod: def.sampling, sampleSize: def.n ?? null,
      samplePercent: def.percent ?? null, aqlLevel: def.aql ?? null, instructions: def.instructions ?? null, isActive: def.deactivated === undefined,
      parameters: def.params.map((p) => ({
        name: p.name, kind: p.kind ?? "NUMERIC", unit: p.unit ?? null, nominal: p.nominal ?? null, minValue: p.min ?? null, maxValue: p.max ?? null,
        expectedText: p.expected ?? null, method: p.method ?? null, instrument: p.instrument ?? null, isCritical: p.critical ?? false, isRequired: !p.optional,
      })),
    });
    const revisions = def.revisions ?? [];
    const createdAt = ctx.daysAgo(def.created);
    const changes = [...revisions.map(([ago]) => ago), ...(def.deactivated !== undefined ? [def.deactivated] : [])];
    const updatedAt = changes.length ? ctx.daysAgo(Math.min(...changes)) : createdAt;
    const row = await prisma.qualityTemplate.create({
      data: {
        code: t.code, name: t.name, stage: t.stage, itemId: t.itemId, categoryId: t.categoryId, processId: t.processId,
        samplingMethod: t.samplingMethod, sampleSize: t.sampleSize, samplePercent: t.samplePercent, aqlLevel: t.aqlLevel,
        instructions: t.instructions, isActive: t.isActive, revision: 1 + revisions.length, createdAt, updatedAt,
        parameters: {
          create: t.parameters.map((p) => ({
            sequence: p.sequence, name: p.name, kind: p.kind, unit: p.unit, nominal: p.nominal, minValue: p.minValue, maxValue: p.maxValue,
            expectedText: p.expectedText, method: p.method, instrument: p.instrument, isCritical: p.isCritical, isRequired: p.isRequired,
          })),
        },
      },
      include: { parameters: { orderBy: [{ sequence: "asc" }, { id: "asc" }] } },
    });
    // Revision history: the parameter count at r1 is today's count less what later revisions added.
    const count = (re: RegExp) => revisions.reduce((s, [, note]) => s + Number(re.exec(note)?.[1] ?? 0), 0);
    const atCreate = t.parameters.length - count(/(\d+) added/) + count(/(\d+) removed/);
    log(def.by, `CREATE r1 · ${atCreate} parameter${atCreate === 1 ? "" : "s"}`, "QualityTemplate", row.id, createdAt);
    revisions.forEach(([ago, note], i) => log(def.by, `REVISE r${i + 1}→r${i + 2}: ${note}`, "QualityTemplate", row.id, ctx.daysAgo(ago)));
    if (def.deactivated !== undefined) log(MANAGER, "DEACTIVATE", "QualityTemplate", row.id, ctx.daysAgo(def.deactivated));
    return row;
  }

  for (const def of TEMPLATES) {
    const itemId = def.item ? ctx.itemIds[def.item] ?? null : null;
    const categoryId = def.category ? categories.get(def.category) ?? null : null;
    const processId = def.process ? processes.get(def.process) ?? null : null;
    if ((def.item && !itemId) || (def.category && !categoryId) || (def.process && !processId)) continue; // master data missing: skip the plan
    templates.set(def.code, await createTemplate(def, { itemId, categoryId, processId }));
  }

  /* ── numbering ── */
  async function numbering(prefix: string, taken: (n: string) => Promise<boolean>) {
    let current = (await prisma.numberSequence.findUnique({ where: { key: `${prefix}-${ctx.YY}` } }))?.current ?? 0;
    let used = false;
    return {
      async next() {
        used = true;
        for (;;) {
          current += 1;
          const n = `${prefix}-${ctx.YY}-${String(current).padStart(5, "0")}`;
          if (!(await taken(n))) return n;
        }
      },
      async save() {
        if (used) await setSequence(ctx, prefix, current);
      },
    };
  }
  const qcNo = await numbering("QC", async (n) => Boolean(await prisma.qualityCheck.findUnique({ where: { number: n }, select: { id: true } })));
  const ncrNo = await numbering("NCR", async (n) => Boolean(await prisma.qualityNcr.findUnique({ where: { number: n }, select: { id: true } })));

  /* ── template inspections ── */
  const notifications: { userId: number; type: string; title: string; body: string | null; link: string; isRead: boolean; createdAt: Date }[] = [];
  const managers = await prisma.user.findMany({ where: { role: { in: ["ADMIN", "MANAGER"] }, isActive: true }, select: { id: true } });

  async function inspect(d: InspectionDef) {
    const t = templates.get(d.template);
    if (!t) return null;
    const res = samplingPlan(samplingOf(t), d.lot);
    if (!res.ok) throw new Error(`${d.template}: ${res.error}`);
    const { sampleSize: n, acceptanceNumber } = res.plan;
    const specs = t.parameters.map(paramSpecOf);
    const raw: RawReading[] = [];
    for (const [name, cells] of Object.entries(d.cells)) {
      const p = specs.find((x) => x.name === name);
      if (!p) throw new Error(`${d.template} has no parameter "${name}"`);
      if (cells.length > n) throw new Error(`${d.template} "${name}": ${cells.length} readings for a sample of ${n}`);
      cells.forEach((c, i) => {
        if (c === null) return;
        if (p.kind === "NUMERIC") raw.push({ parameterId: p.id, sampleNo: i + 1, value: typeof c === "number" ? c : String(c) });
        else if (p.kind === "TEXT") raw.push({ parameterId: p.id, sampleNo: i + 1, text: String(c) });
        else raw.push({ parameterId: p.id, sampleNo: i + 1, passFail: typeof c === "boolean" ? c : String(c) });
      });
    }
    const readings = prepareReadings(specs, raw, n);
    const evaluation = evaluateReadings(specs, readings, n, acceptanceNumber);
    const who = person(d.inspector);
    let result: "PENDING" | "PASS" | "FAIL" = "PENDING";
    let note: string | null = null;
    if (d.finish) {
      const final = d.finish.result ?? (evaluation.autoResult === "INCOMPLETE" ? null : evaluation.autoResult);
      if (!final) throw new Error(`${d.template}: readings incomplete, give an explicit result`);
      if (final !== evaluation.autoResult) {
        if ((d.finish.reason ?? "").trim().length < 5) throw new Error(`${d.template}: an override needs a reason`);
        note = overrideNote(evaluation.autoResult, final, d.date, who.name, d.finish.reason!.trim());
      }
      result = final;
    }
    const number = await qcNo.next();
    const qc = await prisma.qualityCheck.create({
      data: {
        number, date: d.date, refType: d.refType, refNo: d.refNo, grnId: d.grnId, jobcardId: d.jobcardId, result,
        inspector: who.name, inspectorId: who.id, remarks: [d.remarks, note].filter(Boolean).join("\n") || null,
        templateId: t.id, sampleSize: n, inspectedQty: d.lot,
        acceptedQty: result === "PENDING" ? null : result === "PASS" ? d.lot : 0,
        rejectedQty: result === "PENDING" ? null : result === "PASS" ? 0 : d.lot,
      },
    });
    const measuredAt = after(d.date, 2 * HOUR);
    if (readings.length) await prisma.qualityMeasurement.createMany({ data: readings.map((r) => ({ ...r, checkId: qc.id, createdAt: measuredAt })) });
    log(d.inspector, `CREATE · template ${t.code} r${t.revision} · n=${n}`, "QualityCheck", qc.id, after(d.date, HOUR));
    log(d.inspector, `MEASURE ${readings.length} reading${readings.length === 1 ? "" : "s"}`, "QualityCheck", qc.id, measuredAt);
    if (result !== "PENDING") {
      await prisma.qualityCheckLine.createMany({ data: summaryLines(specs, readings).map((l) => ({ ...l, qcId: qc.id })) });
      const auto = evaluation.autoResult;
      log(d.inspector, note ? `RESULT_OVERRIDE ${auto}→${result}: ${d.finish!.reason!.trim()}` : `RESULT ${result} (auto)`, "QualityCheck", qc.id, after(d.date, 3 * HOUR));
      if (result === "FAIL") {
        for (const m of managers) {
          notifications.push({
            userId: m.id, type: "INFO", title: `${number} failed inspection`, body: `${d.refType} ${d.refNo} · ${evaluation.reasons[0] ?? ""}`.slice(0, 300),
            link: `/quality/${qc.id}`, isRead: true, createdAt: after(d.date, 3 * HOUR),
          });
        }
      }
    }
    return { id: qc.id, number, result };
  }

  const rb40 = ctx.itemIds["RB-40-SS316"];
  const grn = rb40
    ? await prisma.gRN.findFirst({
        where: { vendorWorkOrderId: null, lines: { some: { itemId: rb40 } } },
        orderBy: [{ date: "desc" }, { id: "desc" }],
        select: { id: true, number: true, date: true, partyId: true, lines: { where: { itemId: rb40 }, select: { qty: true } } },
      })
    : null;
  const fl50 = ctx.itemIds["FG-FLANGE-DN50-SS304"];
  const flangeJob = fl50
    ? await prisma.jobcard.findFirst({ where: { itemId: fl50, status: "IN_PROGRESS" }, orderBy: { id: "desc" }, select: { id: true, number: true, date: true, qtyProduced: true, qtyOrdered: true } })
    : null;
  const flangeLot = flangeJob ? Number(flangeJob.qtyProduced) || Number(flangeJob.qtyOrdered) : 0;

  // 1) Incoming SS316 bars: bar 3 is from another heat and reads Mo 1.82 % (critical NG → FAIL, whole lot rejected).
  const barLot = grn ? grn.lines.reduce((s, l) => s + Number(l.qty), 0) : 0;
  const barQc = grn && barLot > 0
    ? await inspect({
        template: "QT-IN-RB40-316", refType: "GRN", refNo: grn.number, grnId: grn.id, jobcardId: null, date: after(grn.date, DAY), lot: barLot, inspector: STAFF,
        remarks: "Bar 3 carries heat H-23590, not H-24817 as on the mill certificate. Consignment kept in the rejection bay.",
        cells: {
          "Diameter": [40.12, 40.08, 40.15, 40.1, 40.06],
          "Mo content": [2.12, 2.08, 1.82, 2.15, 2.1],
          "Straightness": [0.6, 0.8, 0.5, 1.1, 0.7],
          "Surface condition": [true, true, true, true, true],
          "Mill test certificate": [true, true, true, true, true],
          "Heat number": ["H-24817", "H-24817", "H-23590", "H-24817", "H-24817"],
        },
        finish: {},
      })
    : null;

  // 2) In-process boring (lathe) check: chatter on sample 2 gives an automatic FAIL (c = 0); the engineer overrides to PASS.
  const turnQc = flangeJob && flangeLot > 0
    ? await inspect({
        template: "QT-IP-TURN", refType: "JOBCARD", refNo: flangeJob.number, grnId: null, jobcardId: flangeJob.id,
        date: notFuture(new Date(Math.max(flangeJob.date.getTime() + DAY, ctx.daysAgo(6).getTime()))), lot: flangeLot, inspector: PE,
        remarks: "Boring setup on LATHE-04: sample 1 first-off, 2 mid-run, 3 last-off.",
        cells: {
          "Critical diameters per drawing": [true, true, true],
          "Lengths and steps per drawing": [true, true, true],
          "Surface roughness Ra": [1.9, 2.3, 2.1],
          "Chamfers and edge breaks": [true, true, true],
          "Chatter / tool marks": [true, false, true],
          "Gauge used": ["BG-50-02", "BG-50-02", "BG-50-02"],
        },
        finish: { result: "PASS", reason: "Chatter on sample 2 is on the back face that grooving removes (0.5 mm stock left); insert changed before the run continued" },
      })
    : null;

  // 3) Final inspection of the flanges made so far (40 → AQL II / 2.5 gives 5 samples): 3 measured, the rest still to do.
  if (flangeJob && flangeLot > 0) {
    await inspect({
      template: "QT-FIN-FL50", refType: "JOBCARD", refNo: flangeJob.number, grnId: null, jobcardId: flangeJob.id,
      date: notFuture(ctx.daysAgo(1)), lot: flangeLot, inspector: STAFF,
      remarks: `First ${flangeLot} of the ${Number(flangeJob.qtyOrdered)}-piece order. The remaining samples after deburring.`,
      cells: {
        "Bore diameter": [50.02, 49.98, 50.04, 50.01],
        "Bolt circle (PCD)": [125.01, 124.99, 125.02, 125],
        "Flange thickness": [18.05, 17.96, 18.1],
        "Face roughness Ra": [2.2, 2.6, 1.9],
        "Burrs and dents": [true, true, true],
        "Marking": [true, true, true],
      },
    });
  }
  await qcNo.save();

  /* ── NCRs ── */
  const gear = ctx.itemIds["FG-GEAR-BLANK-EN19"];
  const gearJob = gear ? await prisma.jobcard.findFirst({ where: { itemId: gear }, orderBy: { id: "desc" }, select: { id: true, number: true, partyId: true, qtyProduced: true } }) : null;
  const gearQc = gearJob ? await prisma.qualityCheck.findFirst({ where: { refType: "JOBCARD", refNo: gearJob.number, result: "FAIL" }, orderBy: { id: "desc" }, select: { id: true, number: true, date: true } }) : null;
  const shaft = ctx.itemIds["FG-SHAFT-EN8-40"];
  const koyna = ctx.partyIds["C-0002"];
  const shaftJob = shaft && koyna ? await prisma.jobcard.findFirst({ where: { itemId: shaft, partyId: koyna }, orderBy: { id: "asc" }, select: { id: true, number: true } }) : null;

  const ncrs: NcrDef[] = [];
  if (gearJob && gearQc) {
    ncrs.push({
      date: after(gearQc.date, DAY), source: "IN_PROCESS", checkId: gearQc.id, fromQc: gearQc.number, itemId: gear, partyId: gearJob.partyId, jobcardId: gearJob.id,
      description: `Hardness 35 HRC against 38–42 HRC and tooth profile outside DIN 8 on the gear blanks of ${gearJob.number}.`,
      defectType: "Hardness / heat treatment", qty: Number(gearJob.qtyProduced) || 0, disposition: "REWORK",
      rootCause: "The tempering set point on HT-FURNACE was 40 °C above the EN19 heat-treatment sheet after the controller was replaced; the setting was not re-verified.",
      correctiveAction: "Re-harden and temper the blanks to sheet HT-EN19-02, check hardness on every piece, re-hob the tooth profile after heat treatment.",
      costImpact: 6800, owner: PE, by: MANAGER, status: "IN_PROGRESS",
      events: [[1, PE, "START"], [2, PE, "UPDATE"]],
    });
  }
  if (shaft && koyna) {
    ncrs.push({
      date: ctx.daysAgo(20), source: "CUSTOMER_COMPLAINT", itemId: shaft, partyId: koyna, jobcardId: shaftJob?.id ?? null,
      description: "Koyna Hydraulics returned 3 shafts: keyway width 12.06 mm against 12 N9 (11.957–12.000 mm), the hubs would not seat on assembly.",
      defectType: "Dimensional", qty: 3, disposition: "SCRAP",
      rootCause: "A worn 12 mm slot drill on MILL-03 was used past its life; the setup sheet had no tool-life limit and the keyway was checked on the first piece only.",
      correctiveAction: "3 replacement shafts machined from stock and delivered; cutter replaced; shafts in stock re-checked for keyway width (all within limits).",
      preventiveAction: "Tool-life limit of 400 keyways on the MILL-03 setup sheet; keyway width made a critical parameter of final template QT-FIN-SHAFT (AQL 1.0).",
      costImpact: 4500, owner: MANAGER, by: MANAGER, status: "CLOSED",
      events: [[1, MANAGER, "START"], [6, MANAGER, "UPDATE"], [15, MANAGER, "CLOSE · SCRAP"]],
    });
  }
  if (barQc && grn) {
    ncrs.push({
      date: after(grn.date, DAY + 4 * HOUR), source: "INCOMING", checkId: barQc.id, fromQc: barQc.number, itemId: rb40, partyId: grn.partyId,
      description: "Bar 3 of the 5 sampled reads Mo 1.82 % (spec 2.0–3.0 %) and carries heat H-23590 instead of H-24817 on the mill certificate: mixed heat in the SS316 consignment.",
      defectType: "Material / grade", qty: barLot, disposition: "RETURN_TO_VENDOR",
      rootCause: "The supplier bundled bars from two heats; their dispatch PMI covers one bar per bundle.",
      correctiveAction: `All ${barLot} bars kept in the rejection bay and returned against a debit note; replacement requested from a single certified heat.`,
      preventiveAction: "PMI on every bar from this supplier for the next three SS316 deliveries.",
      owner: MANAGER, by: STAFF, status: "IN_PROGRESS",
      events: [[1, MANAGER, "START"]],
    });
  }
  if (flangeJob && turnQc) {
    ncrs.push({
      date: notFuture(ctx.daysAgo(2)), source: "AUDIT", checkId: turnQc.id, fromQc: turnQc.number, itemId: fl50, jobcardId: flangeJob.id,
      description: `Internal audit: bore gauge BG-50-02 used for in-process check ${turnQc.number} on ${flangeJob.number} was 12 days past its calibration due date.`,
      defectType: "Documentation", qty: 0, owner: DH, by: MANAGER, status: "OPEN",
    });
  }
  ncrs.sort((a, b) => a.date.getTime() - b.date.getTime());
  for (const n of ncrs) {
    const number = await ncrNo.next();
    const owner = person(n.owner);
    const creator = person(n.by);
    const close = n.events?.find(([, , action]) => action.startsWith("CLOSE"));
    const row = await prisma.qualityNcr.create({
      data: {
        number, date: n.date, source: n.source, checkId: n.checkId ?? null, itemId: n.itemId ?? null, partyId: n.partyId ?? null,
        jobcardId: n.jobcardId ?? null, description: n.description, defectType: n.defectType ?? null, qty: n.qty ?? 0,
        disposition: n.disposition ?? null, rootCause: n.rootCause ?? null, correctiveAction: n.correctiveAction ?? null,
        preventiveAction: n.preventiveAction ?? null, costImpact: n.costImpact ?? null, ownerId: owner.id, status: n.status,
        closedAt: close ? after(n.date, close[0] * DAY) : null, closedById: close ? person(close[1]).id : null, createdById: creator.id,
        createdAt: n.date, updatedAt: after(n.date, (n.events?.at(-1)?.[0] ?? 0) * DAY),
      },
    });
    log(n.by, `CREATE${n.fromQc ? ` from ${n.fromQc}` : ""}`, "QualityNcr", row.id, n.date);
    for (const [days, email, action] of n.events ?? []) log(email, action, "QualityNcr", row.id, after(n.date, days * DAY + HOUR));
    if (owner.id !== creator.id) {
      notifications.push({
        userId: owner.id, type: "ASSIGNMENT", title: `NCR ${number} assigned to you`, body: n.description.slice(0, 200),
        link: `/quality-templates/ncr/${row.id}`, isRead: n.status !== "OPEN", createdAt: n.date,
      });
    }
  }
  await ncrNo.save();

  if (auditRows.length) await prisma.auditLog.createMany({ data: auditRows });
  if (notifications.length) await prisma.notification.createMany({ data: notifications });
}
