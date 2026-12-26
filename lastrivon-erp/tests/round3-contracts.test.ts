import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round-3 foundation contracts (S0): the shared helpers every round-3 module builds on, the ext and
 * seed registries, and the new permission rows. Runs on a database built from prisma/migrations with
 * no seed, so every default asserted here comes from SQL.
 */

type Role = SessionUser["role"];
type HttpLike = { status?: number; message?: string };

function rejectsWith(status: number, pattern: RegExp) {
  return (e: unknown) => {
    const err = e as HttpLike;
    assert.equal(err.status, status, `expected HTTP ${status}, got ${err.status}: ${err.message}`);
    assert.match(String(err.message), pattern);
    return true;
  };
}

describe("round 3 foundation contracts", () => {
  let db: TestDb;
  let controls: typeof import("../src/lib/controls");
  let grants: typeof import("../src/lib/grants");
  let wk: typeof import("../src/lib/warehouseKind");
  let gate: typeof import("../src/lib/projectGate");
  let refs: typeof import("../src/lib/stockRefTypes");
  let trail: typeof import("../src/lib/auditTrail");
  let api: typeof import("../src/lib/api");
  let format: typeof import("../src/lib/format");
  const u = {} as Record<"admin" | "mgr" | "staff" | "pe" | "dh" | "op" | "vendor" | "inactive", SessionUser>;
  let companyId = 0;

  before(async () => {
    db = await setupPrismaTestDb();
    controls = await import("../src/lib/controls");
    grants = await import("../src/lib/grants");
    wk = await import("../src/lib/warehouseKind");
    gate = await import("../src/lib/projectGate");
    refs = await import("../src/lib/stockRefTypes");
    trail = await import("../src/lib/auditTrail");
    api = await import("../src/lib/api");
    format = await import("../src/lib/format");
    const roles: [keyof typeof u, Role, boolean][] = [
      ["admin", "ADMIN", true], ["mgr", "MANAGER", true], ["staff", "STAFF", true], ["pe", "PROJECT_ENGINEER", true],
      ["dh", "DEPARTMENT_HEAD", true], ["op", "OPERATOR", true], ["vendor", "VENDOR", true], ["inactive", "STAFF", false],
    ];
    for (const [key, role, isActive] of roles) {
      const row = await db.prisma.user.create({ data: { email: `${key}@r3.test`, name: `R3 ${key}`, passwordHash: "unused", role, isActive } });
      u[key] = { id: row.id, email: row.email, name: row.name, role };
    }
  });

  after(async () => {
    await db?.cleanup();
  });

  /* ───────── controls ───────── */

  it("getControls: defaults without a Company row, SQL defaults on a fresh Company row", async () => {
    const none = await controls.getControls();
    assert.deepEqual(none, { ...controls.CONTROL_DEFAULTS });
    assert.equal(none.companyId, null);
    assert.equal(controls.CONTROL_FLAGS.length, 16);
    for (const f of controls.CONTROL_FLAGS) assert.equal(none[f], false, f);
    assert.equal(Object.isFrozen(controls.CONTROL_DEFAULTS), true);

    companyId = (await db.prisma.company.create({ data: { name: "R3 Test Works", gstin: "27AAAAA0000A1Z5" } })).id;
    const c = await controls.getControls(db.prisma);
    assert.equal(c.companyId, companyId);
    for (const f of controls.CONTROL_FLAGS) assert.equal(c[f], false, `${f} defaults off`);
    assert.equal(c.poApprovalLimit, null);
    assert.equal(c.matchRateTolerancePct, 2);
    assert.equal(c.productionTolerancePct, 10);
    assert.equal(c.overheadPct, 0);
    assert.equal(c.fyStartMonth, 4);
    assert.equal(c.booksLockedUntil, null);
    assert.equal(c.bankAccountNo, null);
    assert.equal(c.upiId, null);
    assert.equal(await controls.controlOn("enforceQcGate"), false);

    await db.prisma.company.update({ where: { id: companyId }, data: { enforceQcGate: true, poApprovalLimit: 123456.5, overheadPct: 12.5 } });
    const on = await controls.getControls();
    assert.equal(on.enforceQcGate, true);
    assert.equal(on.poApprovalLimit, 123456.5);
    assert.equal(typeof on.poApprovalLimit, "number");
    assert.equal(on.overheadPct, 12.5);
    await db.prisma.company.update({ where: { id: companyId }, data: { enforceQcGate: false, poApprovalLimit: null, overheadPct: 0 } });
  });

  it("fyOf / fyRange: Indian April FY by IST day, January FY, bad labels 422", () => {
    assert.equal(controls.fyOf(new Date("2026-04-01T00:00:00.000Z")), "2026-27");
    assert.equal(controls.fyOf("2027-03-31"), "2026-27");
    assert.equal(controls.fyOf("2026-03-31"), "2025-26");
    // 2026-03-31 19:00 UTC is 1 April 00:30 in India.
    assert.equal(controls.fyOf(new Date("2026-03-31T19:00:00.000Z")), "2026-27");
    assert.equal(controls.fyOf(new Date("2026-03-31T18:00:00.000Z")), "2025-26");
    assert.equal(controls.fyOf("2099-12-31"), "2099-00");
    assert.equal(controls.fyOf("2026-06-15", 1), "2026");
    assert.equal(controls.fyOf("2026-06-15", 7), "2025-26");
    assert.equal(controls.fyOf("2026-07-01", 7), "2026-27");

    const r = controls.fyRange("2026-27");
    assert.equal(r.label, "2026-27");
    assert.equal(r.from.toISOString(), "2026-04-01T00:00:00.000Z");
    assert.equal(r.to.toISOString(), "2027-03-31T00:00:00.000Z");
    assert.equal(r.toExclusive.toISOString(), "2027-04-01T00:00:00.000Z");
    assert.equal(controls.fyRange("2026").label, "2026-27");
    const jan = controls.fyRange("2026", 1);
    assert.equal(jan.label, "2026");
    assert.equal(jan.from.toISOString(), "2026-01-01T00:00:00.000Z");
    assert.equal(jan.to.toISOString(), "2026-12-31T00:00:00.000Z");
    assert.equal(controls.fyRange("2027-28").to.toISOString(), "2028-03-31T00:00:00.000Z");
    for (const bad of ["2026-28", "26-27", "FY2026", "", "2026-2027"]) {
      assert.throws(() => controls.fyRange(bad), rejectsWith(422, /not a financial year/), bad);
    }
    assert.throws(() => controls.fyRange("2026-27", 1), rejectsWith(422, /not a financial year/));
    assert.throws(() => controls.fyOf("2026-01-01", 13), rejectsWith(422, /start month/));
    assert.throws(() => controls.fyOf("not a date"), rejectsWith(422, /Invalid date/));
  });

  it("assertBooksOpen: no-op without a lock; 409 on or before the locked IST day", async () => {
    await controls.assertBooksOpen(new Date("2020-01-01T00:00:00.000Z"));
    await controls.assertBooksOpen(null);
    await db.prisma.company.update({ where: { id: companyId }, data: { booksLockedUntil: new Date("2026-03-31T00:00:00.000Z") } });
    await assert.rejects(controls.assertBooksOpen(new Date("2026-03-31T00:00:00.000Z")), rejectsWith(409, /^Books are locked up to 31-03-2026$/));
    await assert.rejects(controls.assertBooksOpen("2025-11-02", db.prisma), rejectsWith(409, /Books are locked up to 31-03-2026/));
    await assert.rejects(controls.assertBooksOpen(new Date("2026-03-31T18:00:00.000Z")), rejectsWith(409, /31-03-2026/));
    await controls.assertBooksOpen(new Date("2026-03-31T19:00:00.000Z")); // already 1 April in India
    await controls.assertBooksOpen("2026-04-01");
    assert.equal(controls.isBooksLocked("2026-03-31", new Date("2026-03-31T00:00:00.000Z")), true);
    assert.equal(controls.isBooksLocked("2026-04-01", new Date("2026-03-31T00:00:00.000Z")), false);
    assert.equal(controls.isBooksLocked("2026-04-01", null), false);
    await db.prisma.company.update({ where: { id: companyId }, data: { booksLockedUntil: null } });
    await controls.assertBooksOpen(new Date("2026-03-31T00:00:00.000Z"));
  });

  /* ───────── grants ───────── */

  it("hasGrant: 7-role matrix, DB-fresh, fails closed", async () => {
    assert.deepEqual([...grants.GRANTS], [
      "APPROVE_INDENT", "APPROVE_PO", "APPROVE_BOM", "RELEASE_WO", "QC_SIGNOFF", "APPROVE_STOCK_ENTRY", "CREDIT_OVERRIDE", "APPROVE_PROJECT",
    ]);
    for (const g of grants.GRANTS) assert.ok(grants.GRANT_LABELS[g] && grants.GRANT_HINTS[g], g);
    // Nobody but ADMIN / MANAGER holds anything before UserGrant rows exist.
    for (const g of grants.GRANTS) {
      assert.equal(await grants.hasGrant(u.admin, g), true, `ADMIN ${g}`);
      assert.equal(await grants.hasGrant(u.mgr, g), true, `MANAGER ${g}`);
      for (const k of ["staff", "pe", "dh", "op", "vendor", "inactive"] as const) {
        assert.equal(await grants.hasGrant(u[k], g), false, `${k} ${g}`);
      }
    }
    const give = (userId: number, grant: (typeof grants.GRANTS)[number], limitAmount?: number) =>
      db.prisma.userGrant.create({ data: { userId, grant, limitAmount, grantedById: u.admin.id } });
    await give(u.staff.id, "APPROVE_PO", 500000);
    await give(u.staff.id, "APPROVE_INDENT");
    await give(u.pe.id, "RELEASE_WO");
    await give(u.pe.id, "APPROVE_BOM");
    await give(u.dh.id, "APPROVE_INDENT");
    await give(u.op.id, "QC_SIGNOFF"); // never effective for OPERATOR
    await give(u.vendor.id, "APPROVE_PO"); // never effective for VENDOR
    await give(u.inactive.id, "APPROVE_INDENT"); // inactive users hold nothing

    assert.equal(await grants.hasGrant(u.staff, "APPROVE_PO"), true);
    assert.equal(await grants.hasGrant(u.staff, "APPROVE_INDENT"), true);
    assert.equal(await grants.hasGrant(u.staff, "QC_SIGNOFF"), false);
    assert.equal(await grants.hasGrant(u.pe, "RELEASE_WO"), true);
    assert.equal(await grants.hasGrant(u.pe, "APPROVE_PO"), false);
    assert.equal(await grants.hasGrant(u.dh, "APPROVE_INDENT"), true);
    assert.equal(await grants.hasGrant(u.op, "QC_SIGNOFF"), false);
    assert.equal(await grants.hasGrant(u.vendor, "APPROVE_PO"), false);
    assert.equal(await grants.hasGrant(u.inactive, "APPROVE_INDENT"), false);
    assert.equal(await grants.hasGrant({ id: 987654 }, "APPROVE_INDENT"), false);
    assert.equal(await grants.hasGrant({ id: 0 }, "APPROVE_INDENT"), false);
    // The session role is ignored: the DB role decides.
    assert.equal(await grants.hasGrant({ ...u.op, role: "ADMIN" } as SessionUser, "QC_SIGNOFF"), false);
    // DB-fresh: deactivating takes effect immediately.
    await db.prisma.user.update({ where: { id: u.dh.id }, data: { isActive: false } });
    assert.equal(await grants.hasGrant(u.dh, "APPROVE_INDENT"), false);
    await db.prisma.user.update({ where: { id: u.dh.id }, data: { isActive: true } });
    assert.equal(await grants.hasGrant(u.dh, "APPROVE_INDENT"), true);
  });

  it("APPROVE_PO limits: min(personal, company); MANAGER company cap only; ADMIN uncapped", async () => {
    const po = (user: SessionUser, amount: number) => grants.hasGrant(user, "APPROVE_PO", db.prisma, { amount });
    // No company cap.
    assert.equal(await po(u.staff, 500000), true);
    assert.equal(await po(u.staff, 500000.004), true); // money epsilon
    assert.equal(await po(u.staff, 500001), false);
    assert.equal(await po(u.mgr, 50_000_000), true);
    assert.equal(await po(u.admin, 50_000_000), true);
    assert.equal(await grants.hasGrant(u.staff, "APPROVE_PO"), true, "no amount: holds the grant");
    await assert.rejects(grants.assertGrant(u.staff, "APPROVE_PO", db.prisma, { amount: 600000 }),
      rejectsWith(403, new RegExp(`^${escape(format.fmtMoney(600000))} exceeds your approval limit ${escape(format.fmtMoney(500000))}$`)));
    await assert.rejects(grants.assertGrant(u.pe, "APPROVE_PO"), rejectsWith(403, /^You need the PO approval right$/));
    await assert.rejects(grants.assertGrant(u.op, "QC_SIGNOFF"), rejectsWith(403, /^You need the QC sign-off right$/));
    await grants.assertGrant(u.staff, "APPROVE_PO", db.prisma, { amount: 400000 });

    // Company cap 3,00,000.
    await db.prisma.company.update({ where: { id: companyId }, data: { poApprovalLimit: 300000 } });
    assert.equal(await po(u.staff, 300000), true);
    assert.equal(await po(u.staff, 400000), false);
    assert.equal(await po(u.mgr, 300000), true);
    assert.equal(await po(u.mgr, 300001), false);
    assert.equal(await po(u.admin, 50_000_000), true);
    const chk = await grants.checkGrant(u.mgr, "APPROVE_PO", db.prisma, { amount: 400000 });
    assert.deepEqual(chk, { ok: false, reason: "OVER_LIMIT", limit: 300000 });
    await assert.rejects(grants.assertGrant(u.mgr, "APPROVE_PO", db.prisma, { amount: 400000 }),
      rejectsWith(403, /exceeds your approval limit/));
    // A personal grant with no limit falls back to the company cap.
    await db.prisma.userGrant.update({ where: { userId_grant: { userId: u.staff.id, grant: "APPROVE_PO" } }, data: { limitAmount: null } });
    assert.equal(await po(u.staff, 300000), true);
    assert.equal(await po(u.staff, 300001), false);
    assert.deepEqual(await grants.checkGrant(u.staff, "APPROVE_PO"), { ok: true, limit: 300000 });

    // grantHolders (notifications): active holders only, implicit roles included, amount-aware.
    const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);
    assert.deepEqual(await grants.grantHolders("APPROVE_INDENT"), sorted([u.admin.id, u.mgr.id, u.staff.id, u.dh.id]));
    assert.deepEqual(await grants.grantHolders("QC_SIGNOFF"), sorted([u.admin.id, u.mgr.id]));
    assert.deepEqual(await grants.grantHolders("APPROVE_PO", db.prisma, { amount: 250000 }), sorted([u.admin.id, u.mgr.id, u.staff.id]));
    assert.deepEqual(await grants.grantHolders("APPROVE_PO", db.prisma, { amount: 400000 }), [u.admin.id]);

    await db.prisma.company.update({ where: { id: companyId }, data: { poApprovalLimit: null } });
    await db.prisma.userGrant.update({ where: { userId_grant: { userId: u.staff.id, grant: "APPROVE_PO" } }, data: { limitAmount: 500000 } });
    assert.deepEqual(await grants.grantHolders("APPROVE_PO", db.prisma, { amount: 400000 }), sorted([u.admin.id, u.mgr.id, u.staff.id]));
  });

  /* ───────── warehouse kinds ───────── */

  it("effectiveKind falls back on the well-known codes; isNettable; ensureSpecialWarehouse", async () => {
    assert.equal(wk.effectiveKind({ kind: "STORE", code: "WH-BAY" }), "WIP");
    assert.equal(wk.effectiveKind({ kind: "STORE", code: "WH-RM" }), "RAW_MATERIAL");
    assert.equal(wk.effectiveKind({ kind: "STORE", code: "WH-FG" }), "FINISHED_GOODS");
    assert.equal(wk.effectiveKind({ kind: "STORE", code: "WH-DISP" }), "DISPATCH");
    assert.equal(wk.effectiveKind({ kind: null, code: "wh-qc" }), "QC_HOLD");
    assert.equal(wk.effectiveKind({ code: "WH-REJ" }), "REJECTED");
    assert.equal(wk.effectiveKind({ kind: "STORE", code: "WH-MAIN" }), "STORE");
    assert.equal(wk.effectiveKind({ kind: "STORE", code: "WH-OTHER" }), "STORE");
    assert.equal(wk.effectiveKind({ kind: "RAW_MATERIAL", code: "WH-BAY" }), "RAW_MATERIAL", "an explicit kind wins");
    assert.equal(wk.effectiveKind({ kind: "QC_HOLD", code: "X-1" }), "QC_HOLD");
    assert.equal(wk.effectiveKind({ kind: "BOGUS", code: "X-1" }), "STORE");
    for (const k of wk.WAREHOUSE_KINDS) assert.equal(wk.isNettable(k), !["WIP", "QC_HOLD", "REJECTED"].includes(k), k);
    assert.equal(wk.isNettable(null), true);

    // The migration inserts no warehouses: legacy rows default to STORE and resolve by code.
    const main = await db.prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main Store" } });
    const bay = await db.prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop floor" } });
    assert.equal(bay.kind, "STORE");
    assert.deepEqual(await wk.nettableWarehouseIds(db.prisma), [main.id]);

    const qc = await wk.ensureSpecialWarehouse("QC_HOLD", db.prisma);
    assert.equal(qc.code, "WH-QC");
    assert.equal(qc.name, "QC Hold");
    assert.equal(qc.kind, "QC_HOLD");
    assert.equal((await db.prisma.warehouse.findUniqueOrThrow({ where: { id: qc.id } })).kind, "QC_HOLD");
    assert.equal((await wk.ensureSpecialWarehouse("QC_HOLD")).id, qc.id, "idempotent");
    // An existing WH-REJ still on the STORE default is adopted and its kind set.
    const rej = await db.prisma.warehouse.create({ data: { code: "WH-REJ", name: "Rejects" } });
    const got = await wk.ensureSpecialWarehouse("REJECTED", db.prisma);
    assert.equal(got.id, rej.id);
    assert.equal((await db.prisma.warehouse.findUniqueOrThrow({ where: { id: rej.id } })).kind, "REJECTED");
    // Inactive special stores are refused rather than silently recreated.
    await db.prisma.warehouse.update({ where: { id: qc.id }, data: { isActive: false, kind: "STORE" } });
    await assert.rejects(wk.ensureSpecialWarehouse("QC_HOLD", db.prisma), rejectsWith(409, /WH-QC is inactive/));
    // Another active warehouse explicitly set to QC_HOLD takes precedence.
    const hold2 = await db.prisma.warehouse.create({ data: { code: "WH-HOLD2", name: "Hold 2", kind: "QC_HOLD" } });
    assert.equal((await wk.ensureSpecialWarehouse("QC_HOLD", db.prisma)).id, hold2.id);
    assert.deepEqual(await wk.nettableWarehouseIds(db.prisma), [main.id]);
  });

  /* ───────── audit ───────── */

  it("audit(): legacy 5-argument calls unchanged; extra stores userId (verified), details JSON and ip", async () => {
    await api.audit(u.admin.email, "LEGACY", "Thing", 1);
    const legacy = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "LEGACY" } });
    assert.equal(legacy.userId, null);
    assert.equal(legacy.details, null);
    assert.equal(legacy.ip, null);

    const diff = trail.diffFields({ name: "Old", rate: 5, at: new Date("2026-01-01T00:00:00.000Z") }, { name: "New", rate: 5, at: new Date("2026-01-01T00:00:00.000Z") }, ["name", "rate", "at"]);
    await db.prisma.$transaction(async (tx) => {
      await api.audit(u.staff.email, "UPDATE", "Party", 7, tx, { userId: u.staff.id, details: diff, ip: " 10.0.0.9 " });
    });
    const row = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "UPDATE", entity: "Party" } });
    assert.equal(row.userId, u.staff.id);
    assert.equal(row.ip, "10.0.0.9");
    assert.deepEqual(trail.parseAuditDetails(row.details), { name: { from: "Old", to: "New" } });
    assert.equal(trail.isFieldDiff(trail.parseAuditDetails(row.details)), true);

    // A user id with no User row is stored as null instead of failing the transaction on the FK.
    await api.audit("ghost@r3.test", "GHOST", "Thing", 2, db.prisma, { userId: 999999, details: "plain text" });
    const ghost = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "GHOST" } });
    assert.equal(ghost.userId, null);
    assert.equal(ghost.details, JSON.stringify("plain text"));
    assert.equal(trail.parseAuditDetails(ghost.details), "plain text");

    // Long details: a valid JSON wrapper within AUDIT_DETAILS_MAX.
    assert.equal(api.AUDIT_DETAILS_MAX, 8000);
    const big = { note: "x".repeat(20000) };
    await api.audit(u.admin.email, "BIG", "Thing", 3, db.prisma, { userId: u.admin.id, details: big });
    const bigRow = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "BIG" } });
    assert.ok(bigRow.details && bigRow.details.length <= 8000, `stored ${bigRow.details?.length} chars`);
    const parsed = trail.parseAuditDetails(bigRow.details);
    assert.equal(trail.isTruncatedAuditDetails(parsed), true);
    if (!trail.isTruncatedAuditDetails(parsed)) return;
    assert.equal(parsed.length, JSON.stringify(big).length);
    assert.ok(parsed.preview.startsWith('{"note":"xxxx'));
    assert.ok(parsed.preview.length > 7000, "the preview keeps most of the budget");
  });

  it("auditDetailsText: escape-heavy and astral text stay valid JSON within the cap", () => {
    assert.equal(trail.auditDetailsText(undefined), null);
    assert.equal(trail.auditDetailsText(null), null);
    assert.equal(trail.auditDetailsText({ a: 1 }), '{"a":1}');
    assert.equal(trail.auditDetailsText({ d: new Date("2026-12-24T00:00:00.000Z"), n: undefined }), '{"d":"2026-12-24T00:00:00.000Z","n":null}');
    const decimalLike = { toNumber: () => 12.5, toFixed: () => "12.50" };
    assert.equal(trail.auditDetailsText({ amount: decimalLike }), '{"amount":12.5}');
    for (const value of ['"\\'.repeat(6000), "\u0001\n".repeat(5000), "\u{1F600}".repeat(6000)]) {
      const text = trail.auditDetailsText({ value });
      assert.ok(text && text.length <= trail.AUDIT_DETAILS_MAX, `length ${text?.length}`);
      const back = JSON.parse(text) as { truncated: boolean; preview: string };
      assert.equal(back.truncated, true);
      assert.equal(/[\uD800-\uDBFF]$/.test(back.preview), false, "no split surrogate pair");
      assert.ok(text.length > trail.AUDIT_DETAILS_MAX * 0.9, `the preview uses the budget (${text.length})`);
    }
    const small = trail.auditDetailsText({ s: "y".repeat(100) }, 50);
    assert.ok(small && small.length <= 50);
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    assert.equal(trail.auditDetailsText(circular), '{"a":1,"self":"[Circular]"}');
    const shared = { k: 1 };
    assert.equal(trail.auditDetailsText({ x: shared, y: shared }), '{"x":{"k":1},"y":{"k":1}}', "shared references are not circular");
    const hostile = { get boom() { throw new Error("no"); } };
    const safe = trail.auditDetailsText(hostile);
    assert.ok(safe && (JSON.parse(safe) as { unserializable?: boolean }).unserializable === true);
  });

  it("diffFields: changed keys only, normalised values, undefined = not updated", () => {
    const dec = (n: number) => ({ toNumber: () => n, toFixed: (d = 2) => n.toFixed(d) });
    const before = { a: 1, b: new Date("2026-01-01T00:00:00.000Z"), c: dec(5), d: "x", e: null, f: { k: [1, 2] } };
    const after = { a: 1, b: new Date("2026-01-01T00:00:00.000Z"), c: 6, d: undefined, e: null, f: { k: [1, 3] }, g: "new" };
    assert.deepEqual(trail.diffFields(before, after, ["a", "b", "c", "d", "e", "f", "g"]), {
      c: { from: 5, to: 6 },
      f: { from: { k: [1, 2] }, to: { k: [1, 3] } },
      g: { from: null, to: "new" },
    });
    assert.deepEqual(trail.diffFields(before, { ...before }, ["a", "b", "c", "d", "e", "f"]), {});
    assert.equal(trail.hasChanges({}), false);
    assert.deepEqual(trail.diffFields(null, { name: "Created" }, ["name"]), { name: { from: null, to: "Created" } });
    assert.deepEqual(trail.diffFields({ x: dec(2) }, { x: dec(2) }, ["x"]), {}, "equal Decimals are equal");
    assert.deepEqual(trail.diffFields({ when: new Date("2026-01-01T00:00:00.000Z") }, { when: new Date("2026-01-02T00:00:00.000Z") }, ["when"]),
      { when: { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" } });
  });

  /* ───────── projects ───────── */

  it("projectStage derivation", () => {
    const t = (iso: string) => new Date(iso);
    const s = gate.projectStage;
    assert.equal(s({ status: "PLANNING" }), "DRAFT");
    assert.equal(s({ status: "PLANNING", submittedAt: t("2026-12-01") }), "PENDING_APPROVAL");
    assert.equal(s({ status: "PLANNING", submittedAt: t("2026-12-01"), approvedAt: t("2026-12-02") }), "APPROVED");
    assert.equal(s({ status: "PLANNING", submittedAt: t("2026-12-01"), rejectedAt: t("2026-12-02") }), "REJECTED");
    assert.equal(s({ status: "PLANNING", submittedAt: t("2026-12-03"), rejectedAt: t("2026-12-02") }), "PENDING_APPROVAL", "resubmitted after a rejection");
    assert.equal(s({ status: "PLANNING", submittedAt: t("2026-12-03"), rejectedAt: t("2026-12-02"), approvedAt: t("2026-12-04") }), "APPROVED");
    assert.equal(s({ status: "PLANNING", submittedAt: t("2026-12-05"), approvedAt: t("2026-12-04") }), "PENDING_APPROVAL", "resubmitted after approval");
    assert.equal(s({ status: "PLANNING", approvedAt: t("2026-12-04") }), "APPROVED", "approved without a submission record");
    assert.equal(s({ status: "PLANNING", submittedAt: "2026-12-01T00:00:00.000Z", approvedAt: "2026-12-02T00:00:00.000Z" }), "APPROVED", "serialised dates");
    assert.equal(s({ status: "ACTIVE" }), "RUNNING");
    assert.equal(s({ status: "ACTIVE", submittedAt: t("2026-12-01") }), "RUNNING");
    assert.equal(s({ status: "ON_HOLD" }), "ON_HOLD");
    assert.equal(s({ status: "COMPLETED" }), "COMPLETED");
    assert.equal(s({ status: "COMPLETED", closedAt: t("2026-12-10") }), "CLOSED");
    assert.equal(s({ status: "CANCELLED", closedAt: t("2026-12-10") }), "CANCELLED");
    for (const st of gate.PROJECT_STAGES) assert.ok(gate.PROJECT_STAGE_LABELS[st], st);
  });

  it("assertProjectExecutable and projectForSalesOrder", async () => {
    assert.equal(await gate.assertProjectExecutable(null, db.prisma, "raise a PO"), null);
    await assert.rejects(gate.assertProjectExecutable(987654, db.prisma, "raise a PO"), rejectsWith(404, /Project not found/));
    const mk = (code: string, data: Record<string, unknown> = {}) =>
      db.prisma.project.create({ data: { code, name: code, createdById: u.pe.id, ...data } });
    const planning = await mk("PRJ-26-90001");
    const hold = await mk("PRJ-26-90002", { status: "ON_HOLD" });
    const done = await mk("PRJ-26-90003", { status: "COMPLETED" });
    const closed = await mk("PRJ-26-90004", { status: "ACTIVE", closedAt: new Date() });
    const cancelled = await mk("PRJ-26-90005", { status: "CANCELLED" });
    const active = await mk("PRJ-26-90006", { status: "ACTIVE" });
    assert.equal((await gate.assertProjectExecutable(planning.id, db.prisma, "raise a PO"))?.id, planning.id);
    await assert.rejects(gate.assertProjectExecutable(hold.id, db.prisma, "raise a PO"), rejectsWith(409, /^Project PRJ-26-90002 is on hold — can't raise a PO$/));
    await assert.rejects(gate.assertProjectExecutable(done.id, db.prisma, "issue material"), rejectsWith(409, /PRJ-26-90003 is completed — can't issue material/));
    await assert.rejects(gate.assertProjectExecutable(closed.id, db.prisma, "post a GRN"), rejectsWith(409, /PRJ-26-90004 is closed/));
    await assert.rejects(gate.assertProjectExecutable(cancelled.id, db.prisma, "post a GRN"), rejectsWith(409, /PRJ-26-90005 is cancelled/));

    await db.prisma.company.update({ where: { id: companyId }, data: { requireProjectApproval: true } });
    await assert.rejects(gate.assertProjectExecutable(planning.id, db.prisma, "raise a PO"), rejectsWith(409, /^Project PRJ-26-90001 is not approved yet$/));
    assert.equal((await gate.assertProjectExecutable(active.id, db.prisma, "raise a PO"))?.id, active.id, "legacy ACTIVE projects pass");
    await db.prisma.project.update({ where: { id: planning.id }, data: { approvedAt: new Date() } });
    assert.equal((await gate.assertProjectExecutable(planning.id, db.prisma, "raise a PO"))?.id, planning.id);
    await db.prisma.company.update({ where: { id: companyId }, data: { requireProjectApproval: false } });

    assert.equal(await gate.projectForSalesOrder(987654, db.prisma), null);
  });

  it("startProjectTx: PLANNING claim, pm rules in user mode, quiet no-op in system mode", async () => {
    const mk = (code: string, data: Record<string, unknown> = {}) =>
      db.prisma.project.create({ data: { code, name: code, createdById: u.pe.id, ...data } });
    const run = (projectId: number, user: SessionUser, system = false) =>
      db.prisma.$transaction((tx) => gate.startProjectTx(tx, projectId, user, { system }));

    const p1 = await mk("PRJ-26-91001");
    await assert.rejects(run(987654, u.admin), rejectsWith(404, /Project not found/));
    assert.deepEqual(await run(987654, u.op, true), { started: false, reason: "Project not found", project: null });
    // STAFF has pm read only; DH reads pm too; neither manages the project.
    await assert.rejects(run(p1.id, u.staff), rejectsWith(403, /Only the project manager, the person who created the project, or an Admin \/ Manager/));
    await assert.rejects(run(p1.id, u.dh), rejectsWith(403, /Only the project manager/));
    const started = await run(p1.id, u.pe);
    assert.equal(started.started, true);
    const row = await db.prisma.project.findUniqueOrThrow({ where: { id: p1.id } });
    assert.equal(row.status, "ACTIVE");
    assert.ok(row.startedAt);
    assert.equal(row.startDate?.toISOString(), `${format.todayISO()}T00:00:00.000Z`, "startDate defaults to today (IST)");
    const log = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Project", entityId: p1.id, action: "START" } });
    assert.equal(log.userId, u.pe.id);
    assert.deepEqual(trail.parseAuditDetails(log.details), { from: "PLANNING", to: "ACTIVE", startDate: format.todayISO() });
    await assert.rejects(run(p1.id, u.pe), rejectsWith(409, /^PRJ-26-91001 is active — it can't be started$/));
    const again = await run(p1.id, u.op, true);
    assert.equal(again.started, false);
    assert.equal(again.reason, "PRJ-26-91001 is active");
    assert.equal(again.project?.id, p1.id);
    assert.equal(await db.prisma.auditLog.count({ where: { entity: "Project", entityId: p1.id, action: "START" } }), 1);

    // An existing start date is kept; system mode skips the manager check (an OPERATOR's first operation).
    const p2 = await mk("PRJ-26-91002", { startDate: new Date("2026-11-01T00:00:00.000Z") });
    const sys = await run(p2.id, u.op, true);
    assert.equal(sys.started, true);
    const row2 = await db.prisma.project.findUniqueOrThrow({ where: { id: p2.id } });
    assert.equal(row2.startDate?.toISOString(), "2026-11-01T00:00:00.000Z");
    const log2 = await db.prisma.auditLog.findFirstOrThrow({ where: { entity: "Project", entityId: p2.id, action: "START" } });
    assert.equal(log2.userId, u.op.id);
    assert.deepEqual(trail.parseAuditDetails(log2.details), { from: "PLANNING", to: "ACTIVE", startDate: "2026-11-01", system: true });

    // Under requireProjectApproval an unapproved project does not start (system: quietly).
    await db.prisma.company.update({ where: { id: companyId }, data: { requireProjectApproval: true } });
    const p3 = await mk("PRJ-26-91003");
    const quiet = await run(p3.id, u.op, true);
    assert.equal(quiet.started, false);
    assert.equal(quiet.reason, "Project PRJ-26-91003 is not approved yet");
    await assert.rejects(run(p3.id, u.admin), rejectsWith(409, /^Project PRJ-26-91003 is not approved yet$/));
    assert.equal((await db.prisma.project.findUniqueOrThrow({ where: { id: p3.id } })).status, "PLANNING");
    await db.prisma.project.update({ where: { id: p3.id }, data: { approvedAt: new Date() } });
    assert.equal((await run(p3.id, u.op, true)).started, true);
    await db.prisma.company.update({ where: { id: companyId }, data: { requireProjectApproval: false } });

    // The claim is `updateMany {id, status: PLANNING}`: a stale PLANNING read loses to a concurrent start.
    const p4 = await mk("PRJ-26-91004");
    const stale = await db.prisma.project.findUniqueOrThrow({ where: { id: p4.id } });
    await db.prisma.project.update({ where: { id: p4.id }, data: { status: "ACTIVE" } });
    const staleDb = (real: unknown) => new Proxy(real as object, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== "project") return value;
        const delegate = value as { updateMany: (args: unknown) => unknown };
        return { findUnique: async () => stale, updateMany: (args: unknown) => delegate.updateMany(args) };
      },
    }) as unknown as Parameters<typeof gate.startProjectTx>[0];
    await assert.rejects(db.prisma.$transaction((tx) => gate.startProjectTx(staleDb(tx), p4.id, u.admin)),
      rejectsWith(409, /The project changed while you were working on it — refresh and try again/));
    const lost = await db.prisma.$transaction((tx) => gate.startProjectTx(staleDb(tx), p4.id, u.op, { system: true }));
    assert.equal(lost.started, false);
    assert.equal(await db.prisma.auditLog.count({ where: { entity: "Project", entityId: p4.id } }), 0, "a lost claim writes no audit row");
  });

  /* ───────── stock refTypes ───────── */

  it("refCategory: every registered type, the plan's pre-registered list, unknown → OTHER", () => {
    for (const [type, category] of Object.entries(refs.STOCK_REF_TYPES)) {
      assert.ok((refs.STOCK_REF_CATEGORIES as readonly string[]).includes(category), `${type} → ${category}`);
      assert.equal(refs.refCategory(type), category, type);
      assert.equal(refs.isRegisteredRefType(type), true, type);
    }
    const expected: Record<string, string> = {
      OPENING: "OPENING", ADJUSTMENT: "ADJUSTMENT", GRN: "RECEIPT", GRN_RETURN: "RETURN", DISPATCH: "OUTWARD",
      DISPATCH_CANCEL: "OUTWARD", DLC: "OUTWARD", DLC_CANCEL: "OUTWARD", DLR: "RETURN", ISSUE_SLIP_OUT: "ISSUE",
      ISSUE_SLIP_IN: "ISSUE", ISSUE_SLIP_RETURN: "ISSUE", ISSUE_SLIP_RETURN_OUT: "ISSUE", BAY_CONSUME: "PRODUCTION",
      PRODUCTION_IN: "PRODUCTION", PRODUCTION_CONSUME: "PRODUCTION", PRODUCTION_REWORK_IN: "PRODUCTION",
      PRODUCTION_REWORK_CONSUME: "PRODUCTION", JOBWORK_OUT: "OUTWARD", JOBWORK_IN: "RECEIPT", SALES_RETURN: "RETURN",
      PURCHASE_RETURN: "RETURN", TRANSFER: "TRANSFER", STATUS: "OTHER", SVC_STOCK_OUT: "OUTWARD", SVC_STOCK_IN: "RETURN",
      SVC: "OUTWARD", SVC_RETURN: "RETURN",
      TRANSFER_OUT: "TRANSFER", TRANSFER_IN: "TRANSFER", TRANSFER_CANCEL_OUT: "TRANSFER", TRANSFER_CANCEL_IN: "TRANSFER",
      GRN_CANCEL: "RECEIPT", STOCK_ENTRY_CANCEL: "ADJUSTMENT", QC_RELEASE_OUT: "TRANSFER", QC_RELEASE_IN: "TRANSFER",
      QC_REWORK_OUT: "PRODUCTION", QC_SCRAP_OUT: "ADJUSTMENT", PRODUCTION_CANCEL_OUT: "PRODUCTION", PRODUCTION_CANCEL_IN: "PRODUCTION",
    };
    for (const [type, category] of Object.entries(expected)) assert.equal(refs.refCategory(type), category, type);
    assert.equal(refs.refCategory("SOMETHING_NEW"), "OTHER");
    assert.equal(refs.refCategory("toString"), "OTHER", "no prototype keys");
    assert.equal(refs.refCategory(null), "OTHER");
    assert.equal(refs.refCategory(""), "OTHER");
    for (const c of refs.STOCK_REF_CATEGORIES) assert.ok(refs.STOCK_REF_CATEGORY_LABELS[c], c);
  });

  /* ───────── ext registry and stubs ───────── */

  it("ext registry order: qcGate before qualityTemplates, plannerGuard before routing, round-3 tail after pm", async () => {
    const { API_EXTENSIONS } = await import("../src/server/api/ext/index");
    const ext = (await import("../src/server/api/ext/qcGate")).qcGateExt;
    const qt = (await import("../src/server/api/ext/qualityTemplates")).qualityTemplatesExt;
    const guard = (await import("../src/server/api/ext/plannerGuard")).plannerGuardExt;
    const routing = (await import("../src/server/api/ext/routing")).routingExt;
    const pm = (await import("../src/server/api/ext/pm")).pmExt;
    const boms = (await import("../src/server/api/ext/boms")).bomsExt;
    const at = (e: unknown) => API_EXTENSIONS.indexOf(e as (typeof API_EXTENSIONS)[number]);
    assert.ok(at(ext) >= 0 && at(ext) === at(qt) - 1, "qcGateExt immediately before qualityTemplatesExt");
    assert.ok(at(guard) >= 0 && at(guard) === at(routing) - 1, "plannerGuardExt immediately before routingExt");
    assert.equal(at(boms), 4, "round-1 order unchanged");
    const tail = API_EXTENSIONS.slice(at(pm) + 1).map((e) => e.name);
    // Round 6+ modules register after actionCenter; the round-3 tail itself stays pinned.
    assert.deepEqual(tail.slice(0, tail.indexOf("actionCenter") + 1), [
      "controls", "auditLog", "reservations", "materialRequirements", "stockTransfers", "stockReports", "planner",
      "financeReports", "books", "purchaseFlow", "inwardQc", "apMatch", "stockEntries", "salesFlow", "workOrders",
      "operationEntries", "production", "fulfilment", "dispatchBilling", "projectCost", "approvalQueue", "machinesMaster",
      "actionCenter",
    ]);
    const round6 = tail.slice(tail.indexOf("actionCenter") + 1);
    for (const name of ["numberSeries", "itemMasters"]) assert.ok(round6.includes(name), `${name} registered after actionCenter`);
    assert.equal(new Set(API_EXTENSIONS).size, API_EXTENSIONS.length, "no extension registered twice");
    assert.equal(new Set(API_EXTENSIONS.map((e) => e.name)).size, API_EXTENSIONS.length, "unique names");
    // integration-core pin: nothing that closes a bracket before bomsExt.
    const src = fs.readFileSync(path.resolve(process.cwd(), "src", "server", "api", "ext", "index.ts"), "utf8");
    assert.match(src, /API_EXTENSIONS[^=]*=\s*\[[^\]]*\bbomsExt,/);
  });

  it("every round-3 extension: permission() undefined for existing routes it does not own, handlers pass (null)", async () => {
    // The S0 stubs are implemented now. Three modules took over an existing route on purpose (plan section 7)
    // and keep the module rule of that route; every other existing route stays undeclared and passes through.
    type Rule = import("../src/server/api/rbac").RoutePermission;
    const CLAIMED: Record<string, Record<string, Rule>> = {
      controls: { "PUT /warehouses/1": { kind: "module", module: "warehouses", action: "write" } }, // A1: warehouse master (kind, in-charge)
      financeReports: { "GET /reports/trial-balance": { kind: "module", module: "reports", action: "read" } }, // A8: TB by FY / period, CSV
      machinesMaster: { "PUT /machines/1": { kind: "module", module: "machines", action: "write" } }, // C7: machine master fields
    };
    const keys = [
      "qcGate", "plannerGuard", "controls", "auditLog", "reservations", "materialRequirements", "stockTransfers", "stockReports",
      "planner", "financeReports", "books", "purchaseFlow", "inwardQc", "apMatch", "stockEntries", "salesFlow", "workOrders",
      "operationEntries", "production", "fulfilment", "dispatchBilling", "projectCost", "approvalQueue", "machinesMaster", "actionCenter",
    ];
    const routes: [import("../src/server/api/rbac").HttpMethod, string[]][] = [
      ["GET", ["quality", "1"]], ["POST", ["quality", "1", "result"]], ["POST", ["quality", "1", "evaluate"]],
      ["POST", ["jobcards", "1", "plan-operations"]], ["POST", ["jobcards", "1", "apply-routing"]], ["PUT", ["warehouses", "1"]],
      ["GET", ["purchase-orders"]], ["POST", ["purchase-orders", "1", "status"]], ["POST", ["requisitions", "1", "approve"]],
      ["GET", ["stock"]], ["POST", ["grn"]], ["POST", ["dispatch", "1", "status"]], ["GET", ["pm-projects"]],
      ["DELETE", ["parties", "1"]], ["GET", ["reports", "trial-balance"]], ["POST", ["stock-entries"]], ["GET", ["boms", "1"]],
      ["POST", ["production"]], ["POST", ["invoices"]], ["GET", ["approvals"]], ["PUT", ["machines", "1"]],
    ];
    const { API_EXTENSIONS } = await import("../src/server/api/ext/index");
    const fakeReq = new Request("http://localhost/api/x") as unknown as import("next/server").NextRequest;
    for (const key of keys) {
      const mod = (await import(`../src/server/api/ext/${key}`)) as Record<string, import("../src/server/api/ext/types").ApiExtension>;
      const ext = mod[`${key}Ext`];
      assert.ok(ext, `${key}Ext exported`);
      assert.equal(ext.name, key);
      assert.ok(API_EXTENSIONS.includes(ext), `${key}Ext registered`);
      for (const [method, segments] of routes) {
        const route = `${method} /${segments.join("/")}`;
        const claimed = CLAIMED[key]?.[route];
        assert.deepEqual(ext.permission?.(method, segments), claimed, `${key} ${route}`);
        if (claimed) continue; // a real handler now: covered by the owning module's tests
        const res = method === "GET" ? await ext.get?.(fakeReq, segments, u.admin)
          : method === "POST" ? await ext.post?.(fakeReq, segments, {}, u.admin)
            : method === "PUT" ? await ext.put?.(fakeReq, segments, {}, u.admin)
              : await ext.del?.(fakeReq, segments, u.admin);
        assert.equal(res ?? null, null, `${key} ${method} passes`);
      }
    }
  });

  it("contracts (implemented by A3 and A9): legacy no-ops without data, real answers on an empty store", async () => {
    const res = await import("../src/lib/reservations");
    const mr = await import("../src/lib/materialRequirements");
    const val = await import("../src/lib/valuation");
    // Without reservations or a project BOM the gates stay no-ops, so legacy callers behave as before.
    await res.assertAvailable(db.prisma, { itemId: 1, warehouseId: null, qty: 5 });
    assert.equal(await mr.onBomApproved(db.prisma, { id: 1, finishedItemId: 1 }, u.admin), null);
    // The former 501 stubs now answer for real.
    assert.equal(await res.physicalQty(999999, null, db.prisma), 0, "no ledger rows: nothing on hand");
    await assert.rejects(mr.buildRequirement(db.prisma, { source: "MANUAL", bomId: 999999, qty: 1 }, u.admin), rejectsWith(404, /^BOM not found$/));
    assert.deepEqual(await val.itemUnitValue(999999, db.prisma), { rate: 0, source: "NONE" }, "unknown item: no value");
  });

  /* ───────── seeds ───────── */

  it("seed registry: round-3 seeds after seedPm in plan order, flowControls last", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "prisma", "seeds", "index.ts"), "utf8");
    const calls = [...src.matchAll(/await (seed\w+)\(ctx\)/g)].map((m) => m[1]);
    const pmAt = calls.indexOf("seedPm");
    assert.ok(pmAt >= 0);
    assert.deepEqual(calls.slice(pmAt + 1), [
      "seedR3Controls", "seedR3Boms", "seedR3Reservations", "seedR3StockTransfers", "seedR3Purchase", "seedR3InwardQc",
      "seedR3ApMatch", "seedR3StockEntries", "seedR3Sales", "seedR3WorkOrders", "seedR3OpExecution", "seedR3Production",
      "seedR3Dispatch", "seedR3DispatchBilling", "seedR3Projects", "seedR3FlowControls",
    ]);
    for (const key of ["controls", "boms", "reservations", "stockTransfers", "purchase", "inwardQc", "apMatch", "stockEntries", "sales",
      "workOrders", "opExecution", "production", "dispatch", "dispatchBilling", "projects", "flowControls"]) {
      assert.ok(fs.existsSync(path.resolve(process.cwd(), "prisma", "seeds", "round3", `${key}.ts`)), key);
    }
  });

  /* ───────── permissions ───────── */

  it("permissions: round-3 module rows and page mapping", async () => {
    const { MODULES, can, moduleForPath } = await import("../src/lib/permissions");
    const W = "write", R = "read", N = "none";
    const rows: Record<string, Record<string, string>> = {
      "material-requirements": { ADMIN: W, MANAGER: W, STAFF: W, PROJECT_ENGINEER: W, DEPARTMENT_HEAD: R, OPERATOR: N },
      "stock-reservations": { ADMIN: W, MANAGER: W, STAFF: W, PROJECT_ENGINEER: R, DEPARTMENT_HEAD: R, OPERATOR: N },
      "stock-transfers": { ADMIN: W, MANAGER: W, STAFF: W, PROJECT_ENGINEER: R, DEPARTMENT_HEAD: N, OPERATOR: N },
      "production-planning": { ADMIN: W, MANAGER: W, STAFF: R, PROJECT_ENGINEER: W, DEPARTMENT_HEAD: R, OPERATOR: N },
      "project-costing": { ADMIN: R, MANAGER: R, STAFF: N, PROJECT_ENGINEER: R, DEPARTMENT_HEAD: N, OPERATOR: N },
      "audit-log": { ADMIN: R, MANAGER: R, STAFF: N, PROJECT_ENGINEER: N, DEPARTMENT_HEAD: N, OPERATOR: N },
    };
    for (const [module, row] of Object.entries(rows)) {
      assert.deepEqual(MODULES[module], row, module);
      assert.equal(can("VENDOR", module, "read"), false, `VENDOR denied ${module}`);
    }
    const pages: [string, string][] = [
      ["/settings/audit", "audit-log"], ["/settings/audit/Party/1", "audit-log"], ["/settings/numbering", "numbering"],
      ["/settings/workflow", "settings"], ["/settings/approvers", "settings"], ["/settings/bank", "settings"], ["/settings/books", "settings"],
      ["/settings", "settings"], ["/scheduling/planner", "production-planning"], ["/scheduling", "scheduling"],
      ["/material-requirements", "material-requirements"], ["/material-requirements/new", "material-requirements"],
      ["/stock-reservations", "stock-reservations"], ["/stock-transfers/new", "stock-transfers"], ["/stock-transfers/3", "stock-transfers"],
      ["/stock", "stock"], ["/stock/availability", "stock"], ["/stock-entries", "stock-entries"],
      ["/project-costing", "project-costing"], ["/project-costing/4", "project-costing"], ["/projects", "projects"],
      ["/action-center", "dashboard"], ["/reports/stock-statement", "reports"], ["/reports/three-way-match", "reports"],
      ["/grn/pending-qc", "grn"], ["/grn/rejections", "grn"], ["/purchase/pending-receipts", "purchase-orders"],
      ["/pm", "pm"], ["/pm/timesheets", "timesheets"],
    ];
    for (const [href, module] of pages) assert.equal(moduleForPath(href), module, href);
  });

  /* ───────── client helpers ───────── */

  it("createPreset: one-shot per path, expires, safe without a window", async () => {
    const cp = await import("../src/lib/createPreset");
    const g = globalThis as unknown as { window?: unknown };
    assert.equal(cp.takeCreatePreset("/purchase-orders/new"), null, "no window: null");
    cp.setCreatePreset("/purchase-orders/new", { a: 1 }); // no-op without a window
    const store = new Map<string, string>();
    const sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    g.window = { sessionStorage };
    try {
      cp.setCreatePreset("/purchase-orders/new/", { vendorId: 5, lines: [{ itemId: 2, qty: 3 }] });
      assert.ok(store.has(cp.CREATE_PRESET_KEY));
      assert.equal(cp.CREATE_PRESET_KEY, "erp:create-preset");
      assert.equal(cp.takeCreatePreset("/grn/new"), null, "another path leaves it in place");
      assert.ok(store.has(cp.CREATE_PRESET_KEY));
      assert.deepEqual(cp.takeCreatePreset("/purchase-orders/new?from=rfq"), { vendorId: 5, lines: [{ itemId: 2, qty: 3 }] });
      assert.equal(cp.takeCreatePreset("/purchase-orders/new"), null, "taken once");
      cp.setCreatePreset("/invoices/new", { x: 1 });
      assert.equal(cp.takeCreatePreset("/invoices/new", -1), null, "expired presets are dropped");
      assert.equal(store.has(cp.CREATE_PRESET_KEY), false);
      store.set(cp.CREATE_PRESET_KEY, "{not json");
      assert.equal(cp.takeCreatePreset("/invoices/new"), null);
      cp.setCreatePreset("/invoices/new", { y: 2 });
      cp.clearCreatePreset();
      assert.equal(cp.takeCreatePreset("/invoices/new"), null);
    } finally {
      delete g.window;
    }
  });

  it("ReasonDialog renders the test ids; closed renders nothing; confirm disabled until the minimum", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { ReasonDialog } = await import("../src/components/ReasonDialog");
    const noop = () => undefined;
    assert.equal(renderToStaticMarkup(React.createElement(ReasonDialog, { open: false, title: "Reject PO", onConfirm: noop, onClose: noop })), "");
    const html = renderToStaticMarkup(React.createElement(ReasonDialog, {
      open: true, title: "Reject PO-26-00001", label: "Rejection reason", confirmLabel: "Reject", tone: "danger", minLength: 5, onConfirm: noop, onClose: noop,
    }));
    for (const id of ["reason-dialog", "reason-input", "reason-confirm"]) assert.match(html, new RegExp(`data-testid="${id}"`), id);
    assert.match(html, /Reject PO-26-00001/);
    assert.match(html, /Rejection reason/);
    assert.match(html, /At least 5 characters/);
    assert.match(html, /role="dialog"/);
    assert.match(html, /<button type="submit" data-testid="reason-confirm" disabled=""/);
  });

  /* ───────── client safety ───────── */

  it("client-safe meta modules: pure, and re-exported unchanged by the DB-backed modules", async () => {
    const gm = await import("../src/lib/grantsMeta");
    const cm = await import("../src/lib/controlsMeta");
    const wm = await import("../src/lib/warehouseKindMeta");
    const ps = await import("../src/lib/projectStageMeta");
    const same: [string, unknown, unknown][] = [
      ["GRANTS", grants.GRANTS, gm.GRANTS], ["GRANT_LABELS", grants.GRANT_LABELS, gm.GRANT_LABELS],
      ["GRANT_HINTS", grants.GRANT_HINTS, gm.GRANT_HINTS], ["GRANTABLE_ROLES", grants.GRANTABLE_ROLES, gm.GRANTABLE_ROLES],
      ["IMPLICIT_GRANT_ROLES", grants.IMPLICIT_GRANT_ROLES, gm.IMPLICIT_GRANT_ROLES], ["isGrant", grants.isGrant, gm.isGrant],
      ["CONTROL_FLAGS", controls.CONTROL_FLAGS, cm.CONTROL_FLAGS], ["CONTROL_DEFAULTS", controls.CONTROL_DEFAULTS, cm.CONTROL_DEFAULTS],
      ["istDayOf", controls.istDayOf, cm.istDayOf], ["isBooksLocked", controls.isBooksLocked, cm.isBooksLocked],
      ["WAREHOUSE_KINDS", wk.WAREHOUSE_KINDS, wm.WAREHOUSE_KINDS], ["WAREHOUSE_KIND_LABELS", wk.WAREHOUSE_KIND_LABELS, wm.WAREHOUSE_KIND_LABELS],
      ["KIND_BY_CODE", wk.KIND_BY_CODE, wm.KIND_BY_CODE], ["NON_NETTABLE_KINDS", wk.NON_NETTABLE_KINDS, wm.NON_NETTABLE_KINDS],
      ["isWarehouseKind", wk.isWarehouseKind, wm.isWarehouseKind], ["effectiveKind", wk.effectiveKind, wm.effectiveKind],
      ["isNettable", wk.isNettable, wm.isNettable],
      ["PROJECT_STAGES", gate.PROJECT_STAGES, ps.PROJECT_STAGES], ["PROJECT_STAGE_LABELS", gate.PROJECT_STAGE_LABELS, ps.PROJECT_STAGE_LABELS],
      ["projectStage", gate.projectStage, ps.projectStage],
    ];
    for (const [name, a, b] of same) assert.equal(a, b, `${name} is the same object in both modules`);

    // isBooksLocked takes the JSON (ISO string) form a client component receives, as well as a Date.
    assert.equal(cm.isBooksLocked("2026-03-31", "2026-03-31T00:00:00.000Z"), true);
    assert.equal(cm.isBooksLocked(new Date("2026-03-31T18:29:59.000Z"), new Date("2026-03-31T00:00:00.000Z")), true, "23:59 IST is still the locked day");
    assert.equal(cm.isBooksLocked("2026-04-01", "2026-03-31T00:00:00.000Z"), false);
    assert.equal(cm.isBooksLocked("2026-03-01", null), false);

    // Pure: value imports only from ./format (type-only imports, e.g. Prisma enums, are erased).
    for (const mod of ["grantsMeta", "controlsMeta", "warehouseKindMeta", "projectStageMeta"]) {
      const file = path.resolve(process.cwd(), "src", "lib", `${mod}.ts`);
      const imports = valueImportSpecs(fs.readFileSync(file, "utf8"));
      assert.deepEqual(imports.filter((s) => s !== "./format"), [], `${mod} must stay client-safe`);
    }
  });

  it('no "use client" file imports a value from a database-bound module or src/server', () => {
    const src = path.resolve(process.cwd(), "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx|mts)$/.test(e.name)) files.push(p);
      }
    };
    walk(src);
    const resolveSpec = (from: string, spec: string): string | null => {
      let base: string;
      if (spec.startsWith("@/")) base = path.join(src, spec.slice(2));
      else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
      else return null;
      for (const ext of ["", ".ts", ".tsx", ".mts", "/index.ts", "/index.tsx"]) {
        const p = base + ext;
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
      }
      return null;
    };
    const directive = (text: string, d: string) => new RegExp(`^(?:\\s|//[^\\n]*\\n|/\\*[\\s\\S]*?\\*/)*["']${d}["']`).test(text);
    const info = new Map<string, { client: boolean; server: boolean; deps: string[] }>();
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      info.set(f, { client: directive(text, "use client"), server: directive(text, "use server"), deps: valueImportSpecs(text) });
    }
    // Database-bound: lib/db.ts (constructs the PrismaClient on import), anything importing
    // next/server, next/headers or server-only, and everything that value-imports those, transitively.
    // "use server" modules (server actions) are a legitimate client import and stop the propagation.
    const serverPkgs = new Set(["next/server", "next/headers", "server-only"]);
    const bound = new Set<string>([path.join(src, "lib", "db.ts")]);
    for (const [f, i] of info) if (i.deps.some((d) => serverPkgs.has(d))) bound.add(f);
    for (let changed = true; changed; ) {
      changed = false;
      for (const [f, i] of info) {
        if (bound.has(f) || i.server) continue;
        if (i.deps.some((d) => { const r = resolveSpec(f, d); return !!r && bound.has(r) && !info.get(r)?.server; })) {
          bound.add(f);
          changed = true;
        }
      }
    }
    for (const mod of ["db", "api", "controls", "grants", "warehouseKind", "projectGate"]) {
      assert.ok(bound.has(path.join(src, "lib", `${mod}.ts`)), `lib/${mod} is recognised as database-bound`);
    }
    for (const mod of ["grantsMeta", "controlsMeta", "warehouseKindMeta", "projectStageMeta", "auditTrail", "stockRefTypes", "pm", "format"]) {
      assert.equal(bound.has(path.join(src, "lib", `${mod}.ts`)), false, `lib/${mod} stays client-safe`);
    }
    const serverDir = path.join(src, "server") + path.sep;
    const violations: string[] = [];
    for (const [f, i] of info) {
      if (!i.client) continue;
      for (const d of i.deps) {
        const r = resolveSpec(f, d);
        if (!r || info.get(r)?.server) continue;
        if (bound.has(r) || r.startsWith(serverDir)) violations.push(`${path.relative(process.cwd(), f)} imports ${d}`);
      }
    }
    assert.deepEqual(violations, [], "client components may only `import type` from database-bound modules (use the *Meta modules for constants)");
  });
});

/** Value (non type-only) import / re-export specifiers of a module's source, comments ignored. */
function valueImportSpecs(text: string): string[] {
  const body = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
  const out: string[] = [];
  for (const m of body.matchAll(/\bimport\s+(type\s+)?([^;]*?)\s*from\s*["']([^"']+)["']/g)) {
    if (m[1]) continue;
    const braces = /^\{([^}]*)\}$/.exec(m[2].trim());
    if (braces && braces[1].split(",").map((x) => x.trim()).filter(Boolean).every((x) => x.startsWith("type "))) continue;
    out.push(m[3]);
  }
  for (const m of body.matchAll(/\bexport\s+(type\s+)?(\*|\{[^}]*\})\s*from\s*["']([^"']+)["']/g)) if (!m[1]) out.push(m[3]);
  for (const m of body.matchAll(/\bimport\s*["']([^"']+)["']\s*;/g)) out.push(m[1]);
  return out;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
