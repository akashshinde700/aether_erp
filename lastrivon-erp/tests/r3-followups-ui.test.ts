/**
 * Round-3 follow-ups (UI):
 *  - home-overflow: the dashboard TrendChart's screen-reader table widened a 390 px phone screen to
 *    603 px. A table box cannot be narrower than its cells, so `sr-only` on the table kept it wide, and
 *    with no positioned ancestor it was placed against the page, outside every clipping card.
 *  - demo-accounts-fetch: /login asked for /api/auth/demo-accounts even in builds with demo login off
 *    (one console 404 per visit). It now asks only when NEXT_PUBLIC_DEMO_LOGIN === "true".
 *  - audit-history: the History panel on 11 more detail pages, its API access equal to the page's.
 *  - requisition-origin: Project / Work order / Material requirement / Source rows on an indent,
 *    linked only where the viewer can open the target page.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { can } from "../src/lib/permissions";
import { SERIES, TrendChart } from "../src/components/charts";
import { DEMO_ACCOUNTS_URL, demoLoginOffered, loadDemoAccounts } from "../src/app/login/_demoAccounts";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { WorkOrderPanel, releaseRouting, routingText } from "../src/components/jobcard/WorkOrderPanel";
import type { WorkOrderReleaseView } from "../src/server/api/workOrders";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(rel, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  for (const [k, v] of Object.entries(vars)) set(k, v);
  return fn().finally(() => { for (const [k, v] of Object.entries(prev)) set(k, v); });
}

/* ───────── home-overflow ───────── */

