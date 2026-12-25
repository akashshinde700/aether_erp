/**
 * Round 4 · module-gated links. Several pages rendered cross-module hrefs without checking that the
 * viewer may read the target module, so a click ended in the proxy's 307 → /home: Staff on an aging
 * or ledger row of a credit note (/credit-notes), a Project Engineer on a ledger line of a sales return,
 * a Department Head or Operator on a QC check's GRN, an Operator on a service call's customer or
 * invoice and on a production batch's or issue slip's BOM, a Department Head on the stock availability
 * view, a Project Engineer on a stock transfer's stores. Each render site now links only what
 * canOpen(role, href) allows and shows the rest as plain text. The hrefs built by lib/aging.ts and
 * lib/partyLedger.ts are unchanged (reports, credit exposure and dashboards share them). The QC gate
 * panel also applies the row scope of production batches and jobcards, whose pages answer "not found"
 * outside it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { ReactElement } from "react";
import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import type { LedgerAging, LedgerAgingRow } from "../src/lib/aging";
import type { StatementLine } from "../src/lib/partyLedger";
import type { MiniRow } from "../src/components/party/party360";
import { canOpen } from "../src/lib/actionCenter";
import { ROLES, can } from "../src/lib/permissions";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

type Role = SessionUser["role"];

/** Every href in rendered markup, entities decoded. */
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));

const source = (...segments: string[]) => fs.readFileSync(path.join(__dirname, "..", "src", ...segments), "utf8");

