import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/**
 * Round 3 · A2 auditTrail: the audit-log viewer (GET /audit-log), the per-record history
 * (GET /audit-log/:entity/:id, per-entity module checks and row scoping), CSV export,
 * truncation, the party / item / company field diffs and the ItemVendor preferred-vendor sync.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json; text?: string; headers?: Headers };
async function call(promise: Promise<Response | null> | Response | null): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    const text = await response.text();
    let body: Json = {};
    try { body = JSON.parse(text); } catch { body = {}; }
    return { status: response.status, body, text, headers: response.headers };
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
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(result.body.error, pattern);
}
async function thrown(fn: () => Promise<unknown>): Promise<CallResult> {
  try {
    await fn();
    return { status: 200, body: {} };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}

let db: TestDb;
const u = {} as Record<"admin" | "manager" | "staff" | "pe" | "dh" | "op" | "op2" | "vendor", SessionUser>;
let api: {
  log: typeof import("../src/server/api/auditLog");
  ext: typeof import("../src/server/api/ext/auditLog");
  rbac: typeof import("../src/server/api/rbac");
  lib: typeof import("../src/lib/api");
  parties: typeof import("../src/server/api/parties");
  items: typeof import("../src/server/api/items");
  masters: typeof import("../src/server/api/masters");
  view: typeof import("../src/lib/auditView");
};

/** The router's GET path for an ext route: route-level RBAC, then the ext handler, errors mapped like guard(). */
async function route(user: SessionUser, path: string): Promise<CallResult> {
  const url = new URL(`http://localhost/api/${path}`);
  const segments = url.pathname.replace(/^\/api\//, "").split("/").filter(Boolean).map(decodeURIComponent);
  const denied = api.rbac.authorizeRoute("GET", segments, user);
  if (denied) return call(denied);
  try {
    return await call(api.ext.auditLogExt.get!(new NextRequest(url), segments, user));
  } catch (error) {
    return call(api.lib.errorResponse(error));
  }
}

const at = (iso: string) => new Date(iso);

before(async () => {
  db = await setupPrismaTestDb();
  const { prisma } = db;
  const dept = await prisma.department.create({ data: { code: "MACH", name: "Machining" } });
  const vendorParty = await prisma.party.create({ data: { code: "AL-VEND", name: "Portal Vendor", type: "SUPPLIER" } });
  const mk = async (key: keyof typeof u, role: SessionUser["role"], extra: Record<string, unknown> = {}) => {
    const row = await prisma.user.create({ data: { email: `audit-${key}@test.example.com`, name: `Audit ${key}`, passwordHash: "x", role, ...extra } });
    u[key] = { id: row.id, email: row.email, name: row.name, role, departmentId: (extra.departmentId as number | undefined) ?? null };
  };
  await mk("admin", "ADMIN");
  await mk("manager", "MANAGER");
  await mk("staff", "STAFF");
  await mk("pe", "PROJECT_ENGINEER");
  await mk("dh", "DEPARTMENT_HEAD", { departmentId: dept.id });
  await mk("op", "OPERATOR", { departmentId: dept.id });
  await mk("op2", "OPERATOR", { departmentId: dept.id });
  await mk("vendor", "VENDOR", { partyId: vendorParty.id });
  api = {
    log: await import("../src/server/api/auditLog"),
    ext: await import("../src/server/api/ext/auditLog"),
    rbac: await import("../src/server/api/rbac"),
    lib: await import("../src/lib/api"),
    parties: await import("../src/server/api/parties"),
    items: await import("../src/server/api/items"),
    masters: await import("../src/server/api/masters"),
    view: await import("../src/lib/auditView"),
  };
});
after(async () => {
  await db?.cleanup();
});

it("route rules: the list is audit-log read, a record history is authenticated, the log has no write routes", async () => {
  const { resolveRoutePermission } = api.rbac;
  assert.deepEqual(resolveRoutePermission("GET", ["audit-log"]), { kind: "module", module: "audit-log", action: "read" });
  assert.deepEqual(resolveRoutePermission("GET", ["audit-log", "Party", "1"]), { kind: "authenticated" });
  for (const [method, segments] of [["POST", ["audit-log"]], ["PUT", ["audit-log", "1"]], ["DELETE", ["audit-log", "Party", "1"]], ["GET", ["audit-log", "Party"]], ["GET", ["audit-log", "Party", "1", "x"]]] as const) {
    assert.equal(resolveRoutePermission(method, [...segments]).kind, "unknown", `${method} /${segments.join("/")} is not served`);
  }
  // the extension claims nothing outside /audit-log and passes everything else on
  const ext = api.ext.auditLogExt;
  assert.equal(ext.permission?.("GET", ["parties"]), undefined);
  assert.equal(ext.permission?.("GET", ["settings", "audit"]), undefined);
  const fake = new NextRequest("http://localhost/api/parties");
  assert.equal(await ext.get?.(fake, ["parties"], u.admin), null);
  assert.equal(await ext.post?.(fake, ["audit-log"], {}, u.admin), null);

  rejected(await route(u.staff, "audit-log"), 403, /cannot read audit-log/);
  for (const who of ["pe", "dh", "op", "vendor"] as const) rejected(await route(u[who], "audit-log"), 403);
  ok(await route(u.manager, "audit-log"));
  ok(await route(u.admin, "audit-log"));
  // the list function refuses non-readers too (defence in depth for server pages)
  rejected(await thrown(() => api.log.listAuditLog({}, u.staff)), 403, /cannot view the audit log/);
});

it("list: filters user, entity, action, from/to by IST day, q and page; 50 rows per page, newest first, details parsed", async () => {
  const { prisma } = db;
  await prisma.auditLog.deleteMany({});
  const { audit } = api.lib;
  // 55 staff edits on 10-Dec (IST), each a structured diff
  for (let i = 0; i < 55; i++) {
    await prisma.auditLog.create({
      data: {
        userEmail: u.staff.email, userId: u.staff.id, action: "UPDATE", entity: "Party", entityId: 100 + (i % 3),
        createdAt: at(`2026-12-10T05:${String(i).padStart(2, "0")}:00.000Z`),
        details: JSON.stringify({ city: { from: "Pune", to: `Nashik ${i}` } }),
      },
    });
  }
  // a legacy row: e-mail only, no userId, no details
  await prisma.auditLog.create({ data: { userEmail: u.staff.email, action: "CREATE", entity: "Item", entityId: 7, createdAt: at("2026-12-12T06:00:00.000Z") } });
  await prisma.auditLog.create({ data: { userEmail: u.admin.email, userId: u.admin.id, action: "CONVERT", entity: "Quotation->SalesOrder", entityId: 9, createdAt: at("2026-12-13T06:00:00.000Z") } });
  // IST midnight boundary: 23:59 IST on 14-Dec and 00:01 IST on 15-Dec
  await prisma.auditLog.create({ data: { userEmail: u.manager.email, userId: u.manager.id, action: "APPROVE", entity: "PurchaseOrder", entityId: 1, createdAt: at("2026-12-14T18:29:00.000Z") } });
  await prisma.auditLog.create({ data: { userEmail: u.manager.email, userId: u.manager.id, action: "APPROVE", entity: "PurchaseOrder", entityId: 2, createdAt: at("2026-12-14T18:31:00.000Z") } });
  await audit(u.admin.email, "UPLOAD", "Attachment:JOBCARD", 5, prisma, { userId: u.admin.id, ip: "10.1.2.3" });
  await prisma.auditLog.updateMany({ where: { action: "UPLOAD" }, data: { createdAt: at("2026-12-16T06:00:00.000Z") } });
  const total = 55 + 5;

  const { listAuditLog, parseAuditFilters } = api.log;
  const all = await listAuditLog({}, u.admin);
  assert.equal(all.total, total);
  assert.equal(all.pageSize, 50);
  assert.equal(all.rows.length, 50);
  assert.equal(all.pages, 2);
  const times = all.rows.map((r) => r.at);
  assert.deepEqual(times, [...times].sort().reverse(), "newest first");
  assert.equal(all.rows[0].action, "UPLOAD", "the newest entry comes first");
  assert.equal(all.rows[0].ip, "10.1.2.3", "audit-log readers see the client address");
  assert.equal((await listAuditLog({ page: 2 }, u.admin)).rows.length, total - 50);

  const party = await listAuditLog(parseAuditFilters(new URLSearchParams("entity=Party")), u.admin);
  assert.equal(party.total, 55);
  const sample = party.rows[0];
  assert.equal(sample.user.name, u.staff.name);
  assert.equal(sample.diff?.city.from, "Pune", "details are parsed into the diff");
  assert.match(String(sample.diff?.city.to), /^Nashik/);
  assert.equal(sample.record?.href, `/parties/${sample.entityId}`);

  // legacy composites match by prefix and by target
  assert.equal((await listAuditLog({ entity: "Quotation" }, u.admin)).total, 1);
  assert.equal((await listAuditLog({ entity: "SalesOrder" }, u.admin)).total, 1);
  assert.equal((await listAuditLog({ entity: "Attachment" }, u.admin)).total, 1);
  assert.equal((await listAuditLog({ action: "create" }, u.admin)).total, 1, "action filter ignores case");
  assert.equal((await listAuditLog({ entity: "Party", entityId: 101 }, u.admin)).total, 18);

  // user: an id matches structured rows and legacy e-mail-only rows; text matches the e-mail
  const byStaff = await listAuditLog({ user: String(u.staff.id) }, u.admin);
  assert.equal(byStaff.total, 56, "55 structured rows + 1 legacy e-mail row");
  assert.equal(byStaff.rows[0].action, "CREATE", "the legacy row (12-Dec) is the staff user's newest");
  const legacyRow = (await listAuditLog({ user: String(u.staff.id), entity: "Item" }, u.admin)).rows[0];
  assert.equal(legacyRow.user.name, u.staff.name, "a legacy row is matched to its user by e-mail");
  assert.equal(legacyRow.details, null);
  assert.equal((await listAuditLog({ user: "audit-manager@" }, u.admin)).total, 2);

  // from / to are IST calendar days
  const day15 = await listAuditLog({ from: "2026-12-15" }, u.admin);
  assert.deepEqual(day15.rows.filter((r) => r.entity === "PurchaseOrder").map((r) => r.entityId), [2], "00:01 IST on the 15th is in, 23:59 IST on the 14th is out");
  const upTo14 = await listAuditLog({ to: "2026-12-14", entity: "PurchaseOrder" }, u.admin);
  assert.deepEqual(upTo14.rows.map((r) => r.entityId), [1]);
  assert.equal((await listAuditLog({ from: "2026-12-10", to: "2026-12-10" }, u.admin)).total, 55);
  assert.equal((await listAuditLog({ q: "Nashik 54" }, u.admin)).total, 1, "q searches the details text");

  // invalid filters are a 422 with the field named
  for (const qs of ["from=2026-12-20&to=2026-12-10", "from=2026-02-30", "page=0", "entity=Bad Entity!", "entityId=-4"]) {
    rejected(await thrown(async () => parseAuditFilters(new URLSearchParams(qs))), 422);
  }
  const blanks = parseAuditFilters(new URLSearchParams("user=&entity=&page=&from="));
  assert.ok(Object.values(blanks).every((v) => v === undefined), "blank inputs from the filter form are ignored");

  // the same through the route
  const viaRoute = ok(await route(u.manager, "audit-log?entity=Party&page=2"));
  assert.equal(viaRoute.page, 2);
  assert.equal(viaRoute.rows.length, 5);
  rejected(await route(u.manager, "audit-log?from=nonsense"), 422);
});

it("CSV export: the filtered log with a readable change column, and the export itself is audited", async () => {
  const res = await route(u.admin, "audit-log?entity=Party&format=csv");
  assert.equal(res.status, 200);
  assert.match(res.headers?.get("content-type") ?? "", /text\/csv/);
  assert.match(res.headers?.get("content-disposition") ?? "", /attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.csv"/);
  const lines = (res.text ?? "").split("\n");
  assert.equal(lines[0], '"Time (IST)","User","Email","Action","Entity","Record id","Changes / details","IP"');
  assert.equal(lines.length, 1 + 55);
  assert.match(lines[1], /"city: Pune → Nashik 54"/);
  assert.match(lines[1], /"2026-12-10 11:24:00"/, "time printed in IST");
  const exported = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "EXPORT", entity: "AuditLog" }, orderBy: { id: "desc" } });
  assert.equal(exported.userId, u.admin.id);
  assert.deepEqual(JSON.parse(exported.details ?? "{}"), { filters: { entity: "Party" }, rows: 55, capped: false });
  rejected(await route(u.staff, "audit-log?format=csv"), 403);
});

