import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round 4 · project links: the project page, its cost sheet and its MRP runs link a document only
 * when the viewer can open it (openableProjectHrefs: the page's module, then the record's row scope,
 * with the rules the detail pages apply), and the project's team notices link the project page only
 * for roles that can open it. Managing the project widens no scope.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Key = "admin" | "mgr" | "staff" | "pe1" | "pe2" | "dh" | "op";

async function body(promise: Promise<Response>): Promise<Json> {
  const res = await promise;
  const json = await res.json();
  assert.ok(res.status >= 200 && res.status < 300, `Expected success, got ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

describe("round 4 · project links open only inside the viewer's scope; team notices link only for pm readers", () => {
  let db: TestDb;
  let scope: typeof import("../src/lib/projectLinkScope");
  let pm: typeof import("../src/server/api/pm");
  const u = {} as Record<Key, SessionUser>;
  let today = "";
  let seq = 0;
  const next = () => ++seq;
  let dept = 0;
  let customer = 0;
  let vendor = 0;
  let itemId = 0;
  let warehouseId = 0;
  let projectId = 0;
  let soId = 0;
  const jc = { own: { id: 0, number: "" }, other: { id: 0, number: "" } };
  const rec = {} as Record<"bOwn" | "bOther" | "isOwn" | "isOther" | "qOwn" | "qOther" | "ncrOther" | "ncrMine" | "rqMine" | "rqDept" | "vwoOwnDept" | "vwoOther", number>;

  /** Every record href of the fixture, by kind. */
  const hrefs = () => ({
    jobcards: [`/jobcards/${jc.own.id}`, `/jobcards/${jc.other.id}`],
    production: [`/production/${rec.bOwn}`, `/production/${rec.bOther}`],
    issueSlips: [`/issue-slips/${rec.isOwn}`, `/issue-slips/${rec.isOther}`],
    quality: [`/quality/${rec.qOwn}`, `/quality/${rec.qOther}`, `/quality/${rec.qOwn}/print`],
    ncrs: [`/quality-templates/ncr/${rec.ncrOther}`, `/quality-templates/ncr/${rec.ncrMine}`],
    requisitions: [`/requisitions/${rec.rqMine}`, `/requisitions/${rec.rqDept}`],
    vwos: [`/vendor-work-orders/${rec.vwoOwnDept}`, `/vendor-work-orders/${rec.vwoOther}`],
    moduleOnly: [`/sales-orders/${soId}`, "/dispatch/1", "/invoices/1", "/boms/1", "/credit-notes?q=CN-PL-1", `/pm/projects/${projectId}`],
  });
  const all = () => Object.values(hrefs()).flat();
  const sorted = (xs: Iterable<string>) => [...xs].sort();

  before(async () => {
    db = await setupPrismaTestDb();
    scope = await import("../src/lib/projectLinkScope");
    pm = await import("../src/server/api/pm");
    const lib = await import("../src/lib/pm");
    today = (await import("../src/lib/format")).todayISO();
    await db.prisma.company.create({ data: { name: "Link Scope Test Works", gstin: "27AAAAA0000A1Z5" } });
    dept = (await db.prisma.department.create({ data: { code: "FAB", name: "Fabrication" } })).id;
    const roles: [Key, SessionUser["role"]][] = [
      ["admin", "ADMIN"], ["mgr", "MANAGER"], ["staff", "STAFF"], ["pe1", "PROJECT_ENGINEER"], ["pe2", "PROJECT_ENGINEER"],
      ["dh", "DEPARTMENT_HEAD"], ["op", "OPERATOR"],
    ];
    for (const [key, role] of roles) {
      const r = await db.prisma.user.create({
        data: { email: `${key}@links.test`, name: `LS ${key}`, passwordHash: "unused", role, departmentId: key === "dh" ? dept : null },
      });
      u[key] = { id: r.id, email: r.email, name: r.name, role, ...(key === "dh" ? { departmentId: dept } : {}) };
    }
    customer = (await db.prisma.party.create({ data: { code: "C-LS1", name: "Test Gearboxes", type: "CUSTOMER" } })).id;
    vendor = (await db.prisma.party.create({ data: { code: "S-LS1", name: "Test Platers", type: "SUPPLIER" } })).id;
    itemId = (await db.prisma.item.create({ data: { code: "FG-LS1", name: "Guard frame" } as never })).id;
    warehouseId = (await db.prisma.warehouse.create({ data: { code: "WH-LS", name: "Main store" } })).id;
    soId = (await db.prisma.salesOrder.create({
      data: { number: "SO-LS-1", date: new Date(), partyId: customer, status: "CONFIRMED", subtotal: 1000, total: 1180, lines: { create: [{ itemId, description: "Guard frame", qty: 10, rate: 100 }] } },
    })).id;

    // PE1 manages the project; one of its jobcards is his, the other belongs to PE2 and is drawn by the fabrication department.
    projectId = (await body(pm.createProject({
      name: "Guard frames for line 2", partyId: customer, salesOrderId: soId, managerId: u.pe1.id, startDate: today, endDate: lib.addDaysIso(today, 30),
    }, u.pe1))).id;
    const card = async (engineer: number, est: number) => db.prisma.jobcard.create({
      data: {
        number: `JC-LS-${next()}`, date: new Date(), itemDescription: "Guard frame", qtyOrdered: 4, status: "DRAFT", projectId, projectEngineerId: engineer,
        operations: { create: [{ sequence: 1, processName: "Welding", estimatedHours: est }] },
      },
    });
    const own = await card(u.pe1.id, 2);
    const other = await card(u.pe2.id, 3);
    jc.own = { id: own.id, number: own.number };
    jc.other = { id: other.id, number: other.number };
    const drawing = await db.prisma.attachment.create({
      data: { refType: "JOBCARD", refId: other.id, filename: "frame.pdf", storedName: "frame-ls.pdf", mimeType: "application/pdf", size: 10 },
    });
    await db.prisma.assignment.create({ data: { attachmentId: drawing.id, assignedById: u.mgr.id, assignedToId: u.op.id, departmentId: dept } });

    const batch = (jobcardId: number) => db.prisma.productionBatch.create({ data: { number: `PB-LS-${next()}`, date: new Date(), itemId, qtyPlanned: 2, jobcardId } });
    rec.bOwn = (await batch(own.id)).id;
    rec.bOther = (await batch(other.id)).id;
    const slip = (jobcardId: number) => db.prisma.issueSlip.create({ data: { number: `IS-LS-${next()}`, date: new Date(), warehouseId, bay: "B1", jobcardId } });
    rec.isOwn = (await slip(own.id)).id;
    rec.isOther = (await slip(other.id)).id;
    const check = (j: { id: number; number: string }) => db.prisma.qualityCheck.create({
      data: { number: `QC-LS-${next()}`, date: new Date(), refType: "JOBCARD", refNo: j.number, jobcardId: j.id },
    });
    rec.qOwn = (await check(jc.own)).id;
    rec.qOther = (await check(jc.other)).id;
    const ncr = (data: Record<string, unknown>) => db.prisma.qualityNcr.create({ data: { number: `NCR-LS-${next()}`, date: new Date(), description: "Weld porosity", ...data } });
    rec.ncrOther = (await ncr({ jobcardId: other.id })).id;
    rec.ncrMine = (await ncr({ jobcardId: other.id, ownerId: u.pe1.id })).id;
    const indent = (data: Record<string, unknown>) => db.prisma.purchaseRequisition.create({ data: { number: `PR-LS-${next()}`, date: new Date(), projectId, ...data } });
    rec.rqMine = (await indent({ requestedById: u.pe1.id })).id;
    rec.rqDept = (await indent({ requestedById: u.mgr.id, departmentId: dept })).id;
    const vwo = (data: Record<string, unknown>) => db.prisma.vendorWorkOrder.create({ data: { number: `VWO-LS-${next()}`, date: new Date(), partyId: vendor, ...data } });
    rec.vwoOwnDept = (await vwo({ jobcardId: own.id, departmentId: dept })).id;
    rec.vwoOther = (await vwo({ jobcardId: other.id })).id;
  });

  after(async () => {
    await db?.cleanup();
  });

  it("a project engineer managing the project opens only his own jobcard and the records in his scope", async () => {
    const h = hrefs();
    const set = await scope.openableProjectHrefs(u.pe1, [...all(), null, undefined, "", "/jobcards/0", "/jobcards/99999999999", "/jobcards/99999"]);
    assert.ok(set.has(`/jobcards/${jc.own.id}`), "his own jobcard");
    assert.ok(!set.has(`/jobcards/${jc.other.id}`), "the project's other jobcard (PE2's) is not his, though he manages the project");
    assert.deepEqual(sorted(set), sorted([
      h.jobcards[0], h.production[0], h.issueSlips[0], h.quality[0], h.quality[2],
      h.ncrs[1], h.requisitions[0], h.vwos[0],
      `/sales-orders/${soId}`, "/dispatch/1", "/invoices/1", "/boms/1", `/pm/projects/${projectId}`,
    ]), "no credit notes (no module), nothing outside his row scope, no bogus id");
  });

  it("a department head: no sales-order or dispatch link (no module); the department's jobcard, indent and work order", async () => {
    const h = hrefs();
    const expected = sorted([
      h.jobcards[1], h.production[1], h.issueSlips[1], h.quality[1], h.ncrs[0], h.ncrs[1], h.requisitions[1], h.vwos[0],
      "/boms/1", `/pm/projects/${projectId}`,
    ]);
    const set = await scope.openableProjectHrefs(u.dh, all());
    assert.ok(!set.has(`/sales-orders/${soId}`), "department heads have no sales orders");
    assert.ok(!set.has("/dispatch/1"), "department heads have no dispatch");
    assert.deepEqual(sorted(set), expected);
    const { departmentId: _omitted, ...sessionWithoutDept } = u.dh;
    void _omitted;
    assert.deepEqual(sorted(await scope.openableProjectHrefs(sessionWithoutDept, all())), expected, "the department is read from the user when the session lacks it");
  });

  it("an operator: jobcard-scoped records only through his assignment; no project, sales-order or indent links", async () => {
    const h = hrefs();
    const set = await scope.openableProjectHrefs(u.op, all());
    assert.deepEqual(sorted(set), sorted([h.jobcards[1], h.production[1], h.issueSlips[1], h.quality[1], h.ncrs[0], h.ncrs[1]]));
  });

  it("ADMIN gets every href of a record that exists", async () => {
    assert.deepEqual(sorted(await scope.openableProjectHrefs(u.admin, [...all(), "/jobcards/99999"])), sorted(all()));
  });

  it("agrees with the detail pages' own access checks for every viewer", async () => {
    const { can } = await import("../src/lib/permissions");
    const { jobcardAccessError, productionBatchAccessError } = await import("../src/lib/scoping");
    const { qcAccessError } = await import("../src/server/api/qualityTemplates");
    for (const key of ["admin", "mgr", "staff", "pe1", "pe2", "dh", "op"] as const) {
      const user = u[key];
      const set = await scope.openableProjectHrefs(user, all());
      for (const j of [jc.own, jc.other]) {
        const row = await db.prisma.jobcard.findUniqueOrThrow({ where: { id: j.id }, select: { id: true, assignedOperatorId: true, projectEngineerId: true } });
        assert.equal(set.has(`/jobcards/${j.id}`), (await jobcardAccessError(user, row)) === null, `${key} /jobcards/${j.id}`);
      }
      for (const id of [rec.bOwn, rec.bOther]) {
        const b = await db.prisma.productionBatch.findUniqueOrThrow({ where: { id }, select: { jobcardId: true } });
        const opens = can(user.role, "production", "read") && (await productionBatchAccessError(user, b)) === null;
        assert.equal(set.has(`/production/${id}`), opens, `${key} /production/${id}`);
      }
      for (const id of [rec.qOwn, rec.qOther]) {
        const q = await db.prisma.qualityCheck.findUniqueOrThrow({ where: { id } });
        assert.equal(set.has(`/quality/${id}`), (await qcAccessError(user, q)) === null, `${key} /quality/${id}`);
      }
    }
  });

  it("the project page parts link only the openable hrefs: closure checklist, jobcards panel, linked documents", async () => {
    await body(pm.projectAction(projectId, "start", {}, u.pe1));
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
    const { ClosureChecklist } = await import("../src/components/pm/ClosureChecklist");
    const { LinkedDocuments } = await import("../src/components/pm/LinkedDocuments");
    const { JobcardLinkPanel } = await import("../src/components/pm/LinkPanels");
    const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
    const html = (el: React.ReactElement) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never }, el));
    const ownLink = `href="/jobcards/${jc.own.id}"`;
    const otherLink = `href="/jobcards/${jc.other.id}"`;

    const d = await pm.getProjectDetail(projectId, u.pe1);
    assert.ok(d?.closure, "a running project has a closure checklist");
    const refs = d.closure.checks.flatMap((c) => c.refs.map((r) => r.href));
    assert.ok(refs.includes(`/jobcards/${jc.other.id}`) && refs.includes(`/quality/${rec.qOther}`), "the checklist lists both jobcards and quality checks");
    const closureOpen = await scope.openableProjectHrefs(u.pe1, [`/sales-orders/${soId}`, ...refs]);
    const checklist = html(React.createElement(ClosureChecklist, { closure: d.closure, openHrefs: closureOpen }));
    assert.ok(checklist.includes(ownLink) && !checklist.includes(otherLink), "PE2's jobcard is plain text in the checklist");
    assert.ok(checklist.includes(jc.other.number), "its number still shows");
    assert.ok(checklist.includes(`href="/quality/${rec.qOwn}"`) && !checklist.includes(`href="/quality/${rec.qOther}"`));
    assert.ok(html(React.createElement(ClosureChecklist, { closure: d.closure })).includes(otherLink), "without the set the refs link as before");

    const panel = html(React.createElement(JobcardLinkPanel, {
      projectId, code: d.project.code, jobcards: d.jobcards, canManage: true, projectOpen: true, showMoney: true,
      openHrefs: [...(await scope.openableProjectHrefs(u.pe1, d.jobcards.map((j) => `/jobcards/${j.id}`)))],
    }));
    assert.ok(panel.includes(ownLink) && !panel.includes(otherLink) && panel.includes(jc.other.number));

    const docs = await pm.projectDocuments(projectId, u.dh);
    const docHrefs = docs.flatMap((s) => s.rows.map((r) => r.href));
    assert.ok(docHrefs.includes(`/jobcards/${jc.own.id}`), "the documents tab lists the project's jobcards");
    const listed = html(React.createElement(LinkedDocuments, { sections: docs, openHrefs: await scope.openableProjectHrefs(u.dh, docHrefs) }));
    assert.ok(listed.includes(otherLink) && !listed.includes(ownLink) && listed.includes(jc.own.number), "a department head opens the department's card only");
    assert.ok(!/href="\/sales-orders\//.test(listed), "no sales-order link for a department head");
  });

  it("the cost sheet links its jobcards inside the reader's scope only (Doc takes the set)", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
    const { CostSheetView, costSheetHrefs } = await import("../src/app/(dashboard)/project-costing/[id]/CostSheetView");
    const { costSheet } = await import("../src/server/api/projectCost");
    const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
    const html = (el: React.ReactElement) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never }, el));
    const sheet = await costSheet(projectId, undefined, { showRates: true });
    const sheetHrefs = costSheetHrefs(sheet);
    assert.ok(sheetHrefs.includes(`/jobcards/${jc.other.id}`) && sheetHrefs.includes(`/sales-orders/${soId}`), "the sheet's operations and sales order are collected");
    const pe = html(React.createElement(CostSheetView, { sheet, role: "PROJECT_ENGINEER", openHrefs: await scope.openableProjectHrefs(u.pe1, sheetHrefs) }));
    assert.ok(pe.includes(`href="/jobcards/${jc.own.id}"`), "his own jobcard links");
    assert.ok(!pe.includes(`href="/jobcards/${jc.other.id}"`) && pe.includes(jc.other.number), "PE2's jobcard is plain text");
    assert.ok(pe.includes(`href="/sales-orders/${soId}"`), "the sales order (module only) still links");
    const roleOnly = html(React.createElement(CostSheetView, { sheet, role: "PROJECT_ENGINEER" }));
    assert.ok(roleOnly.includes(`href="/jobcards/${jc.other.id}"`), "without the set Doc checks the module only, as before");
  });

  it("the project, cost sheet and MRP pages compute the set once and pass it on", () => {
    const src = (p: string) => readFileSync(path.resolve(__dirname, "..", "src/app/(dashboard)", p), "utf8");
    const project = src("pm/projects/[id]/page.tsx");
    assert.match(project, /openableProjectHrefs\(user,/);
    for (const prop of ["<ClosureChecklist closure={d.closure} completed={p.status === \"COMPLETED\"} openHrefs={openHrefs} />", "<LinkedDocuments sections={docs} openHrefs={openHrefs} />", "openHrefs={[...openHrefs]}"]) {
      assert.ok(project.includes(prop), prop);
    }
    assert.ok(!/href=\{`\/(jobcards|sales-orders|issue-slips|production|invoices)\//.test(project), "no record link built outside the set");
    assert.match(src("project-costing/[id]/page.tsx"), /openableProjectHrefs\(user, costSheetHrefs\(sheet\)\)[\s\S]*openHrefs=\{openHrefs\}/);
    const mrp = src("mrp/[id]/page.tsx");
    assert.match(mrp, /openableProjectHrefs\(user,/);
    assert.ok(mrp.includes("links={panelLinks}"), "the lines panel gets the scoped switches");
    assert.ok(!/links\.(requisitions|jobcards) \? <Link/.test(mrp), "the created-documents card links by the set");
  });

  it("team notices: an operator on the team gets no link; the manager and pm readers get /pm/projects/:id", async () => {
    const { canOpen } = await import("../src/lib/actionCenter");
    const lib = await import("../src/lib/pm");
    const p = await body(pm.createProject({ name: "Pump skid", partyId: customer, managerId: u.pe1.id, startDate: today, endDate: lib.addDaysIso(today, 20) }, u.pe1));
    await body(pm.addMember({ projectId: p.id, userId: u.op.id, role: "Welder" }, u.pe1));
    await body(pm.addMember({ projectId: p.id, userId: u.staff.id, role: "Stores" }, u.pe1));
    const link = `/pm/projects/${p.id}`;
    const notices = async (who: SessionUser, title: RegExp) =>
      (await db.prisma.notification.findMany({ where: { userId: who.id }, orderBy: { id: "asc" } })).filter((n) => title.test(n.title));

    await body(pm.projectAction(p.id, "start", {}, u.admin));
    const started = new RegExp(`^Project ${p.code} started$`);
    assert.deepEqual((await notices(u.op, started)).map((n) => n.link), [null], "the operator (no pm module) gets the notice without a link");
    assert.deepEqual((await notices(u.pe1, started)).map((n) => n.link), [link], "the manager's links the project");
    assert.deepEqual((await notices(u.staff, started)).map((n) => n.link), [link], "staff read pm");

    // Completing (a status action) and closing (a lifecycle action) notify the team the same way.
    await body(pm.projectAction(p.id, "complete", {}, u.admin));
    await body(pm.projectAction(p.id, "close", { reason: "Handed over to the customer" }, u.admin));
    const done = new RegExp(`^Project ${p.code} (completed|closed)$`);
    const opDone = await notices(u.op, done);
    assert.equal(opDone.length, 2);
    assert.ok(opDone.every((n) => n.link === null));
    assert.ok((await notices(u.staff, done)).every((n) => n.link === link));

    // Rows stored before the fix still carry the link: the bell and the list open the list for a role that can't follow it.
    assert.equal(canOpen("OPERATOR", link), false);
    assert.equal(canOpen("STAFF", link), true);
    const read = (p2: string) => readFileSync(path.resolve(__dirname, "..", p2), "utf8");
    assert.match(read("src/app/(dashboard)/notifications/page.tsx"), /link: n\.link && canOpen\(user\.role, n\.link\) \? n\.link : "\/notifications"/);
    assert.match(read("src/components/TopBar.tsx"), /href=\{n\.link && canOpen\(role, n\.link\) \? n\.link : "\/notifications"\}/);
    assert.match(read("src/components/TopBar.tsx"), /<BellMenu role=\{role\} \/>/);
  });

  it("material requirements and stock reservations link only inside the viewer's jobcard scope (the detail pages' rules)", async () => {
    const { can } = await import("../src/lib/permissions");
    const { getRequirementData } = await import("../src/server/api/materialRequirements");
    const { getReservationData } = await import("../src/server/api/reservations");
    const mr = (jobcardId: number | null) => db.prisma.materialRequirement.create({
      data: { number: `MR-LS-${next()}`, date: new Date(), source: "MANUAL", qty: 1, projectId, jobcardId },
    });
    const mrNone = (await mr(null)).id;
    const mrOwn = (await mr(jc.own.id)).id;
    const mrOther = (await mr(jc.other.id)).id;
    const hold = (refType: "JOBCARD" | "MATERIAL_REQUIREMENT" | "MANUAL", refId: number) => db.prisma.stockReservation.create({
      data: { itemId, warehouseId, qty: 1, refType, refId, projectId, notes: refType === "MANUAL" ? "Held for a trial fit" : null },
    });
    const resJc = (await hold("JOBCARD", jc.other.id)).id;
    const resMr = (await hold("MATERIAL_REQUIREMENT", mrOther)).id;
    const resManual = (await hold("MANUAL", 0)).id;
    const H = {
      mrNone: `/material-requirements/${mrNone}`, mrOwn: `/material-requirements/${mrOwn}`, mrOther: `/material-requirements/${mrOther}`,
      resJc: `/stock-reservations/${resJc}`, resMr: `/stock-reservations/${resMr}`, resManual: `/stock-reservations/${resManual}`,
    };
    const hs = Object.values(H);
    const openFor = async (user: SessionUser) => sorted(await scope.openableProjectHrefs(user, hs));

    // PE1 manages the project but the jc.other work order (and what hangs off it) is PE2's.
    assert.deepEqual(await openFor(u.pe1), sorted([H.mrNone, H.mrOwn, H.resManual]));
    assert.deepEqual(await openFor(u.pe2), sorted([H.mrNone, H.mrOther, H.resJc, H.resMr, H.resManual]));
    // The department head sees jc.other (his department's drawing assignment), not PE1's card.
    assert.deepEqual(await openFor(u.dh), sorted([H.mrNone, H.mrOther, H.resJc, H.resMr, H.resManual]));
    // Operators have neither module.
    assert.deepEqual(await openFor(u.op), []);
    for (const key of ["admin", "mgr", "staff"] as const) assert.deepEqual(await openFor(u[key]), sorted(hs), key);

    // Each link opens exactly when its detail page does (the page's module, then the data call's 403).
    const opens = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        return true;
      } catch (e) {
        if (e instanceof Response && e.status === 403) return false;
        throw e;
      }
    };
    for (const key of ["admin", "mgr", "staff", "pe1", "pe2", "dh", "op"] as const) {
      const user = u[key];
      const set = await scope.openableProjectHrefs(user, hs);
      for (const id of [mrNone, mrOwn, mrOther]) {
        const page = can(user.role, "material-requirements", "read") && (await opens(() => getRequirementData(id, user)));
        assert.equal(set.has(`/material-requirements/${id}`), page, `${key} /material-requirements/${id}`);
      }
      for (const id of [resJc, resMr, resManual]) {
        const page = can(user.role, "stock-reservations", "read") && (await opens(() => getReservationData(id, user)));
        assert.equal(set.has(`/stock-reservations/${id}`), page, `${key} /stock-reservations/${id}`);
      }
    }
  });

  it("the project page offers the cost sheet only when the cost sheet opens for the viewer", async () => {
    const { can } = await import("../src/lib/permissions");
    const { getCostSheet } = await import("../src/server/api/projectCost");
    const { HttpError } = await import("../src/lib/api");
    const p = await db.prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { managerId: true, createdById: true, members: { select: { userId: true } } } });
    assert.equal(p.managerId, u.pe1.id);
    assert.ok(p.createdById !== u.pe2.id && !p.members.some((m) => m.userId === u.pe2.id), "PE2 (another jobcard's engineer) is outside the project's costing scope");
    const costing = async (key: Key) => (await pm.getProjectDetail(projectId, u[key]))!.access.costing;
    assert.equal(await costing("admin"), true);
    assert.equal(await costing("pe1"), true, "the project's manager");
    assert.equal(await costing("pe2"), false, "a project engineer outside costingScope");
    assert.equal(await costing("dh"), false, "department heads have no project costing");
    assert.ok(!can("DEPARTMENT_HEAD", "project-costing", "read"));
    for (const key of ["admin", "mgr", "staff", "pe1", "pe2", "dh", "op"] as const) {
      let api = true;
      try {
        await getCostSheet(projectId, u[key]);
      } catch (e) {
        if (!(e instanceof HttpError) || e.status !== 403) throw e;
        api = false;
      }
      assert.equal(await costing(key), api, `${key}: the costing link agrees with the cost-sheet API`);
    }
  });
});