describe("dashboard trend chart on a phone", () => {
  it("keeps the screen-reader table in a 1px box inside a positioned figure", () => {
    const html = renderToStaticMarkup(createElement(TrendChart, {
      data: [{ label: "Nov 2026", values: [1250000, 980000] }, { label: "Dec 2026", values: [1430000, 1110500] }],
      series: [{ label: "Net sales", color: SERIES.primary }, { label: "Collections", color: SERIES.compare }],
      title: "Net sales vs collections, last 12 months",
      valueFmt: (v: number) => `Rs ${v}`,
    }));
    const figure = /^<figure class="([^"]*)">/.exec(html);
    assert.ok(figure, "the chart renders a figure");
    assert.match(figure[1], /\brelative\b/, "the figure is the containing block of its absolutely positioned parts");
    // The inline overflow keeps the 1px box clipped on phones, where the unlayered globals.css rule
    // div:has(> table) { overflow-x: auto } beats the sr-only utility (rule 3 of sr-only-containment.test.ts).
    assert.match(html, /<div class="sr-only" style="overflow:hidden"><table><caption>Net sales vs collections, last 12 months<\/caption>/);
    assert.doesNotMatch(html, /<table[^>]*class="[^"]*sr-only/, "sr-only is never on the table box itself");
    for (const v of ["Rs 1250000", "Rs 980000", "Rs 1430000", "Rs 1110500"]) assert.ok(html.includes(`<td>${v}</td>`), `${v} is in the table`);
    // The empty state still renders without a figure.
    assert.doesNotMatch(renderToStaticMarkup(createElement(TrendChart, { data: [], series: [] })), /<figure/);
  });

  it("static guard: no table carries sr-only, and every chart figure is positioned", () => {
    const offenders = walk("src").filter((f) => f.endsWith(".tsx"))
      .filter((f) => /<table\b[^>]*className=\{?["'`][^"'`]*\bsr-only\b/.test(read(f)));
    assert.deepEqual(offenders, [], "put sr-only on a wrapper element: a table box grows to fit its cells");
    const figures = [...read("src/components/charts.tsx").matchAll(/<figure\b[^>]*className="([^"]*)"/g)];
    assert.ok(figures.length >= 1);
    for (const [, cls] of figures) assert.match(cls, /\b(relative|absolute|fixed|sticky)\b/, `figure "${cls}" is not positioned`);
  });
});

/* ───────── demo-accounts-fetch ───────── */

describe("login page demo accounts", () => {
  type Call = { url: string; init?: RequestInit };
  const spy = (respond: (url: string) => Promise<Response>) => {
    const calls: Call[] = [];
    const fetcher = async (url: string, init?: RequestInit) => { calls.push({ url, init }); return respond(url); };
    return { calls, fetcher };
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const accounts = [{ email: "admin@shreeforge.example.com", name: "Plant Admin", role: "Admin" }];

  it("never requests the list unless the build sets NEXT_PUBLIC_DEMO_LOGIN=true", async () => {
    for (const flag of [undefined, "", "false", "TRUE", "1", " true"]) {
      await withEnv({ NEXT_PUBLIC_DEMO_LOGIN: flag }, async () => {
        const s = spy(async () => json({ accounts }));
        assert.equal(demoLoginOffered(), false, `flag ${JSON.stringify(flag)}`);
        assert.equal(await loadDemoAccounts(s.fetcher), null);
        assert.equal(s.calls.length, 0, `no request with NEXT_PUBLIC_DEMO_LOGIN=${JSON.stringify(flag)}`);
      });
    }
  });

  it("with the flag on it lists the accounts and hides the panel on any failure", async () => {
    await withEnv({ NEXT_PUBLIC_DEMO_LOGIN: "true" }, async () => {
      assert.equal(demoLoginOffered(), true);
      const okCall = spy(async () => json({ accounts }));
      assert.deepEqual(await loadDemoAccounts(okCall.fetcher), accounts);
      assert.deepEqual(okCall.calls.map((c) => c.url), [DEMO_ACCOUNTS_URL]);
      assert.equal(DEMO_ACCOUNTS_URL, "/api/auth/demo-accounts");
      assert.equal(okCall.calls[0].init?.cache, "no-store");

      assert.equal(await loadDemoAccounts(spy(async () => json({ error: "Demo login is not enabled on this server" }, 404)).fetcher), null);
      assert.equal(await loadDemoAccounts(spy(async () => json({ error: "Too many requests" }, 429)).fetcher), null);
      assert.equal(await loadDemoAccounts(spy(async () => { throw new TypeError("Failed to fetch"); }).fetcher), null);
      assert.equal(await loadDemoAccounts(spy(async () => new Response("<html>", { status: 200 })).fetcher), null);
      assert.equal(await loadDemoAccounts(spy(async () => json({ accounts: [] })).fetcher), null);
      // Rows without an email or role are dropped; nothing but email / name / role is kept.
      const mixed = await loadDemoAccounts(spy(async () => json({
        accounts: [null, { name: "No email" }, { email: "staff@shreeforge.example.com", role: "Staff", password: "x" }],
      })).fetcher);
      assert.deepEqual(mixed, [{ email: "staff@shreeforge.example.com", name: "", role: "Staff" }]);
    });
  });

  it("static guard: the page goes through the gated loader and the flag stays inlinable", () => {
    const page = read("src/app/login/page.tsx");
    assert.doesNotMatch(page, /fetch\(\s*["'`]\/api\/auth\/demo-accounts/, "no ungated request from the page");
    assert.match(page, /import \{[^}]*\bloadDemoAccounts\b[^}]*\} from "\.\/_demoAccounts"/);
    assert.match(page, /loadDemoAccounts\(\)/);
    // Next inlines only the literal `process.env.NEXT_PUBLIC_…` form at build time.
    assert.match(read("src/app/login/_demoAccounts.ts"), /process\.env\.NEXT_PUBLIC_DEMO_LOGIN === "true"/);
    assert.match(read("src/app/api/auth/demo-accounts/route.ts"), /process\.env\.NEXT_PUBLIC_DEMO_LOGIN !== "true"/, "the API keys off the same flag");
  });
});

/* ───────── audit-history and requisition-origin (one migrated DB) ───────── */

/** [route folder, audit entity, the record id expression the page passes] */
const HISTORY_PAGES: [string, string, string][] = [
  ["boms", "Bom", "b.id"],
  ["jobcards", "Jobcard", "j.id"],
  ["stock-entries", "StockEntry", "se.id"],
  ["requisitions", "PurchaseRequisition", "req.id"],
  ["material-requirements", "MaterialRequirement", "mr.id"],
  ["delivery-challans", "DeliveryChallan", "dc.id"],
  ["warehouses", "Warehouse", "wh.id"],
  ["stock-reservations", "StockReservation", "r.id"],
  ["work-centers", "WorkCenter", "id"],
  ["lots", "InventoryLot", "lot.id"],
  ["rfqs", "Rfq", "rfq.id"],
];

describe("record history panels and requisition origin", () => {
  let db: TestDb;
  before(async () => { db = await setupPrismaTestDb(); });
  after(async () => { await db?.cleanup(); });

  it("each of the 11 detail pages mounts the history of its own audited entity, gated like the page", async () => {
    const { ENTITY_MODULE, resolveAuditEntity } = await import("../src/server/api/auditLog");
    const sources = walk("src").map((f) => read(f));
    for (const [folder, entity, idExpr] of HISTORY_PAGES) {
      const file = `src/app/(dashboard)/${folder}/[id]/page.tsx`;
      const src = read(file);
      const mounts = [...src.matchAll(/<AuditHistory\s+entity="([A-Za-z]+)"\s+id=\{([^}]+)\}/g)].map((m) => [m[1], m[2]]);
      assert.deepEqual(mounts, [[entity, idExpr]], `${file} mounts <AuditHistory entity="${entity}" id={${idExpr}} /> once`);
      assert.match(src, /import \{ AuditHistory \} from "@\/components\/AuditHistory";/);
      // The panel's API needs read access to ENTITY_MODULE[entity]: the same module the page requires,
      // so whoever opens the page never gets an error panel (row-level scoping is checked below).
      const pageModule = /requirePageAccess\("([^"]+)"\)/.exec(src)?.[1];
      assert.ok(pageModule, `${file} calls requirePageAccess`);
      assert.equal(ENTITY_MODULE[entity], pageModule, `${entity} history is gated by the page's module`);
      assert.ok(resolveAuditEntity(entity), `${entity} resolves`);
      const audited = sources.some((s) => s.split("\n").some((line) => /\baudit\(/.test(line) && line.includes(`"${entity}"`)));
      assert.ok(audited, `some audit() call writes "${entity}" rows`);
    }
  });

  it("the history API answers exactly the viewers the page shows the record to; origin links follow the target pages", async () => {
    const { prisma } = db;
    const { audit, HttpError } = await import("../src/lib/api");
    const { jobcardAccessError } = await import("../src/lib/scoping");
    const { entityHistory, ENTITY_MODULE } = await import("../src/server/api/auditLog");
    const { getRequirementData } = await import("../src/server/api/materialRequirements");
    const { getReservationData } = await import("../src/server/api/reservations");
    const { requisitionScope } = await import("../src/server/api/requisitions");
    const { requisitionOrigin, requisitionSourceLabel } = await import("../src/app/(dashboard)/requisitions/[id]/_origin");

    const deptA = await prisma.department.create({ data: { code: "UI-MCH", name: "Machining" } });
    const mk = async (email: string, role: SessionUser["role"], departmentId: number | null = null): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], role, departmentId, passwordHash: "unused" } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId: u.departmentId };
    };
    const admin = await mk("ui-admin@r3ui.test", "ADMIN");
    const staff = await mk("ui-staff@r3ui.test", "STAFF");
    const engineer = await mk("ui-pe@r3ui.test", "PROJECT_ENGINEER");
    const otherEngineer = await mk("ui-pe2@r3ui.test", "PROJECT_ENGINEER");
    const head = await mk("ui-head@r3ui.test", "DEPARTMENT_HEAD", deptA.id);
    const operator = await mk("ui-op@r3ui.test", "OPERATOR");
    const otherOperator = await mk("ui-op2@r3ui.test", "OPERATOR");
    const viewers = [admin, staff, engineer, otherEngineer, head, operator, otherOperator];

    const date = new Date("2026-12-01T00:00:00.000Z");
    const project = await prisma.project.create({ data: { code: "PRJ-UI-01", name: "Gearbox housing line" } });
    const jc = await prisma.jobcard.create({
      data: { number: "JC-UI-01", date, itemDescription: "Gearbox housing", qtyOrdered: 4, projectId: project.id, assignedOperatorId: operator.id, projectEngineerId: engineer.id },
    });
    const mr = await prisma.materialRequirement.create({
      data: { number: "MR-UI-01", date, source: "WO_RELEASE", qty: 4, jobcardId: jc.id, projectId: project.id, createdById: engineer.id },
    });
    const item = await prisma.item.create({ data: { code: "UI-RB-EN8", name: "EN8 round bar 40 mm", type: "RAW_MATERIAL" } });
    const wh = await prisma.warehouse.create({ data: { code: "WH-UI", name: "Main stores" } });
    const reservation = await prisma.stockReservation.create({ data: { itemId: item.id, warehouseId: wh.id, qty: 5, refType: "JOBCARD", refId: jc.id, createdById: engineer.id } });
    const links = { source: "MR_SHORTAGE", projectId: project.id, jobcardId: jc.id, materialRequirementId: mr.id };
    const indent = await prisma.purchaseRequisition.create({
      data: { number: "REQ-UI-01", date, requestedById: engineer.id, departmentId: deptA.id, status: "PENDING_APPROVAL", purpose: "Shortage for MR-UI-01", ...links },
    });
    const otherIndent = await prisma.purchaseRequisition.create({
      data: { number: "REQ-UI-02", date, requestedById: otherEngineer.id, status: "PENDING_APPROVAL", ...links },
    });
    const manual = await prisma.purchaseRequisition.create({ data: { number: "REQ-UI-03", date, requestedById: staff.id, status: "DRAFT" } });
    for (const [entity, id] of [
      ["Jobcard", jc.id], ["MaterialRequirement", mr.id], ["StockReservation", reservation.id], ["Warehouse", wh.id],
      ["PurchaseRequisition", indent.id], ["PurchaseRequisition", otherIndent.id],
    ] as const) await audit(admin.email, "CREATE", entity, id, prisma, { userId: admin.id, details: { note: `${entity} ${id}` } });

    const refused = (e: unknown) => (e instanceof Response && e.status === 403) || (e instanceof HttpError && e.status === 403);
    const shows = (p: Promise<unknown>) => p.then(() => true, (e) => { if (refused(e)) return false; throw e; });
    const reqVisible = async (u: SessionUser, id: number) => (await prisma.purchaseRequisition.count({ where: { AND: [{ id }, requisitionScope(u)] } })) > 0;
    // Each case: what the detail page itself does before it renders the record (and the panel).
    const cases: { entity: string; id: number; page: (u: SessionUser) => Promise<boolean> }[] = [
      { entity: "Jobcard", id: jc.id, page: async (u) => (await jobcardAccessError(u, jc, prisma)) === null },
      { entity: "MaterialRequirement", id: mr.id, page: (u) => shows(getRequirementData(mr.id, u)) },
      { entity: "StockReservation", id: reservation.id, page: (u) => shows(getReservationData(reservation.id, u)) },
      { entity: "PurchaseRequisition", id: indent.id, page: (u) => reqVisible(u, indent.id) },
      { entity: "PurchaseRequisition", id: otherIndent.id, page: (u) => reqVisible(u, otherIndent.id) },
      { entity: "Warehouse", id: wh.id, page: async () => true },
    ];
    const matrix = async (label: string) => {
      const seen: string[] = [];
      for (const c of cases) {
        for (const u of viewers) {
          if (!can(u.role, ENTITY_MODULE[c.entity], "read")) continue; // the page redirects; no panel
          const page = await c.page(u);
          const history = await shows(entityHistory(c.entity, c.id, u).then((h) => assert.ok(h.total >= 1, `${c.entity} rows for ${u.email}`)));
          assert.equal(history, page, `${label}: ${u.email} ${c.entity}#${c.id} page=${page} history=${history}`);
          seen.push(`${u.email.split("@")[0]}:${c.entity}#${c.id}=${page ? "shown" : "hidden"}`);
        }
      }
      return seen;
    };

    type Links = Parameters<typeof requisitionOrigin>[0];
    const originOf = async (id: number): Promise<Links> => prisma.purchaseRequisition.findUniqueOrThrow({
      where: { id },
      select: {
        project: { select: { id: true, code: true, name: true } },
        jobcard: { select: { id: true, number: true, status: true } },
        materialRequirement: { select: { id: true, number: true, status: true, jobcardId: true } },
      },
    });
    const hrefs = async (u: SessionUser, id: number) =>
      Object.fromEntries((await requisitionOrigin(await originOf(id), u, prisma)).map((r) => [r.label, r.href]));
    const all = { Project: `/pm/projects/${project.id}`, "Work order": `/jobcards/${jc.id}`, "Material requirement": `/material-requirements/${mr.id}` };
    const projectOnly = { Project: `/pm/projects/${project.id}`, "Work order": null, "Material requirement": null };
    // Links agree with the pages they open: /jobcards/:id (jobcardAccessError) and /material-requirements/:id.
    const crossCheck = async (u: SessionUser, id: number) => {
      const h = await hrefs(u, id);
      assert.equal(h["Work order"] !== null, (await jobcardAccessError(u, jc, prisma)) === null, `${u.email} work-order link`);
      assert.equal(h["Material requirement"] !== null, await shows(getRequirementData(mr.id, u)), `${u.email} requirement link`);
      assert.equal(h.Project !== null, can(u.role, "pm", "read"), `${u.email} project link`);
    };

    // ── before the head's department has a drawing on the work order ──
    const initial = await matrix("before");
    assert.ok(initial.includes(`ui-head:Jobcard#${jc.id}=hidden`), "the department head cannot open the work order yet");
    assert.ok(initial.includes(`ui-op2:Jobcard#${jc.id}=hidden`) && initial.includes(`ui-op:Jobcard#${jc.id}=shown`));
    assert.ok(initial.includes(`ui-pe2:PurchaseRequisition#${indent.id}=hidden`) && initial.includes(`ui-pe2:PurchaseRequisition#${otherIndent.id}=shown`));
    assert.ok(initial.includes(`ui-pe:MaterialRequirement#${mr.id}=shown`) && initial.includes(`ui-pe2:MaterialRequirement#${mr.id}=hidden`));

    const rows = await requisitionOrigin(await originOf(indent.id), admin, prisma);
    assert.deepEqual(rows, [
      { label: "Project", text: "PRJ-UI-01 · Gearbox housing line", status: null, href: all.Project },
      { label: "Work order", text: "JC-UI-01", status: "draft", href: all["Work order"] },
      { label: "Material requirement", text: "MR-UI-01", status: "open", href: all["Material requirement"] },
    ]);
    assert.deepEqual(await hrefs(staff, indent.id), all);
    assert.deepEqual(await hrefs(engineer, indent.id), all, "the work order's own engineer opens all three");
    assert.deepEqual(await hrefs(otherEngineer, otherIndent.id), projectOnly, "another engineer sees the numbers as plain text");
    assert.deepEqual(await hrefs(head, indent.id), projectOnly);
    for (const [u, id] of [[admin, indent.id], [staff, indent.id], [engineer, indent.id], [otherEngineer, otherIndent.id], [head, indent.id]] as const) await crossCheck(u, id);
    assert.deepEqual(await requisitionOrigin(await originOf(manual.id), admin, prisma), [], "a manual indent has no origin rows");

    // ── the head's department gets a live drawing assignment on the work order ──
    const drawing = await prisma.attachment.create({ data: { refType: "JOBCARD", refId: jc.id, filename: "GH-100 rev B.pdf", storedName: "gh-100-b.pdf", mimeType: "application/pdf", size: 1 } });
    await prisma.assignment.create({ data: { attachmentId: drawing.id, assignedById: admin.id, assignedToId: head.id, departmentId: deptA.id } });
    const afterAssign = await matrix("after");
    for (const k of [`ui-head:Jobcard#${jc.id}`, `ui-head:MaterialRequirement#${mr.id}`, `ui-head:StockReservation#${reservation.id}`]) {
      assert.ok(afterAssign.includes(`${k}=shown`), `${k} opens once the department holds a drawing`);
    }
    assert.deepEqual(await hrefs(head, indent.id), all);
    await crossCheck(head, indent.id);

    // Source labels (the MRP run link, when present, takes over on the page).
    assert.equal(requisitionSourceLabel("MR_SHORTAGE"), "Shortage on a material requirement");
    assert.equal(requisitionSourceLabel("MRP"), "MRP planned purchase");
    assert.equal(requisitionSourceLabel("MANUAL"), "Manual indent");
    assert.equal(requisitionSourceLabel(null), "Manual indent");
    assert.equal(requisitionSourceLabel("BOM_PLAN"), "Bom plan");
    // The link targets exist.
    for (const p of ["pm/projects", "jobcards", "material-requirements", "mrp"]) {
      assert.ok(fs.existsSync(path.join(ROOT, `src/app/(dashboard)/${p}/[id]/page.tsx`)), `/${p}/:id exists`);
    }
  });

  it("the login gate and the demo-accounts API agree on the flag", async () => {
    const { prisma } = db;
    const { GET, DEMO_EMAILS } = await import("../src/app/api/auth/demo-accounts/route");
    const demo = DEMO_EMAILS[0];
    await prisma.user.create({ data: { email: demo.email, name: "Plant Admin", role: "ADMIN", passwordHash: "unused" } });
    const server = (url: string) => GET(new NextRequest(`http://localhost${url}`, { headers: { host: "localhost" } }));
    let calls = 0;
    const viaServer = async (url: string) => { calls += 1; return server(url); };
    await withEnv({ NEXT_PUBLIC_DEMO_LOGIN: "false", ALLOW_DEMO_LOGIN: undefined }, async () => {
      assert.equal((await server(DEMO_ACCOUNTS_URL)).status, 404, "the API is off");
      assert.equal(await loadDemoAccounts(viaServer), null);
      assert.equal(calls, 0, "and the page does not ask");
    });
    await withEnv({ NEXT_PUBLIC_DEMO_LOGIN: "true", ALLOW_DEMO_LOGIN: undefined }, async () => {
      const list = await loadDemoAccounts(viaServer);
      assert.equal(calls, 1);
      assert.deepEqual(list, [{ email: demo.email, name: "Plant Admin", role: demo.role }], "the demo buttons get their accounts (no passwords)");
    });
  });
});