it("record history: module read per entity, row scoping, unknown entities, legacy composites and attachments", async () => {
  const { prisma } = db;
  const { audit } = api.lib;
  const customer = await prisma.party.create({ data: { code: "AL-CUS", name: "History Customer", type: "CUSTOMER", stateCode: 27 } });
  await audit(u.admin.email, "UPDATE", "Party", customer.id, prisma, { userId: u.admin.id, details: { city: { from: null, to: "Satara" } }, ip: "10.9.9.9" });

  const staffView = ok(await route(u.staff, `audit-log/Party/${customer.id}`));
  assert.equal(staffView.entity, "Party");
  assert.equal(staffView.entityLabel, "Party");
  assert.equal(staffView.href, `/parties/${customer.id}`);
  assert.equal(staffView.total, 1);
  assert.equal(staffView.rows[0].diff.city.to, "Satara");
  assert.equal(staffView.rows[0].ip, null, "the client address is for audit-log readers only");
  assert.equal(staffView.canOpenLog, false);
  assert.equal(ok(await route(u.manager, `audit-log/Party/${customer.id}`)).rows[0].ip, "10.9.9.9");
  ok(await route(u.pe, `audit-log/Party/${customer.id}`));
  ok(await route(u.dh, `audit-log/Party/${customer.id}`));
  rejected(await route(u.op, `audit-log/Party/${customer.id}`), 403, /cannot view the history of party records/);
  rejected(await route(u.vendor, `audit-log/Party/${customer.id}`), 403);

  // invoices: Staff reads them, an Operator does not
  await audit(u.staff.email, "ISSUE", "SalesInvoice", 41, prisma, { userId: u.staff.id });
  assert.equal(ok(await route(u.staff, "audit-log/SalesInvoice/41")).total, 1);
  rejected(await route(u.op, "audit-log/SalesInvoice/41"), 403);
  rejected(await route(u.dh, "audit-log/SalesInvoice/41"), 403);

  // unknown or malformed entities are 404, a bad id 400
  rejected(await route(u.admin, "audit-log/Widget/1"), 404, /Unknown audit entity/);
  rejected(await route(u.admin, `audit-log/${encodeURIComponent("Party;drop")}/1`), 404);
  rejected(await route(u.admin, "audit-log/Party/abc"), 400);

  // company and user histories stay with the admin roles
  const company = await prisma.company.create({ data: { name: "History Co", gstin: "27AAAAA0000A1Z5", stateCode: 27, city: "Pune" } });
  await audit(u.admin.email, "UPDATE", "Company", company.id, prisma, {
    userId: u.admin.id, details: { bankAccountNo: { from: "123456789012", to: "998877665544" }, city: { from: "Pune", to: "Pune" } },
  });
  rejected(await route(u.staff, `audit-log/Company/${company.id}`), 403);
  const asManager = ok(await route(u.manager, `audit-log/Company/${company.id}`));
  assert.deepEqual(asManager.rows[0].diff.bankAccountNo, { from: "••••9012", to: "••••5544" }, "the company account number is masked below Admin");
  assert.equal(asManager.href, "/settings");
  const asAdmin = ok(await route(u.admin, `audit-log/Company/${company.id}`));
  assert.deepEqual(asAdmin.rows[0].diff.bankAccountNo, { from: "123456789012", to: "998877665544" });
  await prisma.auditLog.create({ data: { userEmail: u.op.email, action: "LOGIN", entity: "User", entityId: u.op.id } });
  assert.equal(ok(await route(u.manager, `audit-log/User/${u.op.id}`)).total, 1);
  rejected(await route(u.pe, `audit-log/User/${u.op.id}`), 403, /user records/);
  rejected(await route(u.op, `audit-log/User/${u.op.id}`), 403);

  // jobcards are row-scoped: the assigned operator reads its history, another operator does not
  const jc = await prisma.jobcard.create({ data: { number: "JC-AL-1", date: at("2026-12-20T00:00:00.000Z"), itemDescription: "Flange", qtyOrdered: 2, status: "IN_PROGRESS", assignedOperatorId: u.op.id } });
  await audit(u.admin.email, "STATUS", "Jobcard", jc.id, prisma, { userId: u.admin.id, details: { status: { from: "OPEN", to: "IN_PROGRESS" } } });
  await audit(u.admin.email, "UPLOAD", "Attachment:JOBCARD", jc.id, prisma, { userId: u.admin.id });
  const opView = ok(await route(u.op, `audit-log/Jobcard/${jc.id}`));
  assert.equal(opView.total, 2, "the jobcard's own row plus its drawing upload");
  assert.deepEqual(opView.rows.map((r: Json) => r.entity).sort(), ["Attachment:JOBCARD", "Jobcard"]);
  rejected(await route(u.op2, `audit-log/Jobcard/${jc.id}`), 403, /not assigned to you/);
  rejected(await route(u.op2, `audit-log/${encodeURIComponent("Attachment:JOBCARD")}/${jc.id}`), 403);
  assert.equal(ok(await route(u.op, `audit-log/${encodeURIComponent("Attachment:JOBCARD")}/${jc.id}`)).total, 1);
  rejected(await route(u.dh, `audit-log/Jobcard/${jc.id}`), 403, /no drawing assignment in your department/);
  rejected(await route(u.op, "audit-log/Jobcard/999999"), 404);
  ok(await route(u.staff, `audit-log/Jobcard/${jc.id}`));

  // requisitions are row-scoped: a project engineer sees only their own
  const own = await prisma.purchaseRequisition.create({ data: { number: "PR-AL-1", date: at("2026-12-20T00:00:00.000Z"), requestedById: u.pe.id } });
  const other = await prisma.purchaseRequisition.create({ data: { number: "PR-AL-2", date: at("2026-12-20T00:00:00.000Z"), requestedById: u.staff.id } });
  ok(await route(u.pe, `audit-log/PurchaseRequisition/${own.id}`));
  rejected(await route(u.pe, `audit-log/PurchaseRequisition/${other.id}`), 403);

  // "Quotation->SalesOrder" rows carry the sales order id: they show on the SO and, via quotationId, on the quotation
  const q = await prisma.quotation.create({ data: { number: "QT-AL-1", date: at("2026-12-20T00:00:00.000Z"), partyId: customer.id } });
  const so = await prisma.salesOrder.create({ data: { number: "SO-AL-1", date: at("2026-12-21T00:00:00.000Z"), partyId: customer.id, quotationId: q.id } });
  await audit(u.staff.email, "CREATE", "Quotation", q.id, prisma);
  await audit(u.staff.email, "CONVERT", "Quotation->SalesOrder", so.id, prisma);
  const soView = ok(await route(u.staff, `audit-log/SalesOrder/${so.id}`));
  assert.deepEqual(soView.rows.map((r: Json) => [r.action, r.entityLabel]), [["CONVERT", "Quotation → sales order"]]);
  const qView = ok(await route(u.staff, `audit-log/Quotation/${q.id}`));
  assert.deepEqual(qView.rows.map((r: Json) => r.action), ["CONVERT", "CREATE"], "the conversion shows on the quotation too");
  assert.equal(qView.rows[0].record.entity, "SalesOrder");
  assert.equal(qView.rows[0].record.href, `/sales-orders/${so.id}`);
  const composite = ok(await route(u.staff, `audit-log/${encodeURIComponent("Quotation->SalesOrder")}/${so.id}`));
  assert.equal(composite.total, 1);
  rejected(await route(u.dh, `audit-log/${encodeURIComponent("Quotation->SalesOrder")}/${so.id}`), 403);
  assert.equal(api.log.resolveAuditEntity("Quotation->Widget")?.modules.join(), "quotations", "a composite matches by its known prefix");
  assert.equal(api.log.resolveAuditEntity("Widget->SalesOrder"), null);
});

