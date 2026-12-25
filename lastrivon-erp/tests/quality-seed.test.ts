import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { ncrCloseBlockers } from "../src/lib/qualityTemplates";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * The quality demo seed on a small fixture that mirrors the rows it builds on in prisma/seed.ts: it must
 * pass the same template validation as the API, leave inspections the API can continue, keep the
 * number sequences ahead of the seeded documents and be a no-op when run twice.
 */

const EMAILS = {
  admin: ["admin@shreeforge.example.com", "ADMIN"],
  manager: ["manager@shreeforge.example.com", "MANAGER"],
  staff: ["staff@shreeforge.example.com", "STAFF"],
  pe: ["pe.rahul@shreeforge.example.com", "PROJECT_ENGINEER"],
  dh: ["dh.suresh@shreeforge.example.com", "DEPARTMENT_HEAD"],
} as const;

describe("quality demo seed", () => {
  let db: TestDb;
  let api: typeof import("../src/server/api/qualityTemplates");
  const users: Record<string, SessionUser> = {};
  const ids: Record<string, number> = {};
  let ctx: import("../prisma/seeds/types").SeedCtx;

  before(async () => {
    db = await setupPrismaTestDb();
    const { prisma } = db;
    api = await import("../src/server/api/qualityTemplates");
    const { seedQualityTemplates } = await import("../prisma/seeds/qualityTemplates");

    const byEmail: Record<string, number> = {};
    for (const [key, [email, role]] of Object.entries(EMAILS)) {
      const row = await prisma.user.create({ data: { email, name: `Seed ${key}`, role, passwordHash: "unused" } });
      byEmail[email] = row.id;
      users[key] = { id: row.id, email: row.email, name: row.name, role: row.role, departmentId: null, partyId: null } as SessionUser;
    }
    const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
    const cat = async (name: string) => (await prisma.itemCategory.create({ data: { name } })).id;
    const roundBar = await cat("Round Bar");
    const finished = await cat("Finished Goods");
    await cat("Consumables");
    const item = async (code: string, categoryId: number) => (await prisma.item.create({ data: { code, name: code, categoryId, uomId: pcs.id } })).id;
    const itemIds = {
      "RB-40-SS316": await item("RB-40-SS316", roundBar),
      "FG-FLANGE-DN50-SS304": await item("FG-FLANGE-DN50-SS304", finished),
      "FG-SHAFT-EN8-40": await item("FG-SHAFT-EN8-40", finished),
      "FG-GEAR-BLANK-EN19": await item("FG-GEAR-BLANK-EN19", finished),
    };
    const party = async (code: string, type: "CUSTOMER" | "SUPPLIER") => (await prisma.party.create({ data: { code, name: code, type } })).id;
    const partyIds = { "C-0002": await party("C-0002", "CUSTOMER"), "C-0008": await party("C-0008", "CUSTOMER"), "C-0011": await party("C-0011", "CUSTOMER"), "S-0004": await party("S-0004", "SUPPLIER") };
    await prisma.process.create({ data: { code: "TURN", name: "Turning" } });
    ids.grn = (await prisma.gRN.create({
      data: { number: "GRN-26-00005", date: new Date("2026-12-09"), partyId: partyIds["S-0004"], status: "PENDING", lines: { create: [{ itemId: itemIds["RB-40-SS316"], qty: 40, rate: 320 }] } },
    })).id;
    const job = (number: string, date: string, partyId: number, itemId: number, qtyOrdered: number, qtyProduced: number, status: "COMPLETED" | "IN_PROGRESS") =>
      prisma.jobcard.create({ data: { number, date: new Date(date), partyId, itemId, itemDescription: number, qtyOrdered, qtyProduced, status } });
    ids.shaftJob = (await job("JC-26-00002", "2026-10-15", partyIds["C-0002"], itemIds["FG-SHAFT-EN8-40"], 40, 40, "COMPLETED")).id;
    const gearJob = await job("JC-26-00007", "2026-11-27", partyIds["C-0008"], itemIds["FG-GEAR-BLANK-EN19"], 15, 8, "IN_PROGRESS");
    ids.flangeJob = (await job("JC-26-00008", "2026-12-03", partyIds["C-0011"], itemIds["FG-FLANGE-DN50-SS304"], 80, 40, "IN_PROGRESS")).id;
    // Older free-form checks; the sequence lags one number behind to prove the seed skips numbers in use.
    ids.gearQc = (await prisma.qualityCheck.create({
      data: { number: "QC-26-00004", date: new Date("2026-11-29"), refType: "JOBCARD", refNo: gearJob.number, result: "FAIL", inspector: "R. Patil", lines: { create: [{ parameter: "Hardness HRC", expected: "38-42 HRC", actual: "35 HRC", result: "FAIL" }] } },
    })).id;
    await prisma.qualityCheck.create({ data: { number: "QC-26-00005", date: new Date("2026-12-06"), refType: "GRN", refNo: "GRN-26-00005", result: "PENDING", inspector: "R. Patil" } });
    await prisma.numberSequence.create({ data: { key: "QC-26", current: 4 } });

    ctx = {
      prisma, YY: "26", D: (s: string) => new Date(s), daysAgo: (n: number) => new Date(Date.now() - n * 86_400_000),
      users: byEmail, partyIds, itemIds, whIds: {}, deptIds: {},
    };
    await seedQualityTemplates(ctx);
  });

  after(async () => {
    await db?.cleanup();
  });

  it("creates every template through the API rules, with revision history", async () => {
    const { prisma } = db;
    const rows = await prisma.qualityTemplate.findMany({ include: { parameters: true }, orderBy: { code: "asc" } });
    assert.equal(rows.length, 11);
    const by = new Map(rows.map((t) => [t.code, t]));
    assert.equal(by.get("QT-IN-OLD")?.isActive, false);
    assert.equal(by.get("QT-IN-OLD")?.revision, 4);
    assert.equal(by.get("QT-FIN-FL50")?.revision, 3);
    assert.equal(by.get("QT-FIN-FL50")?.aqlLevel, "II/2.5");
    assert.equal(by.get("QT-IN-RB40-316")?.sampleSize, 5);
    assert.deepEqual(by.get("QT-FIN-FL50")?.parameters.map((p) => p.sequence).sort((a, b) => a - b), [10, 20, 30, 40, 50, 60]);
    // Every stage has an active general fallback.
    for (const stage of ["INCOMING", "IN_PROCESS", "FINAL", "PRE_DISPATCH"]) {
      assert.ok(rows.some((t) => t.isActive && t.stage === stage && !t.itemId && !t.categoryId && !t.processId), `${stage} fallback`);
    }
    for (const t of rows) {
      const history = await prisma.auditLog.findMany({ where: { entity: "QualityTemplate", entityId: t.id }, orderBy: { createdAt: "asc" } });
      assert.match(history[0]!.action, /^CREATE r1 · \d+ parameters?$/, t.code);
      assert.equal(history.filter((a) => a.action.startsWith("REVISE")).length, t.revision - 1, `${t.code} revisions`);
    }
    // The ranking the inspection pages use picks the item plan first.
    const match = await api.matchTemplates({ itemId: ctx.itemIds["RB-40-SS316"]!, stage: "INCOMING" });
    assert.deepEqual(match.candidates.map((c) => c.code), ["QT-IN-RB40-316", "QT-IN-RB", "QT-IN-GEN"]);
  });

  it("records the three inspections like the API would and continues the QC numbering", async () => {
    const { prisma } = db;
    const qcs = await prisma.qualityCheck.findMany({ where: { templateId: { not: null } }, orderBy: { id: "asc" }, include: { lines: true, template: { select: { code: true } } } });
    assert.deepEqual(qcs.map((q) => [q.number, q.template?.code, q.result]), [
      ["QC-26-00006", "QT-IN-RB40-316", "FAIL"], ["QC-26-00007", "QT-IP-TURN", "PASS"], ["QC-26-00008", "QT-FIN-FL50", "PENDING"],
    ]);
    assert.equal((await prisma.numberSequence.findUniqueOrThrow({ where: { key: "QC-26" } })).current, 8);

    const [bars, turning, flanges] = qcs;
    assert.equal(bars!.grnId, ids.grn);
    assert.equal(Number(bars!.rejectedQty), 40);
    assert.equal(Number(bars!.acceptedQty), 0);
    assert.equal(bars!.lines.length, 6);
    assert.equal(bars!.lines.find((l) => l.parameter === "Mo content (%)")?.result, "FAIL");
    const barView = await api.inspectionView(bars!.id, users.admin!);
    assert.equal(barView.planError, null);
    assert.equal(barView.evaluation?.autoResult, "FAIL");
    assert.match(barView.evaluation?.reasons[0] ?? "", /Critical parameter NG: Mo content \(sample 3\)/);

    // The in-process check: the readings fail it (chatter, c = 0), the engineer's override is in the remarks and the audit.
    const turnView = await api.inspectionView(turning!.id, users.admin!);
    assert.equal(turnView.evaluation?.autoResult, "FAIL");
    assert.match(turning!.remarks ?? "", /Result overridden from FAIL to PASS by \d{4}-\d{2}-\d{2} Seed pe: Chatter/);
    const override = await prisma.auditLog.findFirst({ where: { entity: "QualityCheck", entityId: turning!.id, action: { startsWith: "RESULT_OVERRIDE FAIL→PASS:" } } });
    assert.equal(override?.userEmail, EMAILS.pe[0]);
    assert.equal(turning!.jobcardId, ids.flangeJob);

    // The final inspection is still open: 5 samples (AQL II / 2.5, lot 40), readings missing, and the API can finish it.
    const view = await api.inspectionView(flanges!.id, users.staff!);
    assert.equal(view.qc.sampleSize, 5);
    assert.equal(view.plan?.acceptanceNumber, 0);
    assert.equal(view.evaluation?.autoResult, "INCOMPLETE");
    assert.equal(view.evaluation?.missingCount, 10);
    const t = await prisma.qualityTemplate.findUniqueOrThrow({ where: { id: flanges!.templateId! }, include: { parameters: true } });
    const have = await prisma.qualityMeasurement.findMany({ where: { checkId: flanges!.id } });
    const cells: Record<string, unknown>[] = have.map((m) => ({ parameterId: m.parameterId, sampleNo: m.sampleNo, value: m.numericValue === null ? null : Number(m.numericValue), passFail: m.passFail }));
    for (const p of t.parameters) {
      for (let s = 1; s <= 5; s++) {
        if (have.some((m) => m.parameterId === p.id && m.sampleNo === s)) continue;
        cells.push(p.kind === "NUMERIC" ? { parameterId: p.id, sampleNo: s, value: Number(p.nominal ?? p.maxValue) } : { parameterId: p.id, sampleNo: s, passFail: true });
      }
    }
    const res = await api.evaluateInspection(flanges!.id, { measurements: cells }, users.staff!);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.result, "PASS");
    assert.equal(body.acceptedQty, 40);
  });

  it("raises NCRs in every status, numbered by date, with complete CAPA on the closed one", async () => {
    const { prisma } = db;
    const ncrs = await prisma.qualityNcr.findMany({ orderBy: { number: "asc" } });
    assert.deepEqual(ncrs.map((n) => [n.number, n.source, n.status]), [
      ["NCR-26-00001", "IN_PROCESS", "IN_PROGRESS"], ["NCR-26-00002", "CUSTOMER_COMPLAINT", "CLOSED"],
      ["NCR-26-00003", "INCOMING", "IN_PROGRESS"], ["NCR-26-00004", "AUDIT", "OPEN"],
    ]);
    for (let i = 1; i < ncrs.length; i++) assert.ok(ncrs[i]!.date >= ncrs[i - 1]!.date, "numbers follow the dates");
    assert.equal((await prisma.numberSequence.findUniqueOrThrow({ where: { key: "NCR-26" } })).current, 4);
    const [gear, complaint, bars, audit] = ncrs;
    assert.equal(gear!.checkId, ids.gearQc);
    assert.equal(gear!.disposition, "REWORK");
    assert.equal(complaint!.jobcardId, ids.shaftJob);
    assert.deepEqual(ncrCloseBlockers(complaint!), []);
    assert.ok(complaint!.closedAt && complaint!.closedById === users.manager!.id);
    assert.equal(bars!.disposition, "RETURN_TO_VENDOR");
    assert.equal(bars!.partyId, ctx.partyIds["S-0004"]);
    assert.equal(Number(bars!.qty), 40);
    assert.equal(audit!.ownerId, users.dh!.id);
    // Owners other than the author were notified; scoped owners see their NCR through the API.
    const assigned = await prisma.notification.findMany({ where: { type: "ASSIGNMENT", link: { startsWith: "/quality-templates/ncr/" } } });
    assert.equal(assigned.length, 3);
    const mine = await (await api.listNcrs(users.dh!, new URLSearchParams())).json();
    assert.ok(mine.some((n: { number: string }) => n.number === audit!.number));
  });

  it("does nothing when run a second time", async () => {
    const { prisma } = db;
    const before = [await prisma.qualityTemplate.count(), await prisma.qualityCheck.count(), await prisma.qualityNcr.count(), await prisma.auditLog.count()];
    const { seedQualityTemplates } = await import("../prisma/seeds/qualityTemplates");
    await seedQualityTemplates(ctx);
    assert.deepEqual([await prisma.qualityTemplate.count(), await prisma.qualityCheck.count(), await prisma.qualityNcr.count(), await prisma.auditLog.count()], before);
  });
});
