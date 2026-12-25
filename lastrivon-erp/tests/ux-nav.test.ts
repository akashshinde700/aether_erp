import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { ROLES, can, canCreateJobcard, moduleForPath } from "../src/lib/permissions";
import {
  ALL_NAV_LINKS, DEFAULT_NAV_PREFS, MAX_FAVOURITES, MAX_RECENTS, NAV_GROUPS, NAV_PREFS_COOKIE, VENDOR_REDIRECTED_HREFS, breadcrumbsFor,
  canOpenCreateForm, canSeeNavLink, highlightSegments, matchNav, navForRole, navPrefsFromCookieString,
  parseNavPrefs, quickCreateForRole, searchNav, serializeNavPrefs, visibleNavLinks, withoutLiveDuplicates,
} from "../src/lib/nav";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

const params = (q: string) => new URLSearchParams(q);
const pathOf = (href: string) => href.split("?")[0];

describe("nav registry", () => {
  it("has unique hrefs and unique group ids", () => {
    const hrefs = ALL_NAV_LINKS.map((l) => l.href);
    assert.equal(new Set(hrefs).size, hrefs.length, "duplicate nav href");
    const ids = NAV_GROUPS.map((g) => g.id);
    assert.equal(new Set(ids).size, ids.length, "duplicate group id");
  });

  it("gives every link the module its page checks (where the page map knows the route)", () => {
    const mismatched = ALL_NAV_LINKS
      .map((l) => ({ href: l.href, area: l.area, page: moduleForPath(pathOf(l.href)) }))
      .filter((x) => x.page !== null && x.page !== x.area);
    assert.deepEqual(mismatched, []);
  });

  it("uses the specific analytics grants, never the generic analytics module", () => {
    for (const m of ["sales", "inventory", "production"]) {
      const link = ALL_NAV_LINKS.find((l) => l.href === `/analytics/${m}`);
      assert.equal(link?.area, `analytics-${m}`);
    }
    assert.equal(ALL_NAV_LINKS.some((l) => l.area === "analytics"), false);
  });

  it("follows the Mapsoft-style group order and keeps dashboards first in their groups", () => {
    const order = NAV_GROUPS.map((g) => g.label);
    for (const [a, b] of [["Home", "Work"], ["Work", "CRM"], ["CRM", "Sales"], ["Sales", "Purchase"], ["Purchase", "Inventory"],
      ["Inventory", "Bill of Material"], ["Bill of Material", "Manufacturing"], ["Manufacturing", "Accounting"],
      ["Accounting", "Analytics"], ["Analytics", "Administration"], ["Administration", "Tools"]]) {
      assert.ok(order.indexOf(a) < order.indexOf(b), `${a} before ${b}`);
    }
    const first = (id: string) => NAV_GROUPS.find((g) => g.id === id)?.items[0]?.href;
    assert.equal(first("sales"), "/sales");
    assert.equal(first("purchase"), "/purchase");
    assert.equal(first("inventory"), "/inventory");
    assert.equal(first("manufacturing"), "/manufacturing");
    assert.equal(first("accounting"), "/accounting");
  });

  it("registers the round-2 routes with their module keys and create forms", () => {
    const want: [string, string, string?][] = [
      ["/proforma-invoices", "proforma-invoices", "/proforma-invoices/new"], ["/eway-bills", "eway-bills", "/eway-bills/new"],
      ["/rfqs", "rfqs", "/rfqs/new"], ["/vendor-prices", "rfqs"], ["/lots", "lots"], ["/lots/trace", "lots"],
      ["/mrp", "mrp", "/mrp/new"], ["/work-centers", "routing"], ["/routings", "routing"], ["/capacity", "routing"],
      ["/shifts", "oee"], ["/downtime", "downtime", "/downtime/new"], ["/oee", "oee"],
      ["/quality-templates", "quality-templates", "/quality-templates/new"], ["/advances", "advances", "/advances/new"],
      ["/tds", "tds"], ["/tds/challans", "tds"], ["/tds/returns", "tds"],
      ["/service-calls", "service-calls", "/service-calls/new"], ["/service-calls/contracts", "service-calls"],
      ["/pm", "pm"], ["/pm/projects", "pm", "/pm/projects/new"], ["/pm/tasks", "pm"], ["/pm/timesheets", "timesheets"],
    ];
    for (const [href, area, newHref] of want) {
      const l = ALL_NAV_LINKS.find((x) => x.href === href);
      assert.ok(l, `missing ${href}`);
      assert.equal(l.area, area, href);
      assert.equal(l.newHref, newHref, `${href} create form`);
      assert.ok((l.keywords ?? []).length > 0, `${href} keywords`);
    }
  });
});