it("truncation: oversized details stay within 8000 characters and the history marks them truncated", async () => {
  const { prisma } = db;
  const party = await prisma.party.create({ data: { code: "AL-BIG", name: "Big Notes Party", type: "CUSTOMER" } });
  await api.lib.audit(u.admin.email, "BULK", "Party", party.id, prisma, { userId: u.admin.id, details: { note: "x".repeat(20000) } });
  const stored = await prisma.auditLog.findFirstOrThrow({ where: { action: "BULK", entityId: party.id } });
  assert.ok((stored.details ?? "").length <= 8000, `stored ${stored.details?.length} characters`);
  const view = ok(await route(u.staff, `audit-log/Party/${party.id}`));
  assert.equal(view.rows[0].truncated, true);
  assert.equal(view.rows[0].diff, null);
  assert.ok(view.rows[0].details.length > 20000, "the original length is kept");
  assert.match(view.rows[0].details.preview, /^\{"note":"xxx/);
  // long text values inside a diff are clipped so the diff itself stays readable
  const { clipDiff, DIFF_TEXT_MAX } = await import("../src/server/api/masterAudit");
  const clipped = clipDiff({ remarks: { from: null, to: "y".repeat(3000) } });
  assert.equal((clipped.remarks.to as string).length, DIFF_TEXT_MAX + 1);
});

it("party, item and company edits record field diffs with the acting user; the preferred vendor syncs ItemVendor", async () => {
  const { prisma } = db;
  const { createParty, updateParty } = api.parties;
  const created = ok(await call(createParty({ name: "Diff Traders", type: "CUSTOMER", stateCode: 27, city: "Pune" }, u.admin)));
  ok(await call(updateParty(String(created.id), {
    city: "Nashik", creditLimit: 250000, contacts: [{ name: "Ravi Patil", designation: "Purchase", phone: "9800000001", isPrimary: true }],
  }, u.staff)));
  const partyRow = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Party", entityId: created.id, action: "UPDATE" }, orderBy: { id: "desc" } });
  assert.equal(partyRow.userId, u.staff.id, "the acting user is stored");
  assert.equal(partyRow.userEmail, u.staff.email);
  const partyDiff = JSON.parse(partyRow.details ?? "{}");
  assert.deepEqual(partyDiff.city, { from: "Pune", to: "Nashik" });
  assert.deepEqual(partyDiff.creditLimit, { from: 0, to: 250000 });
  assert.deepEqual(partyDiff.contacts, { from: [], to: ["Ravi Patil · Purchase · 9800000001 · primary"] });
  assert.equal(partyDiff.name, undefined, "unchanged fields are not listed");
  assert.equal(partyDiff.updatedAt, undefined, "only form fields are diffed");
  // a save that changes nothing still leaves an UPDATE row, with no details
  ok(await call(updateParty(String(created.id), { city: "Nashik" }, u.staff)));
  const noop = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Party", entityId: created.id, action: "UPDATE" }, orderBy: { id: "desc" } });
  assert.notEqual(noop.id, partyRow.id);
  assert.equal(noop.details, null);
  // a failed validation writes nothing
  const before = await prisma.auditLog.count();
  assert.equal((await call(updateParty(String(created.id), { creditLimit: "lots" }, u.staff))).status, 422);
  assert.equal(await prisma.auditLog.count(), before);

  // items: the diff, the preferred-vendor sync and readable names in the history
  const { createItem, updateItem } = api.items;
  const supA = ok(await call(createParty({ name: "Alpha Steels", type: "SUPPLIER" }, u.admin)));
  const supB = ok(await call(createParty({ name: "Beta Metals", type: "SUPPLIER" }, u.admin)));
  const item = ok(await call(createItem({ name: "EN8 Bar 40", type: "RAW_MATERIAL", purchaseRate: 92, preferredVendorId: supA.id }, u.admin)));
  const vendors = async () => (await prisma.itemVendor.findMany({ where: { itemId: item.id }, orderBy: { partyId: "asc" } })).map((v) => [v.partyId, v.isPreferred]);
  assert.deepEqual(await vendors(), [[supA.id, true]], "create: the preferred vendor gets a preferred ItemVendor row");
  ok(await call(updateItem(String(item.id), { purchaseRate: 96, preferredVendorId: supB.id, rack: "R-12" }, u.staff)));
  assert.deepEqual(await vendors(), [[supA.id, false], [supB.id, true]], "update: the new vendor is preferred, the old one is not");
  const itemRow = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Item", entityId: item.id, action: "UPDATE" }, orderBy: { id: "desc" } });
  assert.equal(itemRow.userId, u.staff.id);
  assert.deepEqual(JSON.parse(itemRow.details ?? "{}"), {
    purchaseRate: { from: 92, to: 96 },
    rack: { from: null, to: "R-12" },
    preferredVendorId: { from: supA.id, to: supB.id },
  });
  const history = ok(await route(u.staff, `audit-log/Item/${item.id}`));
  assert.equal(history.refs.preferredVendorId[String(supA.id)], `Alpha Steels (${supA.code})`, "vendor ids are shown by name");
  assert.equal(api.view.formatAuditValue(supB.id, "preferredVendorId", history.refs), `Beta Metals (${supB.code})`);
  ok(await call(updateItem(String(item.id), { preferredVendorId: "" }, u.staff)));
  assert.deepEqual(await vendors(), [[supA.id, false], [supB.id, false]], "clearing the preferred vendor unmarks every row");
  const cleared = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Item", entityId: item.id, action: "UPDATE" }, orderBy: { id: "desc" } });
  assert.deepEqual(JSON.parse(cleared.details ?? "{}"), { preferredVendorId: { from: supB.id, to: null } });
  // re-choosing a vendor with an existing price-list row flips it back
  ok(await call(updateItem(String(item.id), { preferredVendorId: supA.id }, u.staff)));
  assert.deepEqual(await vendors(), [[supA.id, true], [supB.id, false]]);

  // company profile (PUT /company/:id): Admin only, diffed
  const { updateMaster } = api.masters;
  const company = (await prisma.company.findFirst()) ?? (await prisma.company.create({ data: { name: "Diff Co", gstin: "27AAAAA0000A1Z5", stateCode: 27, city: "Pune" } }));
  rejected(await call(updateMaster("company", String(company.id), { city: "Nashik" }, u.manager)), 403);
  rejected(await call(updateMaster("company", String(company.id), { stateCode: "x" }, u.admin)), 400);
  ok(await call(updateMaster("company", String(company.id), { city: "Nashik", phone: "020-40000000", stateCode: company.stateCode }, u.admin)));
  const companyRow = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Company", entityId: company.id, action: "UPDATE" }, orderBy: { id: "desc" } });
  assert.equal(companyRow.userId, u.admin.id);
  assert.deepEqual(JSON.parse(companyRow.details ?? "{}"), {
    city: { from: company.city, to: "Nashik" },
    phone: { from: company.phone, to: "020-40000000" },
  });
  assert.equal((await prisma.company.findUniqueOrThrow({ where: { id: company.id } })).city, "Nashik");
  // a missing company row maps to 404 exactly as before (Prisma P2025 through the route's error mapping)
  rejected(await call(updateMaster("company", "999999", { city: "Nowhere" }, u.admin).catch((e) => api.lib.errorResponse(e))), 404);
});

it("action filter: free-text round-2 actions group under their verb; unmapped entities get no history link", async () => {
  const { prisma } = db;
  await prisma.auditLog.create({ data: { userEmail: u.admin.email, action: "CREATE r1 · 2 parameters", entity: "QualityTemplate", entityId: 3 } });
  // an audited entity without a history mapping (Timesheet has one since the round-3 follow-ups)
  await prisma.auditLog.create({ data: { userEmail: u.admin.email, action: "CREATED_BY_IMPORT", entity: "JobcardOperationAssignee", entityId: 4 } });
  const created = await api.log.listAuditLog({ action: "CREATE", entity: "QualityTemplate" }, u.admin);
  assert.equal(created.total, 1, "a verb matches the free-text actions that start with it");
  assert.equal((await api.log.listAuditLog({ action: "CREATE", entity: "JobcardOperationAssignee" }, u.admin)).total, 0, "CREATED_BY_IMPORT is another verb");
  const options = await api.log.auditFilterOptions();
  assert.ok(options.actions.some((a) => a.value === "CREATE"));
  assert.ok(!options.actions.some((a) => a.value.includes("·")), "free text is not offered as an action");
  assert.equal(api.log.actionVerb("RESULT_OVERRIDE FAIL→PASS: reason"), "RESULT_OVERRIDE");
  const ts = (await api.log.listAuditLog({ entity: "JobcardOperationAssignee" }, u.admin)).rows[0];
  assert.equal(ts.record?.historyHref, null, "no history page for an entity without a mapping");
  assert.equal(created.rows[0].record?.historyHref, "/settings/audit/QualityTemplate/3");
  rejected(await thrown(async () => api.log.parseAuditFilters(new URLSearchParams("action=A%00B"))), 422);
});

it("display helpers: labels, values and the change summary", () => {
  const { fieldLabel, actionLabel, formatAuditValue, changedFieldsSummary, auditActor } = api.view;
  assert.equal(fieldLabel("creditLimit"), "Credit limit");
  assert.equal(fieldLabel("someNewField"), "Some new field");
  assert.equal(actionLabel("DEMO_LOGIN"), "Demo login");
  assert.equal(actionLabel("STATUS:APPROVED"), "Status: approved");
  assert.equal(formatAuditValue(null), "—");
  assert.equal(formatAuditValue(true), "Yes");
  assert.equal(formatAuditValue(250000), "2,50,000");
  assert.equal(formatAuditValue("2026-12-24T00:00:00.000Z"), "24 Dec 2026");
  assert.equal(formatAuditValue(["a", "b"]), "a\nb");
  assert.equal(changedFieldsSummary({ a: { from: 1, to: 2 }, city: { from: 1, to: 2 }, rack: { from: 1, to: 2 }, mrp: { from: 1, to: 2 } }), "A, City, Rack / bin +1 more");
  assert.equal(auditActor({ user: { id: null, name: null, email: null } }), "System");
  assert.equal(api.log.entityLabel("Attachment:VENDOR_BILL"), "Attachment (vendor bill)");
  assert.equal(api.log.entityHref("PurchaseRequisition", 4), "/requisitions/4");
  assert.equal(api.log.entityHref("Payment", 4), null);
});

/* ───────── review fixes ───────── */

it("review: bank account numbers in a party's history follow the party page (masked below parties write)", async () => {
  const { prisma } = db;
  const { createParty, updateParty } = api.parties;
  const sup = ok(await call(createParty({
    name: "Masked Bank Supplier", type: "SUPPLIER", bankName: "Fictional Co-operative Bank", bankIfsc: "ABCD0123456", bankAccountNo: "111122223333",
  }, u.admin)));
  ok(await call(updateParty(String(sup.id), { bankAccountNo: "444455556666", bankAccountNoConfirm: "444455556666" }, u.staff)));
  const row = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Party", entityId: sup.id, action: "UPDATE" }, orderBy: { id: "desc" } });
  assert.deepEqual(JSON.parse(row.details ?? "{}").bankAccountNo, { from: "111122223333", to: "444455556666" }, "the stored diff keeps the numbers");
  for (const who of ["admin", "manager", "staff"] as const) {
    const view = ok(await route(u[who], `audit-log/Party/${sup.id}`));
    assert.deepEqual(view.rows[0].diff.bankAccountNo, { from: "111122223333", to: "444455556666" }, `${who} (parties write) sees the numbers`);
  }
  for (const who of ["pe", "dh"] as const) {
    const view = ok(await route(u[who], `audit-log/Party/${sup.id}`));
    assert.deepEqual(view.rows[0].diff.bankAccountNo, { from: "••••3333", to: "••••6666" }, `${who} (parties read) sees them masked, as on the party page`);
    assert.doesNotMatch(JSON.stringify(view), /111122223333|444455556666/);
  }
  // a truncated preview that mentions bank details is hidden below parties write; writers still read it
  await api.lib.audit(u.admin.email, "BULK", "Party", sup.id, prisma, { userId: u.admin.id, details: { bankAccountNo: "444455556666", note: "z".repeat(9000) } });
  const peView = ok(await route(u.pe, `audit-log/Party/${sup.id}`));
  assert.equal(peView.rows[0].truncated, true);
  assert.doesNotMatch(peView.rows[0].details.preview, /4444/);
  const staffView = ok(await route(u.staff, `audit-log/Party/${sup.id}`));
  assert.match(staffView.rows[0].details.preview, /444455556666/);
});

it("review: the action menu and the action filter agree for ':' and '+' actions (crm STATUS:…, UPDATE+STAGE:…)", async () => {
  const { prisma } = db;
  await prisma.auditLog.createMany({
    data: [
      { userEmail: u.staff.email, action: "STATUS:QUALIFIED", entity: "Lead", entityId: 71 },
      { userEmail: u.staff.email, action: "STATUS:LOST", entity: "Lead", entityId: 72 },
      { userEmail: u.staff.email, action: "UPDATE+STAGE:WON", entity: "Deal", entityId: 73 },
      { userEmail: u.staff.email, action: "UPDATE", entity: "Deal", entityId: 73 },
      { userEmail: u.staff.email, action: "STAGE:NEGOTIATION", entity: "Deal", entityId: 73 },
      { userEmail: u.staff.email, action: "ODD#ACTION", entity: "Deal", entityId: 74 },
    ],
  });
  const { listAuditLog, auditFilterOptions, actionVerb } = api.log;
  assert.equal(actionVerb("STATUS:QUALIFIED"), "STATUS");
  assert.equal(actionVerb("UPDATE+STAGE:WON"), "UPDATE");
  assert.equal(actionVerb("ODD#ACTION"), "ODD#ACTION", "a leading word without a verb separator is not split off");
  assert.equal((await listAuditLog({ action: "STATUS", entity: "Lead" }, u.admin)).total, 2, "STATUS finds STATUS:QUALIFIED and STATUS:LOST");
  assert.equal((await listAuditLog({ action: "UPDATE", entity: "Deal" }, u.admin)).total, 2, "UPDATE finds UPDATE+STAGE:WON too");
  assert.equal((await listAuditLog({ action: "STAGE", entity: "Deal" }, u.admin)).total, 1);
  assert.equal((await listAuditLog({ action: "ODD#ACTION" }, u.admin)).total, 1);
  assert.equal((await listAuditLog({ action: "ODD" }, u.admin)).total, 0);
  // every verb the menu offers finds exactly the rows it counts
  const options = await auditFilterOptions();
  assert.ok(options.actions.some((a) => a.value === "STATUS") && !options.actions.some((a) => a.value.includes(":")));
  for (const a of options.actions) {
    assert.equal((await listAuditLog({ action: a.value }, u.admin)).total, a.count, `menu verb ${a.value}`);
  }
});

it("review: material requirements and reservations of a work order are row-scoped like their own screens", async () => {
  const { prisma } = db;
  const { audit } = api.lib;
  const item = await prisma.item.create({ data: { code: "AL-RM-SCOPE", name: "Scope bar" } });
  const day = at("2026-12-20T00:00:00.000Z");
  const jcOwn = await prisma.jobcard.create({ data: { number: "JC-AL-OWN", date: day, itemDescription: "Shaft", qtyOrdered: 1, status: "IN_PROGRESS", projectEngineerId: u.pe.id } });
  const jcOther = await prisma.jobcard.create({ data: { number: "JC-AL-OTHER", date: day, itemDescription: "Hub", qtyOrdered: 1, status: "IN_PROGRESS", assignedOperatorId: u.op.id } });
  const mrOwn = await prisma.materialRequirement.create({ data: { number: "MR-AL-OWN", date: day, source: "MANUAL", qty: 1, jobcardId: jcOwn.id } });
  const mrOther = await prisma.materialRequirement.create({ data: { number: "MR-AL-OTHER", date: day, source: "MANUAL", qty: 1, jobcardId: jcOther.id } });
  const mrFree = await prisma.materialRequirement.create({ data: { number: "MR-AL-FREE", date: day, source: "MANUAL", qty: 1 } });
  const resOther = await prisma.stockReservation.create({ data: { itemId: item.id, qty: 2, refType: "JOBCARD", refId: jcOther.id } });
  const resViaMr = await prisma.stockReservation.create({ data: { itemId: item.id, qty: 1, refType: "MATERIAL_REQUIREMENT", refId: mrOther.id } });
  const resOwn = await prisma.stockReservation.create({ data: { itemId: item.id, qty: 1, refType: "MATERIAL_REQUIREMENT", refId: mrOwn.id } });
  const resManual = await prisma.stockReservation.create({ data: { itemId: item.id, qty: 1, refType: "MANUAL", refId: 0 } });
  for (const mr of [mrOwn, mrOther, mrFree]) await audit(u.staff.email, "CREATE", "MaterialRequirement", mr.id, prisma, { userId: u.staff.id });
  for (const r of [resOther, resViaMr, resOwn, resManual]) await audit(u.staff.email, "RESERVE", "StockReservation", r.id, prisma, { userId: u.staff.id });

  // material requirements (PE write, DH read): the jobcard scope decides for linked ones
  rejected(await route(u.pe, `audit-log/MaterialRequirement/${mrOther.id}`), 403, /not assigned to you/);
  rejected(await route(u.dh, `audit-log/MaterialRequirement/${mrOther.id}`), 403, /no drawing assignment in your department/);
  assert.equal(ok(await route(u.pe, `audit-log/MaterialRequirement/${mrOwn.id}`)).total, 1);
  assert.equal(ok(await route(u.dh, `audit-log/MaterialRequirement/${mrFree.id}`)).total, 1, "an unlinked requirement is open to module readers");
  assert.equal(ok(await route(u.staff, `audit-log/MaterialRequirement/${mrOther.id}`)).total, 1, "unscoped roles see every requirement");
  rejected(await route(u.op, `audit-log/MaterialRequirement/${mrOwn.id}`), 403, /cannot view the history/);
  rejected(await route(u.pe, "audit-log/MaterialRequirement/999999"), 404);

  // reservations (PE / DH read): directly on a jobcard, or through that jobcard's requirement
  rejected(await route(u.pe, `audit-log/StockReservation/${resOther.id}`), 403, /not assigned to you/);
  rejected(await route(u.pe, `audit-log/StockReservation/${resViaMr.id}`), 403, /not assigned to you/);
  rejected(await route(u.dh, `audit-log/StockReservation/${resOther.id}`), 403);
  assert.equal(ok(await route(u.pe, `audit-log/StockReservation/${resOwn.id}`)).total, 1);
  assert.equal(ok(await route(u.pe, `audit-log/StockReservation/${resManual.id}`)).total, 1, "a manual reservation is open to module readers");
  assert.equal(ok(await route(u.manager, `audit-log/StockReservation/${resOther.id}`)).total, 1);
  assert.equal(api.log.entityHref("StockReservation", resOwn.id), `/stock-reservations/${resOwn.id}`);
});

it("review: an entity + record id filter is that record's history (a conversion row carries the sales order id)", async () => {
  const { prisma } = db;
  const { audit } = api.lib;
  const party = await prisma.party.create({ data: { code: "AL-QSO", name: "Conversion Customer", type: "CUSTOMER" } });
  const day = at("2026-12-22T00:00:00.000Z");
  // quotation 9001 is unrelated; sales order 9001 was converted from quotation 9002
  await prisma.quotation.create({ data: { id: 9001, number: "QT-AL-9001", date: day, partyId: party.id } });
  await prisma.quotation.create({ data: { id: 9002, number: "QT-AL-9002", date: day, partyId: party.id } });
  await prisma.salesOrder.create({ data: { id: 9001, number: "SO-AL-9001", date: day, partyId: party.id, quotationId: 9002 } });
  await audit(u.staff.email, "CREATE", "Quotation", 9001, prisma);
  await audit(u.staff.email, "CONVERT", "Quotation->SalesOrder", 9001, prisma);
  const { listAuditLog } = api.log;
  const unrelated = await listAuditLog({ entity: "Quotation", entityId: 9001 }, u.admin);
  assert.deepEqual(unrelated.rows.map((r) => [r.action, r.entity]), [["CREATE", "Quotation"]], "quotation 9001 does not show sales order 9001's conversion");
  const source = await listAuditLog({ entity: "Quotation", entityId: 9002 }, u.admin);
  assert.deepEqual(source.rows.map((r) => r.action), ["CONVERT"], "the source quotation lists its conversion, as on its history page");
  assert.equal((await listAuditLog({ entity: "SalesOrder", entityId: 9001 }, u.admin)).total, 1);
  assert.equal((await listAuditLog({ entity: "Quotation", entityId: 9002 }, u.admin)).total, ok(await route(u.admin, "audit-log/Quotation/9002")).total);
  assert.equal((await listAuditLog({ entity: "Quotation" }, u.admin)).rows.filter((r) => r.entityId === 9001).length, 2, "without a record id the prefix match stays");
});

it("review: the CSV starts with the UTF-8 byte-order mark; nested from/to details read as a change", async () => {
  const res = await api.log.auditLogCsvResponse({ entity: "Party" }, u.admin);
  assert.equal(res.status, 200);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "Excel needs the BOM to read → and • correctly");
  assert.match(new TextDecoder().decode(bytes.slice(3, 40)), /^"Time \(IST\)","User"/);
  const { formatAuditValue } = api.view;
  assert.equal(formatAuditValue({ from: 1200, to: 1500 }, "total"), "1,200 → 1,500");
  assert.equal(formatAuditValue({ from: "SENT", to: null }), "SENT → —");
  assert.equal(formatAuditValue({ from: 1, to: 2, extra: true }), "From: 1, To: 2, Extra: Yes", "only a bare {from, to} pair is a change");
});

it("review: an object in the details reads as labelled pairs, a list of objects as one entry per element", () => {
  const { formatAuditValue } = api.view;
  // a dispatch line as DispatchChallan rows record it (/dispatch/:id History)
  const line = { itemId: 19, qty: 5, warehouseId: 3, salesOrderLineId: null };
  assert.equal(formatAuditValue(line), "Item: 19, Quantity: 5, Warehouse: 3, Sales order line: —");
  assert.equal(formatAuditValue({ itemId: 19, note: undefined }, "lines", { itemId: { 19: "RT-BRK-01 RT Demo Bracket" } }), "Item: RT-BRK-01 RT Demo Bracket, Note: —", "ids resolve per member field");
  assert.equal(
    formatAuditValue([line, { itemId: 20, qty: 2.5, warehouseId: 3, salesOrderLineId: 7 }], "lines"),
    "Item: 19, Quantity: 5, Warehouse: 3, Sales order line: —; Item: 20, Quantity: 2.5, Warehouse: 3, Sales order line: 7",
  );
  assert.equal(formatAuditValue({ status: { from: "DRAFT", to: "DISPATCHED" }, remarks: "Gate pass 12" }), "Status: DRAFT → DISPATCHED, Remarks: Gate pass 12", "nested changes keep their arrow");
  assert.equal(formatAuditValue({}), "—");
  assert.equal(formatAuditValue(["a", "b"]), "a\nb", "a list of plain values keeps one value per line");
  assert.ok(!formatAuditValue({ lines: [line] }).includes("{"), "no raw JSON");
});

it("review: ids inside the details (a dispatch's lines, a create payload) resolve to names too", async () => {
  const { prisma } = db;
  const wh = await prisma.warehouse.create({ data: { code: "WH-AL-REF", name: "Ref stores" } });
  const item = await prisma.item.create({ data: { code: "AL-REF-01", name: "Ref bracket" } });
  const party = await prisma.party.create({ data: { code: "AL-REF-C", name: "Ref Customer", type: "CUSTOMER" } });
  const row = {
    id: 1, at: "2026-12-23T06:00:00.000Z", action: "CREATE", entity: "DispatchChallan", entityLabel: "Dispatch", entityId: 6,
    user: { id: null, name: null, email: null }, ip: null, truncated: false, diff: null,
    details: { partyId: party.id, cogs: 5600, invoiceId: null, lines: [{ itemId: item.id, qty: 5, warehouseId: wh.id, salesOrderLineId: null }] },
  } as unknown as Parameters<typeof api.log.resolveAuditRefs>[0][number];
  const refs = await api.log.resolveAuditRefs([row], prisma);
  assert.deepEqual(refs, {
    partyId: { [party.id]: "Ref Customer (AL-REF-C)" },
    itemId: { [item.id]: "AL-REF-01 Ref bracket" },
    warehouseId: { [wh.id]: "Ref stores (WH-AL-REF)" },
  });
  const text = api.view.formatAuditValue((row.details as { lines: unknown }).lines, "lines", refs);
  assert.equal(text, "Item: AL-REF-01 Ref bracket, Quantity: 5, Warehouse: Ref stores (WH-AL-REF), Sales order line: —");
  assert.equal(api.view.fieldLabel("cogs"), "COGS");
  assert.equal(api.view.fieldLabel("bomId"), "BOM");
});

it("review: NCRs, service calls, service contracts and timesheet entries have a history and link their records", async () => {
  const { prisma } = db;
  const { audit } = api.lib;
  const party = await prisma.party.create({ data: { code: "AL-SVC", name: "Service Desk Customer", type: "CUSTOMER" } });
  const day = at("2026-12-23T00:00:00.000Z");
  const ncrOther = await prisma.qualityNcr.create({ data: { number: "NCR-AL-0001", date: day, description: "Burr on bore", ownerId: u.admin.id, createdById: u.admin.id } });
  const ncrOwn = await prisma.qualityNcr.create({ data: { number: "NCR-AL-0002", date: day, description: "Scratch on face", ownerId: u.op.id } });
  const serviceCall = await prisma.serviceCall.create({ data: { number: "SC-AL-0001", partyId: party.id, issue: "Pump leaks at the seal" } });
  const contract = await prisma.serviceContract.create({
    data: { number: "AMC-AL-0001", partyId: party.id, startDate: day, endDate: at("2027-12-22T00:00:00.000Z") },
  });
  const project = await prisma.project.create({ data: { code: "PRJ-AL-TS", name: "Timesheet project" } });
  const sheet = await prisma.timesheet.create({ data: { userId: u.staff.id, projectId: project.id, date: day, hours: 4 } });
  const records: [string, number, string | null, string][] = [
    ["QualityNcr", ncrOther.id, `/quality-templates/ncr/${ncrOther.id}`, "NCR"],
    ["ServiceCall", serviceCall.id, `/service-calls/${serviceCall.id}`, "Service call"],
    ["ServiceContract", contract.id, `/service-calls/contracts/${contract.id}`, "Service contract"],
    ["Timesheet", sheet.id, null, "Timesheet"],
  ];
  for (const [entity, id] of records) await audit(u.admin.email, "CREATE", entity, id, prisma);
  await audit(u.op.email, "UPDATE", "QualityNcr", ncrOwn.id, prisma);

  for (const [entity, id, href, label] of records) {
    assert.ok(api.log.resolveAuditEntity(entity), `${entity} resolves`);
    const history = ok(await route(u.admin, `audit-log/${entity}/${id}`));
    assert.equal(history.total, 1, `${entity} history`);
    assert.equal(history.entityLabel, label);
    assert.equal(history.href, href, `${entity} record link`);
    const [row] = (await api.log.listAuditLog({ entity, entityId: id }, u.admin)).rows;
    assert.deepEqual(row.record, { entity, id, href, historyHref: `/settings/audit/${entity}/${id}` }, `${entity} log row`);
  }
  // timesheet entries have no detail page: their history is for audit-log readers (Admin, Manager)
  rejected(await route(u.staff, `audit-log/Timesheet/${sheet.id}`), 403);
  assert.equal(ok(await route(u.manager, `audit-log/Timesheet/${sheet.id}`)).total, 1);
  // NCRs keep the row scope of /quality-templates/ncr/:id: outside ncrWhereForUser the history is not found
  rejected(await route(u.op, `audit-log/QualityNcr/${ncrOther.id}`), 404);
  assert.equal(ok(await route(u.op, `audit-log/QualityNcr/${ncrOwn.id}`)).total, 1, "the operator's own NCR");
  assert.equal(ok(await route(u.staff, `audit-log/QualityNcr/${ncrOther.id}`)).total, 1, "internal roles see every NCR");
  // service calls have no row scope: every service-calls reader gets the history
  assert.equal(ok(await route(u.op, `audit-log/ServiceCall/${serviceCall.id}`)).total, 1);
  rejected(await route(u.vendor, `audit-log/ServiceContract/${contract.id}`), 403);
  // each history is gated by the module the record's own detail page requires
  for (const [entity, folder] of [["QualityNcr", "quality-templates/ncr/[id]"], ["ServiceCall", "service-calls/[id]"], ["ServiceContract", "service-calls/contracts/[id]"]]) {
    const page = fs.readFileSync(path.join(__dirname, "..", "src", "app", "(dashboard)", folder, "page.tsx"), "utf8");
    assert.equal(api.log.ENTITY_MODULE[entity], /requirePageAccess\("([^"]+)"\)/.exec(page)?.[1], `${entity} history is gated like ${folder}`);
  }
});

it("every audit record link opens a real detail page", () => {
  // ENTITY_PATH is private: read it from the source and check each base against the page routes under src/app.
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "server", "api", "auditLog.ts"), "utf8");
  const map = /const ENTITY_PATH[^=]*=\s*\{([\s\S]*?)\n\};/.exec(src)?.[1] ?? "";
  const bases = [...map.matchAll(/(\w+): "(\/[^"]+\/)"/g)].map((m) => [m[1], m[2]] as const);
  assert.ok(bases.length > 40, `parsed ${bases.length} ENTITY_PATH entries`);
  for (const [entity, base] of bases) {
    const page = path.join(__dirname, "..", "src", "app", "(dashboard)", ...base.split("/").filter(Boolean), "[id]", "page.tsx");
    assert.ok(fs.existsSync(page), `${entity}: ${base}:id has no detail page`);
    assert.equal(api.log.entityHref(entity, 7), `${base}7`, `${entity} record link`);
  }
  // a process has only an edit page (write access): no record link, the history link stays
  assert.equal(api.log.entityHref("Process", 7), null);
});