describe("work-order release panel: the routing Release applies", () => {
  const router = { back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, prefetch() {} } as unknown as AppRouterInstance;
  const view = (routingOnRelease: WorkOrderReleaseView["routingOnRelease"]): WorkOrderReleaseView => ({
    jobcardId: 7, number: "JC-26-00099", status: "DRAFT", released: false, grandfathered: false, releasedAt: null, releasedBy: null,
    flags: { requireWorkOrderRelease: true, releaseRequiresMaterial: false, releaseRequiresSchedule: false, autoIndentOnShortage: false, requireBomApproval: false },
    canRelease: true, blockers: [], unreleaseBlocker: null, bom: null, remainingQty: 4, requirement: null,
    material: [], materialPreview: false, shortCount: 0, indent: null, scheduleMissing: [], routingOnRelease,
  });
  const render = (v: WorkOrderReleaseView) => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router },
    createElement(WorkOrderPanel, { view: v, canSeeRequirement: true, canSeeIndent: true })));

  it("tells the releaser which operations Release creates first (view.routingOnRelease)", () => {
    const routing = { route: "the routing of FG-PIN-W", operations: 2, totalHours: 1.1 };
    const html = render(view(routing));
    assert.match(html, /data-testid="release-routing"/);
    assert.ok(html.includes("No operations yet — Release first creates 2 operation(s) from the routing of FG-PIN-W (1.1 h), with planned dates."), html);
    assert.match(html, /<button[^>]*title="Release the work order to the shop floor"/, "Release stays enabled: no blocker");
    assert.doesNotMatch(render(view(null)), /release-routing/, "nothing to say when the jobcard has operations or no routing");
    assert.doesNotMatch(render({ ...view(routing), released: true, releasedAt: "2026-12-20T10:00:00.000Z" }), /release-routing/);
  });

  it("reads the `routing` field of the release answer (200 and the 409 short refusal)", () => {
    const answer = { route: "the BOM-PIN route of FG-PIN-W", operations: 3, totalHours: 2.25, plannedStart: "2026-12-21", plannedFinish: "2026-12-22" };
    assert.deepEqual(releaseRouting(answer), { route: answer.route, operations: 3, totalHours: 2.25 });
    assert.equal(routingText(releaseRouting(answer)!), "3 operation(s) from the BOM-PIN route of FG-PIN-W (2.25 h)");
    for (const none of [null, undefined, "x", {}, { route: "r", operations: 0, totalHours: 0 }, { route: 1, operations: 2 }]) {
      assert.equal(releaseRouting(none), null, JSON.stringify(none));
    }
    const src = read("src/components/jobcard/WorkOrderPanel.tsx");
    assert.match(src, /routing: releaseRouting\(data\.routing\),/, "the refusal keeps the operations the release created");
    assert.match(src, /const routing = releaseRouting\(data\.routing\);/, "the success notice names them");
  });
});