describe("role filtering", () => {
  it("shows a link exactly when the role can read its area (vendors never see the pages that redirect them)", () => {
    for (const role of ROLES) {
      const shown = new Set(visibleNavLinks(role).map((l) => l.href));
      for (const l of ALL_NAV_LINKS) {
        const expected = !(role === "VENDOR" && VENDOR_REDIRECTED_HREFS.includes(pathOf(l.href))) && can(role, l.area, "read");
        assert.equal(shown.has(l.href), expected, `${role} ${l.href}`);
      }
      for (const g of navForRole(role)) assert.ok(g.items.length > 0, `${role}: empty group ${g.id} rendered`);
    }
  });

  it("keeps internal modules away from vendors and operators", () => {
    const vendor = visibleNavLinks("VENDOR").map((l) => l.href);
    assert.ok(vendor.includes("/vendor-portal"));
    assert.equal(vendor.includes("/home"), false);
    assert.equal(vendor.includes("/action-center"), false, "the action centre sends a vendor to the vendor portal");
    assert.equal(vendor.includes("/invoices"), false);
    const op = visibleNavLinks("OPERATOR").map((l) => l.href);
    assert.equal(op.includes("/invoices"), false);
    assert.equal(op.includes("/parties?type=CUSTOMER"), false);
    assert.equal(canSeeNavLink("ADMIN", { href: "/home", area: "dashboard" }), true);
  });

  it("hides modules the permission matrix does not know yet (fails closed)", () => {
    assert.equal(canSeeNavLink("ADMIN", { href: "/x", area: "no-such-module" }), false);
  });

  it("offers only links that open: the page's module is readable and the page does not redirect the role", () => {
    const redirected = (role: string): readonly string[] => (role === "VENDOR" ? VENDOR_REDIRECTED_HREFS : []);
    for (const role of ROLES) {
      for (const l of visibleNavLinks(role)) {
        const mod = moduleForPath(pathOf(l.href));
        assert.ok(mod && can(role, mod, "read"), `${role} ${l.href}: page module ${mod}`);
        assert.equal(redirected(role).includes(pathOf(l.href)), false, `${role} ${l.href}: the page redirects this role`);
      }
    }
  });

  it("lists every page that sends a vendor login to the vendor portal", () => {
    const appRoot = path.join(__dirname, "..", "src", "app", "(dashboard)");
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name === "page.tsx" ? [path.join(dir, e.name)] : []));
    const redirecting = walk(appRoot)
      .filter((file) => /role\s*===\s*["']VENDOR["']\s*\)\s*\{?\s*redirect\(/.test(fs.readFileSync(file, "utf8")))
      .map((file) => `/${path.relative(appRoot, path.dirname(file)).split(path.sep).filter((s) => s && !/^\(.*\)$/.test(s)).join("/")}`)
      .sort();
    assert.ok(redirecting.includes("/home") && redirecting.includes("/action-center"), `found: ${redirecting.join(", ")}`);
    assert.deepEqual(redirecting, [...VENDOR_REDIRECTED_HREFS].sort(), "VENDOR_REDIRECTED_HREFS in src/lib/nav.ts");
  });
});

describe("quick create", () => {
  it("offers only create forms the role may write, once each", () => {
    for (const role of ROLES) {
      const actions = quickCreateForRole(role);
      assert.equal(new Set(actions.map((a) => a.href)).size, actions.length, `${role}: duplicate create entry`);
      for (const a of actions) assert.ok(canOpenCreateForm(role, a.href), `${role} ${a.href}`);
    }
  });

  it("never offers jobcard creation to department heads", () => {
    assert.equal(canCreateJobcard("DEPARTMENT_HEAD"), false);
    assert.equal(quickCreateForRole("DEPARTMENT_HEAD").some((a) => a.href === "/jobcards/new"), false);
    assert.equal(quickCreateForRole("ADMIN").some((a) => a.href === "/jobcards/new"), true);
  });

  it("keeps operators and vendors out of sales documents", () => {
    for (const role of ["OPERATOR", "VENDOR"]) {
      const hrefs = quickCreateForRole(role).map((a) => a.href);
      assert.equal(hrefs.includes("/invoices/new"), false, role);
      assert.equal(hrefs.includes("/parties/new"), false, role);
    }
  });

  it("falls back to the link area only for routes the page map does not know", () => {
    assert.equal(canOpenCreateForm("ADMIN", "/no-such-route/new"), false);
    assert.equal(canOpenCreateForm("ADMIN", "/no-such-route/new", "parties"), true);
    assert.equal(canOpenCreateForm("OPERATOR", "/no-such-route/new", "parties"), false);
    assert.equal(canOpenCreateForm("ADMIN", "/no-such-route/new", "no-such-module"), false);
    // a mapped route ignores the fallback
    assert.equal(canOpenCreateForm("OPERATOR", "/invoices/new", "items"), false);
  });
});