describe("module-gated links", () => {
  let db: TestDb;
  let render: (el: ReactElement) => string;
  let h: typeof import("react").createElement;

  before(async () => {
    // Before any app module that imports @/lib/db: the client must bind to this scratch database.
    db = await setupPrismaTestDb();
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
    const router = { back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, prefetch() {} };
    h = React.createElement;
    render = (el) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never }, el));
  });

  after(async () => {
    await db?.cleanup();
  });

  it("DocLink: open={false} shows the number as plain text, without an <a>", async () => {
    const { DocLink } = await import("../src/components/DocLink");
    const bom = { id: 1, number: "BOM-0001" };
    assert.equal(render(h(DocLink, { base: "/boms", doc: bom, open: false })), "BOM-0001");
    assert.match(render(h(DocLink, { base: "/boms", doc: bom })), /^<a [^>]*href="\/boms\/1"[^>]*>BOM-0001<\/a>$/, "linked by default, as before");
    assert.match(render(h(DocLink, { base: "/boms", doc: bom, open: true })), /^<a [^>]*href="\/boms\/1"/);
    // Same label fallbacks as the link, and "-" without a document.
    assert.equal(render(h(DocLink, { base: "/boms", doc: { id: 7, code: "BRK-07" }, open: false })), "BRK-07");
    assert.equal(render(h(DocLink, { base: "/boms", doc: { id: 9 }, open: false })), "#9");
    assert.equal(render(h(DocLink, { base: "/boms", doc: null, open: false })), "-");

    // The production batch and issue slip pages pass open={can(user.role, "boms", "read")}: the same
    // answer the proxy gives for /boms/<id>. An Operator reads both pages but not BOMs.
    for (const role of ROLES) assert.equal(can(role, "boms", "read"), canOpen(role, "/boms/1"), role);
    assert.equal(can("OPERATOR", "production", "read") && can("OPERATOR", "issue-slips", "read"), true);
    assert.equal(can("OPERATOR", "boms", "read"), false);
    for (const page of [["production", "[id]", "page.tsx"], ["issue-slips", "[id]", "page.tsx"]]) {
      const lines = source("app", "(dashboard)", ...page).split(/\r?\n/).filter((l) => l.includes('<DocLink base="/boms"'));
      assert.equal(lines.length, 1, page.join("/"));
      assert.match(lines[0], /<DocLink base="\/boms" doc=\{[^}]+\} open=\{can\(user\.role, "boms", "read"\)\} \/>/, page.join("/"));
    }
  });

  it("StatementTable: with a role a line links only to a page that role may open; without one, every line links as before", async () => {
    const { StatementTable } = await import("../src/components/party/party360");
    const day = new Date("2026-11-02T00:00:00.000Z");
    // The hrefs buildPartyStatement gives each kind of line.
    const lines: StatementLine[] = [
      { date: day, ref: "Opening balance", kind: "opening", debit: 1000, credit: 0, balance: 1000 },
      { date: day, ref: "Invoice INV-26-00017", kind: "invoice", debit: 5900, credit: 0, balance: 6900, href: "/invoices/17" },
      { date: day, ref: "Receipt RC-26-00009", kind: "receipt", debit: 0, credit: 2000, balance: 4900, href: "/invoices/17" },
      { date: day, ref: "Sales return SR-26-00001", kind: "sales_return", debit: 0, credit: 1180, balance: 3720, href: "/sales-returns/1" },
      { date: day, ref: "Credit note CN-26-00003", kind: "credit_note", debit: 0, credit: 500, balance: 3220, href: "/credit-notes" },
    ];
    const html = (role?: Role) => render(h(StatementTable, { side: "CUSTOMER", lines, ...(role ? { role } : {}) }));

    const staff = html("STAFF");
    assert.equal(hrefs(staff).includes("/credit-notes"), false, "Staff cannot open the credit notes list");
    assert.match(staff, /<span class="font-medium text-slate-700">Credit note CN-26-00003<\/span>/, "the note line stays, as text");
    assert.deepEqual(hrefs(staff), ["/invoices/17", "/invoices/17", "/sales-returns/1"]);

    const admin = html("ADMIN");
    assert.deepEqual(hrefs(admin), ["/invoices/17", "/invoices/17", "/sales-returns/1", "/credit-notes"]);
    assert.match(admin, /<a [^>]*href="\/credit-notes"[^>]*>Credit note CN-26-00003<\/a>/);

    const engineer = html("PROJECT_ENGINEER");
    assert.deepEqual(hrefs(engineer), ["/invoices/17", "/invoices/17"], "a Project Engineer reads invoices, not sales returns or notes");
    assert.match(engineer, /<span class="font-medium text-slate-700">Sales return SR-26-00001<\/span>/);

    // Without a role (other callers): unchanged, every line with an href links.
    assert.equal(html(), admin);
    // Whatever the role, every link it gets opens for it.
    for (const role of ROLES) for (const href of hrefs(html(role))) assert.ok(canOpen(role, href), `${role} → ${href}`);
  });

  it("MiniTable: without a role it renders as before; with one, only rows that role may open link", async () => {
    const { MiniTable } = await import("../src/components/party/party360");
    const rows: MiniRow[] = [
      { key: 1, href: "/purchase-orders/1", cells: ["PO-26-00001", "02 Nov 2026"] },
      { key: 2, href: "/grn/6", cells: ["GRN-26-00006", "04 Nov 2026"] },
      { key: 3, cells: ["PAY-26-00009", "05 Nov 2026"] },
    ];
    const props = { title: "Purchases", columns: ["Number", "Date"], rows, emptyText: "Nothing yet." };

    const plain = render(h(MiniTable, props));
    assert.deepEqual(hrefs(plain), ["/purchase-orders/1", "/grn/6"]);
    assert.match(plain, /<a [^>]*href="\/purchase-orders\/1"[^>]*>PO-26-00001<\/a>/);
    assert.match(plain, /<td class="px-3 py-1\.5 text-slate-700">PAY-26-00009<\/td>/, "a row without an href stays text");
    assert.equal(render(h(MiniTable, { ...props, role: "ADMIN" })), plain, "an Admin opens every row: same markup as without a role");

    const head = render(h(MiniTable, { ...props, role: "DEPARTMENT_HEAD" }));
    assert.deepEqual(hrefs(head), [], "a Department Head reads neither purchase orders nor GRNs");
    assert.match(head, /<td class="px-3 py-1\.5 text-slate-700">PO-26-00001<\/td>/);
    assert.match(render(h(MiniTable, { ...props, rows: [] })), /Nothing yet\./);

    // The party page passes its viewer's role to every MiniTable and to the ledger's StatementTable.
    const party = source("app", "(dashboard)", "parties", "[id]", "page.tsx").split(/\r?\n/);
    const tables = party.filter((l) => l.includes("<MiniTable "));
    assert.ok(tables.length >= 10);
    for (const t of tables) assert.match(t, / role=\{role\} /, t.trim());
    const statements = party.filter((l) => l.includes("<StatementTable "));
    assert.equal(statements.length, 1);
    assert.match(statements[0], /role=\{role\} \/>/);
    assert.match(source("app", "(dashboard)", "reports", "party-ledger", "page.tsx"), /<StatementTable [^\n]* role=\{user\.role\} \/>/);
  });

  it("AgingView: a credit-note row is plain text for Staff and a link for an Admin", async () => {
    const { AgingView } = await import("../src/app/(dashboard)/reports/payables-aging/AgingView");
    const day = new Date("2026-11-15T00:00:00.000Z");
    const common = {
      partyId: 24, party: "Demo Supplier A", partyCode: "SUP-0024", date: day, dueDate: null, paid: 0, returned: 0, noted: 0,
      age: 40, bucket: "31-60" as const, notDue: false, overdue: false, ref: null,
    };
    // The hrefs buildLedgerAging gives each kind of row (a note row: the credit notes list).
    const rows: LedgerAgingRow[] = [
      { ...common, key: "BILL:4", kind: "BILL", id: 4, number: "VB-26-00004", dueDate: day, total: 11800, outstanding: 11800, overdue: true, status: "OVERDUE", ref: "DSA/118", href: "/vendor-bills/4" },
      { ...common, key: "NOTE:3", kind: "CREDIT_NOTE", id: 3, number: "CN-26-00003", total: -500, outstanding: -500, status: "CREDIT_NOTE", href: "/credit-notes" },
      { ...common, key: "OPEN:24", kind: "OPENING", id: null, number: "Opening balance", total: 2000, outstanding: 2000, status: "OPENING", ref: "Cr", href: "/parties/24?tab=ledger" },
      { ...common, key: "PAY:7", kind: "ON_ACCOUNT", id: 7, number: "PAY-26-00007", total: -1000, outstanding: -1000, status: "ON_ACCOUNT", href: null },
    ];
    const aging: LedgerAging = {
      side: "SUPPLIER", asOf: "2026-12-25", rows,
      byParty: [{ partyId: 24, party: "Demo Supplier A", total: 12300, notDue: 0, "0-30": 0, "31-60": 12300, "61-90": 0, "90+": 0 }],
      totals: { "0-30": 0, "31-60": 12300, "61-90": 0, "90+": 0, notDue: 0 },
      grand: 12300, overdue: 11800, ledger: null, warnings: [],
    };
    const view = (role: Role) => render(h(AgingView, { aging, apiPath: "/api/reports/payables-aging", pagePath: "/reports/payables-aging", role }));
    // Open-item links only (the filter adds its reset link and the CSV download).
    const itemLinks = (html: string) => hrefs(html).filter((x) => x !== "/reports/payables-aging" && !x.startsWith("/api/"));

    const staff = view("STAFF");
    assert.equal(hrefs(staff).includes("/credit-notes"), false);
    assert.match(staff, /<span class="font-medium text-slate-800">CN-26-00003<\/span>/, "the note row stays, as text");
    assert.deepEqual(itemLinks(staff), ["/vendor-bills/4", "/parties/24?tab=ledger"]);

    const admin = view("ADMIN");
    assert.deepEqual(itemLinks(admin), ["/vendor-bills/4", "/credit-notes", "/parties/24?tab=ledger"]);
    assert.match(admin, /<a [^>]*href="\/credit-notes"[^>]*>CN-26-00003<\/a>/);
    for (const role of ["ADMIN", "MANAGER", "STAFF"] as const) {
      for (const href of itemLinks(view(role))) assert.ok(canOpen(role, href), `${role} → ${href}`);
    }

    // Both aging pages pass their viewer's role.
    for (const page of ["payables-aging", "receivables-aging"]) {
      assert.match(source("app", "(dashboard)", "reports", page, "page.tsx"), /<AgingView [^\n]* role=\{user\.role\} \/>/, page);
    }
  });

  it("QC gate panel: the source links only for a viewer who may open it, by module and by row scope", async () => {
    const { prisma } = db;
    const { GatePanel, canOpenGateSource } = await import("../src/components/quality/GatePanel");
    const { jobcardAccessError, productionBatchAccessError } = await import("../src/lib/scoping");

    const dept = await prisma.department.create({ data: { code: "MGL-A", name: "Machining" } });
    const mk = async (email: string, role: Role, departmentId: number | null = null): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], role, departmentId, passwordHash: "unused" } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId };
    };
    const admin = await mk("mgl-admin@test", "ADMIN");
    const staff = await mk("mgl-staff@test", "STAFF");
    const head = await mk("mgl-head@test", "DEPARTMENT_HEAD", dept.id);
    const operator = await mk("mgl-op@test", "OPERATOR", dept.id);
    const engineer = await mk("mgl-pe@test", "PROJECT_ENGINEER");
    const vendor = await mk("mgl-vendor@test", "VENDOR");
    const users = [admin, staff, head, operator, engineer, vendor];

    const date = new Date("2026-12-01T00:00:00.000Z");
    const mine = await prisma.jobcard.create({ data: { number: "JC-MGL-1", date, itemDescription: "Flange", qtyOrdered: 1, assignedOperatorId: operator.id, projectEngineerId: engineer.id } });
    const other = await prisma.jobcard.create({ data: { number: "JC-MGL-2", date, itemDescription: "Bracket", qtyOrdered: 1 } });
    // The head's department holds a live drawing assignment on the first card only.
    const drawing = await prisma.attachment.create({ data: { refType: "JOBCARD", refId: mine.id, filename: "D-MGL-1.pdf", storedName: "d-mgl-1.pdf", mimeType: "application/pdf", size: 1 } });
    await prisma.assignment.create({ data: { attachmentId: drawing.id, assignedById: admin.id, assignedToId: head.id, departmentId: dept.id } });
    const fg = await prisma.item.create({ data: { code: "FG-MGL", name: "Machined flange" } });
    const batch = (number: string, jobcardId: number | null) => prisma.productionBatch.create({ data: { number, date, itemId: fg.id, qtyPlanned: 1, jobcardId } });
    const pbMine = await batch("PB-MGL-1", mine.id);
    const pbOther = await batch("PB-MGL-2", other.id);
    const pbLoose = await batch("PB-MGL-3", null);

    // GRN and dispatch sources: read on the module only.
    for (const u of users) {
      assert.equal(await canOpenGateSource(u, { href: "/grn/6" }, prisma), canOpen(u.role, "/grn/6"), `${u.role} grn`);
      assert.equal(await canOpenGateSource(u, { href: "/dispatch/2" }, prisma), canOpen(u.role, "/dispatch/2"), `${u.role} dispatch`);
    }
    for (const u of [head, operator, vendor]) assert.equal(await canOpenGateSource(u, { href: "/grn/6" }, prisma), false, u.role);
    assert.equal(await canOpenGateSource(staff, { href: "/grn/6" }, prisma), true);

    // Production batch and jobcard sources: exactly what /production/<id> and /jobcards/<id> allow.
    for (const u of users) {
      for (const pb of [pbMine, pbOther, pbLoose]) {
        const opens = canOpen(u.role, `/production/${pb.id}`) && (await productionBatchAccessError(u, pb, prisma)) === null;
        assert.equal(await canOpenGateSource(u, { href: `/production/${pb.id}`, productionBatchId: pb.id }, prisma), opens, `${u.role} ${pb.number}`);
      }
      for (const jc of [mine, other]) {
        const opens = canOpen(u.role, `/jobcards/${jc.id}`) && (await jobcardAccessError(u, jc, prisma)) === null;
        assert.equal(await canOpenGateSource(u, { href: `/jobcards/${jc.id}`, jobcardId: jc.id }, prisma), opens, `${u.role} ${jc.number}`);
      }
    }
    const pbSource = (pb: { id: number }) => ({ href: `/production/${pb.id}`, productionBatchId: pb.id });
    assert.equal(await canOpenGateSource(operator, pbSource(pbMine), prisma), true, "the operator's own work order");
    assert.equal(await canOpenGateSource(operator, pbSource(pbOther), prisma), false, "another work order's batch");
    assert.equal(await canOpenGateSource(head, pbSource(pbMine), prisma), true, "a drawing assignment in the head's department");
    assert.equal(await canOpenGateSource(head, pbSource(pbLoose), prisma), false, "a batch without a work order is outside every row scope");
    assert.equal(await canOpenGateSource(admin, pbSource(pbLoose), prisma), true);
    assert.equal(await canOpenGateSource(operator, { href: `/jobcards/${other.id}`, jobcardId: other.id }, prisma), false);

    // The rendered panel: the source link, or its label as text.
    const supplier = await prisma.party.create({ data: { code: "SUP-MGL", name: "Demo Castings", type: "SUPPLIER", stateCode: 27 } });
    const grn = await prisma.gRN.create({ data: { number: "GRN-MGL-6", date, partyId: supplier.id } });
    const qc = (data: Omit<Prisma.QualityCheckUncheckedCreateInput, "date" | "autoCreated">) =>
      prisma.qualityCheck.create({ data: { ...data, date, autoCreated: true } });
    const grnQc = await qc({ number: "QC-MGL-1", refType: "GRN", refNo: grn.number, grnId: grn.id, stage: "INCOMING" });
    const mineQc = await qc({ number: "QC-MGL-2", refType: "PRODUCTION", refNo: pbMine.number, productionBatchId: pbMine.id, stage: "FINAL" });
    const otherQc = await qc({ number: "QC-MGL-3", refType: "PRODUCTION", refNo: pbOther.number, productionBatchId: pbOther.id, stage: "FINAL" });
    const panel = async (qcId: number, user: SessionUser) => {
      const el = await GatePanel({ qcId, user });
      assert.ok(el, "a gate check renders the panel");
      return render(el);
    };

    const staffGrn = await panel(grnQc.id, staff);
    assert.match(staffGrn, new RegExp(`<a [^>]*href="/grn/${grn.id}"[^>]*>GRN GRN-MGL-6</a>`));
    for (const u of [head, operator]) {
      const html = await panel(grnQc.id, u);
      assert.equal(hrefs(html).some((x) => x.startsWith("/grn/")), false, `${u.role}: no GRN link`);
      assert.match(html, /Raised automatically for GRN GRN-MGL-6/, `${u.role}: the source stays, as text`);
    }
    assert.match(await panel(mineQc.id, operator), new RegExp(`<a [^>]*href="/production/${pbMine.id}"[^>]*>Production PB-MGL-1</a>`));
    const foreign = await panel(otherQc.id, operator);
    assert.equal(hrefs(foreign).some((x) => x.startsWith("/production/")), false, "another work order's batch is not linked");
    assert.match(foreign, /Raised automatically for Production PB-MGL-2/);
  });

  it("service calls, contracts, reservations and stock transfers gate their cross-module links", () => {
    const lines = (...p: string[]) => source("app", "(dashboard)", ...p).split(/\r?\n/);
    // Each line that renders the link also carries its check, so no link is left ungated.
    const gated = (file: string[], marker: string, check: RegExp, count: number) => {
      const hits = lines(...file).filter((l) => l.includes(marker));
      assert.equal(hits.length, count, `${file.join("/")}: ${marker}`);
      for (const l of hits) assert.match(l, check, l.trim());
    };
    gated(["service-calls", "[id]", "page.tsx"], "href={`/parties/", /openParty \? <Link/, 1);
    gated(["service-calls", "[id]", "page.tsx"], "href={`/invoices/", /openInvoice \? <Link/, 2);
    gated(["service-calls", "contracts", "[id]", "page.tsx"], "href={`/parties/", /openParty \? <Link/, 1);
    // The contract's invoice link spans lines: its check sits on the line above.
    gated(["service-calls", "contracts", "[id]", "page.tsx"], "href={`/invoices/", /^\s*\? <Link href=\{`\/invoices\//, 1);
    assert.match(lines("service-calls", "contracts", "[id]", "page.tsx").join("\n"), /\(openInvoice\n\s*\? <Link href=\{`\/invoices\/\$\{v\.invoice\.id\}`\}/);
    gated(["stock-reservations", "page.tsx"], 'href="/stock/availability"', /canOpen\(user\.role, "\/stock\/availability"\) && <LinkButton/, 1);
    gated(["stock-reservations", "[id]", "page.tsx"], "/stock/availability", /const atpHref = `\/stock\/availability\?itemId=\$\{r\.itemId\}`;/, 1);
    gated(["stock-reservations", "[id]", "page.tsx"], "href={atpHref}", /canOpen\(user\.role, atpHref\) && <Link/, 1);
    gated(["stock-reservations", "[id]", "page.tsx"], "href={r.refHref}", /r\.refHref && refOpen \? <Link/, 1);
    gated(["stock-transfers", "[id]", "page.tsx"], "/warehouses/", /const href = `\/warehouses\/\$\{w\.id\}`;/, 1);
    gated(["stock-transfers", "[id]", "page.tsx"], "<Link href={href}", /canOpen\(role, href\) \? <Link/, 1);
    for (const p of [["service-calls", "[id]", "page.tsx"], ["service-calls", "contracts", "[id]", "page.tsx"]]) {
      const src = lines(...p).join("\n");
      assert.match(src, /const openParty = canOpen\(user\.role, `\/parties\/\$\{v\.party\.id\}`\);/, p.join("/"));
      assert.match(src, /const openInvoice = v\.invoice \? canOpen\(user\.role, `\/invoices\/\$\{v\.invoice\.id\}`\) : false;/, p.join("/"));
    }
    // The roles these checks are for: an Operator reads service calls, not parties or invoices; a
    // Department Head reads reservations, not stock; a Project Engineer reads transfers, not stores.
    assert.deepEqual([canOpen("OPERATOR", "/service-calls/1"), canOpen("OPERATOR", "/parties/1"), canOpen("OPERATOR", "/invoices/17")], [true, false, false]);
    assert.deepEqual([canOpen("DEPARTMENT_HEAD", "/stock-reservations"), canOpen("DEPARTMENT_HEAD", "/stock/availability?itemId=3")], [true, false]);
    assert.deepEqual([canOpen("PROJECT_ENGINEER", "/stock-transfers/1"), canOpen("PROJECT_ENGINEER", "/warehouses/1")], [true, false]);
  });
});