describe("route matching and breadcrumbs", () => {
  it("highlights the right link with query strings and nested paths", () => {
    assert.equal(matchNav("/parties", params("type=SUPPLIER"))?.href, "/parties?type=SUPPLIER");
    assert.equal(matchNav("/parties", params("type=CUSTOMER"))?.href, "/parties?type=CUSTOMER");
    assert.equal(matchNav("/parties", params(""))?.href, "/parties?type=CUSTOMER");
    assert.ok(matchNav("/parties/12", null)?.href.startsWith("/parties?"));
    assert.equal(matchNav("/settings/numbering", null)?.href, "/settings/numbering");
    assert.equal(matchNav("/settings", null)?.href, "/settings");
    assert.equal(matchNav("/lots/trace", null)?.href, "/lots/trace");
    assert.equal(matchNav("/lots/5", null)?.href, "/lots");
    assert.equal(matchNav("/invoices/new", null)?.href, "/invoices");
    assert.equal(matchNav("/invoices-archive", null), undefined, "no prefix match without a slash");
    assert.equal(matchNav("/not-in-nav", null), undefined);
  });

  it("builds group › page › leaf crumbs and links the group to its dashboard when readable", () => {
    assert.deepEqual(breadcrumbsFor("/quotations/5", null, "ADMIN"), [
      { label: "Sales", href: "/sales" }, { label: "Quotations", href: "/quotations" }, { label: "Details", href: undefined },
    ]);
    assert.deepEqual(breadcrumbsFor("/invoices/new", null, "ADMIN").map((c) => c.label), ["Sales", "Invoices", "New"]);
    assert.deepEqual(breadcrumbsFor("/home", null, "ADMIN"), [{ label: "Dashboard", href: undefined }]);
    assert.deepEqual(breadcrumbsFor("/pm/projects/3", null).map((c) => c.label), ["Projects", "Details"], "group crumb equal to the page is skipped");
    for (const role of ROLES) {
      for (const c of breadcrumbsFor("/quotations/5", null, role)) {
        if (!c.href) continue;
        const link = ALL_NAV_LINKS.find((l) => l.href === c.href);
        assert.ok(link && canSeeNavLink(role, link), `${role} crumb ${c.href}`);
      }
    }
    assert.deepEqual(breadcrumbsFor("/invoices/5", null, "OPERATOR"), [], "no crumbs for pages the role cannot open");
  });
});

describe("filter and highlight", () => {
  it("finds pages by label, alias and group, best match first", () => {
    const admin = visibleNavLinks("ADMIN");
    assert.equal(searchNav(admin, "grn")[0]?.href, "/grn");
    assert.equal(searchNav(admin, "indent")[0]?.href, "/requisitions");
    assert.equal(searchNav(admin, "sales ret")[0]?.href, "/sales-returns");
    assert.equal(searchNav(admin, "invoices")[0]?.href, "/invoices");
    assert.deepEqual(searchNav(admin, "zzzz-nothing"), []);
  });

  it("splits text into highlighted segments without changing it", () => {
    const parts = highlightSegments("Sales Returns", "ret sal");
    assert.equal(parts.map((p) => p.text).join(""), "Sales Returns");
    assert.deepEqual(parts.filter((p) => p.match).map((p) => p.text), ["Sal", "Ret"]);
    assert.deepEqual(highlightSegments("Items", ""), [{ text: "Items", match: false }]);
  });
});

describe("command palette recents", () => {
  it("drops recent records the live search already lists and keeps the others in order", () => {
    const recents = [
      { href: "/items/19", title: "RT Demo Bracket" }, { href: "/parties/4", title: "Demo Castings" }, { href: "/invoices/7", title: "INV-26-00007" },
    ];
    assert.deepEqual(withoutLiveDuplicates(recents, ["/grn/2", "/items/19"]).map((r) => r.href), ["/parties/4", "/invoices/7"]);
    assert.deepEqual(withoutLiveDuplicates(recents, []), recents);
    assert.deepEqual(withoutLiveDuplicates(recents, new Set(recents.map((r) => r.href))), []);
    // the palette filters its Recent section through the helper, after the live record sections
    const palette = fs.readFileSync(path.join(__dirname, "..", "src", "components", "CommandPalette.tsx"), "utf8");
    assert.match(palette, /const recordSections[\s\S]*withoutLiveDuplicates\(/);
  });
});

describe("sidebar preference cookie", () => {
  it("round-trips and drops anything unknown", () => {
    const prefs = { collapsed: true, open: ["sales"], closed: ["work"], fav: ["/quotations", "/grn"], recent: ["/home", "/items"] };
    assert.deepEqual(parseNavPrefs(serializeNavPrefs(prefs)), prefs);
    const tampered = encodeURIComponent(JSON.stringify({
      c: "yes", o: ["sales", "bogus", "sales"], x: [1, "work"], f: ["javascript:alert(1)", "/quotations", "https://evil.example", "/quotations"],
      r: ["/home", "//evil.example", "/items"],
    }));
    assert.deepEqual(parseNavPrefs(tampered), { collapsed: false, open: ["sales"], closed: ["work"], fav: ["/quotations"], recent: ["/home", "/items"] });
  });

  it("falls back to defaults for missing or malformed cookies and caps list sizes", () => {
    assert.deepEqual(parseNavPrefs(undefined), DEFAULT_NAV_PREFS);
    assert.deepEqual(parseNavPrefs("%E0%A4%A"), DEFAULT_NAV_PREFS);
    assert.deepEqual(parseNavPrefs("not json"), DEFAULT_NAV_PREFS);
    assert.deepEqual(parseNavPrefs("[1,2]"), { ...DEFAULT_NAV_PREFS });
    const many = ALL_NAV_LINKS.map((l) => l.href);
    const capped = parseNavPrefs(JSON.stringify({ f: many, r: many }));
    assert.equal(capped.fav.length, MAX_FAVOURITES);
    assert.equal(capped.recent.length, MAX_RECENTS);
  });

  it("reads its own cookie from document.cookie", () => {
    const value = serializeNavPrefs({ ...DEFAULT_NAV_PREFS, fav: ["/items"] });
    assert.deepEqual(navPrefsFromCookieString(`theme=dark; ${NAV_PREFS_COOKIE}=${value}; other=1`).fav, ["/items"]);
    assert.deepEqual(navPrefsFromCookieString("theme=dark"), DEFAULT_NAV_PREFS);
  });
});

describe("global search (searchAll)", () => {
  // misc.ts keeps the Prisma client of its first import, so every case shares one migrated temp DB.
  let db: TestDb;
  before(async () => { db = await setupPrismaTestDb(); });
  after(async () => { await db?.cleanup(); });
  const admin: SessionUser = { id: 1, email: "ux-admin@test", name: "UX Admin", role: "ADMIN" };
  const operator: SessionUser = { id: 2, email: "ux-op@test", name: "UX Operator", role: "OPERATOR" };
  const vendor: SessionUser = { id: 3, email: "ux-vendor@test", name: "UX Vendor", role: "VENDOR" };
  const MODULE_OF: Record<string, string> = {
    Party: "parties", Item: "items", Invoice: "invoices", "Sales order": "sales-orders", Quotation: "quotations",
    "Dispatch challan": "dispatch", "Delivery challan": "delivery-challans", Requisition: "requisitions",
    "Purchase order": "purchase-orders", GRN: "grn", "Vendor bill": "vendor-bills", Payment: "payments", Expense: "expenses",
    Jobcard: "jobcards", Machine: "machines", Lead: "crm", Deal: "crm", Contact: "crm",
  };

  it("matches every word, ranks exact numbers first, links to records and respects module permissions", async () => {
    const { prisma } = db;
    const { searchAll } = await import("../src/server/api/misc");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (q: string, user: SessionUser): Promise<any> => (await searchAll(new NextRequest(`http://localhost/api/search?q=${encodeURIComponent(q)}`), user)).json();

    const party = await prisma.party.create({ data: { code: "ACM-01", name: "Acme Forge Works", type: "CUSTOMER", city: "Pune", mobile: "9800011111" } });
    await prisma.item.create({ data: { code: "EN8-40", name: "Bright bar EN8 40mm", type: "RAW_MATERIAL", partNo: "PN-7781" } });
    const inv = await prisma.salesInvoice.create({ data: { number: "INV-UX-1", date: new Date(2026, 11, 20), partyId: party.id, status: "ISSUED", subtotal: 100, total: 118 } });
    await prisma.salesInvoice.create({ data: { number: "INV-UX-10", date: new Date(2026, 11, 21), partyId: party.id, status: "DRAFT", subtotal: 50, total: 59 } });
    const lead = await prisma.lead.create({ data: { name: "Rohit Patil", company: "Acme Forge Works", city: "Pune" } });
    await prisma.contact.create({ data: { name: "Sunita Kale", partyId: party.id, phone: "9800022222" } });
    await prisma.deal.create({ data: { number: "DEAL-UX-1", name: "Valve bodies FY27", partyId: party.id } });

    const all = await run("acme", admin);
    const labels: string[] = all.groups.map((g: { label: string }) => g.label);
    for (const l of ["Party", "Invoice", "Lead", "Contact", "Deal"]) assert.ok(labels.includes(l), `admin sees ${l} (${labels.join(", ")})`);
    const partyHit = all.groups.find((g: { label: string }) => g.label === "Party").results[0];
    assert.equal(partyHit.title, "Acme Forge Works");
    assert.equal(partyHit.code, "ACM-01");
    assert.equal(partyHit.href, `/parties/${party.id}`);
    assert.equal(partyHit.type, "party");
    assert.ok(String(partyHit.sub).includes("ACM-01"));
    assert.equal(all.groups.find((g: { label: string }) => g.label === "Lead").results[0].href, `/crm/leads/${lead.id}`);
    for (const g of all.groups) for (const r of g.results) assert.ok(r.href.startsWith("/") && !r.href.startsWith("//"), r.href);

    // Every word must match: number prefix + party name narrows to that party's invoices.
    const both = await run("acme inv-ux", admin);
    assert.deepEqual(both.groups.map((g: { label: string }) => g.label), ["Invoice"]);
    assert.equal(both.groups[0].results.length, 2);

    // An exact document number comes first.
    const exact = await run("INV-UX-1", admin);
    assert.equal(exact.groups[0].label, "Invoice");
    assert.equal(exact.groups[0].results[0].title, "INV-UX-1");
    assert.equal(exact.groups[0].results[0].href, `/invoices/${inv.id}`);

    // Items by part number; phone numbers find parties and contacts.
    const byPart = await run("PN-7781", admin);
    assert.equal(byPart.groups[0].label, "Item");
    assert.equal(byPart.groups[0].results[0].code, "EN8-40");
    assert.ok((await run("98000", admin)).groups.some((g: { label: string }) => g.label === "Contact"));

    // Operators only get modules they can read; vendors get nothing internal.
    const op = await run("acme", operator);
    for (const g of op.groups) assert.ok(can("OPERATOR", MODULE_OF[g.label] ?? "unknown", "read"), `operator saw ${g.label}`);
    assert.equal(op.groups.some((g: { label: string }) => ["Party", "Invoice", "Lead"].includes(g.label)), false);
    const ven = await run("acme", vendor);
    for (const g of ven.groups) assert.ok(can("VENDOR", MODULE_OF[g.label] ?? "unknown", "read"), `vendor saw ${g.label}`);

    // Too short → nothing; unknown round-2 models never break the endpoint.
    assert.deepEqual((await run("a", admin)).groups, []);
    const res = await searchAll(new NextRequest("http://localhost/api/search?q=zz-no-match"), admin);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).groups, []);
  });

  it("finds round-2 records (RFQ, proforma, e-way bill, service, project, lot, serial, advance, MRP) per module permission", async () => {
    const { prisma } = db;
    const { searchAll } = await import("../src/server/api/misc");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (q: string, user: SessionUser): Promise<any> => (await searchAll(new NextRequest(`http://localhost/api/search?q=${encodeURIComponent(q)}`), user)).json();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const group = (body: any, label: string) => body.groups.find((g: { label: string }) => g.label === label);

    const party = await prisma.party.create({ data: { code: "ZEN-01", name: "Zenith Pumps", type: "CUSTOMER", city: "Nashik" } });
    const item = await prisma.item.create({ data: { code: "SH-25", name: "Pump shaft 25mm", type: "FINISHED" } });
    const day = new Date("2026-12-20T00:00:00.000Z");
    await prisma.rfq.create({ data: { number: "RFQ-UX-7", date: day } });
    await prisma.proformaInvoice.create({ data: { number: "PI-UX-3", date: day, partyId: party.id } });
    await prisma.ewayBill.create({ data: { number: "EWB-UX-1", refType: "INVOICE", docNo: "INV-UX-55", docDate: day, fromName: "Our works", toName: "Zenith Pumps", ewbNo: "331009876543" } });
    await prisma.serviceCall.create({ data: { number: "SC-UX-9", partyId: party.id, issue: "Seal leaking at outlet", serialNo: "SN-UX-0042" } });
    await prisma.serviceContract.create({ data: { number: "AMC-UX-2", partyId: party.id, startDate: day, endDate: new Date("2027-12-19T00:00:00.000Z") } });
    await prisma.project.create({ data: { code: "PRJ-UX-5", name: "Zenith plant revamp", partyId: party.id } });
    await prisma.inventoryLot.create({ data: { lotNo: "LOT-UX-11", itemId: item.id, sourceType: "OPENING" } });
    await prisma.serialNumber.create({ data: { serialNo: "SN-UX-0042", itemId: item.id, sourceType: "OPENING" } });
    await prisma.partyAdvance.create({ data: { number: "ADV-UX-4", date: day, partyId: party.id, direction: "RECEIVED", accountCode: "1100", amount: 5000 } });
    await prisma.mrpRun.create({ data: { number: "MRP-UX-8" } });

    const cases: [string, string, string][] = [
      ["RFQ-UX-7", "RFQ", "/rfqs?q=RFQ-UX-7"],
      ["PI-UX-3", "Proforma invoice", "/proforma-invoices?q=PI-UX-3"],
      ["331009876543", "E-way bill", "/eway-bills?q=EWB-UX-1"],
      ["SC-UX-9", "Service call", "/service-calls?q=SC-UX-9"],
      ["AMC-UX-2", "Service contract", "/service-calls/contracts?q=AMC-UX-2"],
      ["PRJ-UX-5", "Project", "/pm/projects?q=PRJ-UX-5"],
      ["LOT-UX-11", "Lot", "/lots?q=LOT-UX-11"],
      ["ADV-UX-4", "Party advance", "/advances?q=ADV-UX-4"],
      ["MRP-UX-8", "MRP run", "/mrp?q=MRP-UX-8"],
    ];
    for (const [q, label, href] of cases) {
      const body = await run(q, admin);
      assert.equal(body.groups[0]?.label, label, `${q} → ${body.groups.map((g: { label: string }) => g.label).join(", ")}`);
      assert.equal(body.groups[0].results[0].href, href, q);
    }

    // Second lines carry party / item, date and status; relations are searchable too.
    const pi = group(await run("PI-UX-3", admin), "Proforma invoice").results[0];
    assert.equal(pi.sub, "Zenith Pumps · 20 Dec 2026 · Draft");
    const lot = group(await run("LOT-UX-11", admin), "Lot").results[0];
    assert.ok(String(lot.sub).startsWith("SH-25 · Pump shaft 25mm"), lot.sub);
    const zenith = await run("zenith", admin);
    for (const l of ["Party", "Proforma invoice", "E-way bill", "Service call", "Service contract", "Project", "Party advance"]) {
      assert.ok(group(zenith, l), `"zenith" finds ${l} (${zenith.groups.map((g: { label: string }) => g.label).join(", ")})`);
    }
    // One serial number: the service call that logged it and the serial record itself.
    const serial = await run("SN-UX-0042", admin);
    assert.equal(group(serial, "Serial").results[0].href, "/lots/trace?q=SN-UX-0042");
    assert.ok(group(serial, "Service call"));

    // Module permissions still gate every group.
    for (const role of ["OPERATOR", "VENDOR", "DEPARTMENT_HEAD"] as const) {
      const user: SessionUser = { id: 9, email: `ux-${role}@test`, name: role, role };
      const body = await run("ux", user);
      const modules: Record<string, string> = {
        RFQ: "rfqs", "Proforma invoice": "proforma-invoices", "E-way bill": "eway-bills", "Service call": "service-calls",
        "Service contract": "service-calls", Project: "pm", Lot: "lots", Serial: "lots", "Party advance": "advances", "MRP run": "mrp",
      };
      for (const g of body.groups) {
        const moduleKey = modules[g.label] ?? MODULE_OF[g.label] ?? "unknown";
        assert.ok(can(role, moduleKey, "read"), `${role} saw ${g.label}`);
      }
    }
  });
});
