/**
 * Every breadcrumb link must open a page. breadcrumbsFor() links each intermediate path segment,
 * and some of those paths have no page.tsx (e.g. /processes/5 above /processes/5/edit), which
 * 404'd on the live site. This walks every page route under src/app/(dashboard), builds a sample
 * URL for it and checks each linked crumb, for every role, against the real page routes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { breadcrumbsFor } from "../src/lib/nav";
import { ROLES } from "../src/lib/permissions";

const APP = path.join(__dirname, "..", "src", "app");
const PAGE_FILES = new Set(["page.tsx", "page.ts", "page.jsx", "page.js", "page.mdx"]);

/** Route segments of every page under `dir`, route groups such as (dashboard) dropped. */
function pageRoutes(dir: string, segs: string[] = []): string[][] {
  const out: string[][] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && PAGE_FILES.has(entry.name)) out.push(segs);
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith("@")) continue;
    const group = /^\(.*\)$/.test(entry.name);
    out.push(...pageRoutes(path.join(dir, entry.name), group ? segs : [...segs, entry.name]));
  }
  return out;
}

/** Does a URL path (split into segments) open the page route? [id], [...rest] and [[...rest]] are dynamic. */
function routeMatches(route: string[], parts: string[]): boolean {
  if (!route.length) return !parts.length;
  const [head, ...tail] = route;
  if (/^\[\[\.\.\..+\]\]$/.test(head)) return true;
  if (/^\[\.\.\..+\]$/.test(head)) return parts.length > 0;
  if (!parts.length) return false;
  if (/^\[.+\]$/.test(head) || head === decodeURIComponent(parts[0])) return routeMatches(tail, parts.slice(1));
  return false;
}

const ALL_ROUTES = pageRoutes(APP);
const DASHBOARD_ROUTES = pageRoutes(path.join(APP, "(dashboard)"));
const sampleUrl = (route: string[]) => "/" + route.map((s) => (/^\[.+\]$/.test(s) ? "1" : s)).join("/");
const hasPage = (href: string) => {
  const parts = href.split(/[?#]/)[0].split("/").filter(Boolean);
  return ALL_ROUTES.some((r) => routeMatches(r, parts));
};

describe("breadcrumb links open real pages", () => {
  it("finds the app's page routes", () => {
    assert.ok(DASHBOARD_ROUTES.length >= 200, `only ${DASHBOARD_ROUTES.length} dashboard pages found`);
    for (const href of ["/home", "/login", "/processes/7/edit", "/rfqs/3/quotes/9", "/quotations/new/deal/4/9", "/quotations/new", "/invoices/5/print"]) {
      assert.ok(hasPage(href), href);
    }
    for (const href of ["/processes/7", "/rfqs/3/quotes", "/quotations/new/deal", "/quotations/new/deal/4", "/nope"]) assert.equal(hasPage(href), false, href);
  });

  it("links no crumb to a path without a page, for any role", () => {
    const broken: string[] = [];
    for (const route of DASHBOARD_ROUTES) {
      const url = sampleUrl(route);
      for (const role of [undefined, ...ROLES]) {
        for (const c of breadcrumbsFor(url, null, role)) {
          if (c.href && !hasPage(c.href)) broken.push(`${url} (${role ?? "any role"}) → ${c.label} ${c.href}`);
        }
      }
    }
    assert.deepEqual(broken, []);
  });

  it("keeps the crumb, as plain text, where its path has no page", () => {
    assert.deepEqual(breadcrumbsFor("/processes/7/edit", null, "ADMIN").map((c) => c.label), ["Manufacturing", "Processes", "Details", "Edit"]);
    assert.equal(breadcrumbsFor("/processes/7/edit", null, "ADMIN")[2].href, undefined);
    assert.deepEqual(breadcrumbsFor("/rfqs/3/quotes/9", null, "ADMIN").slice(-3), [
      { label: "Details", href: "/rfqs/3" }, { label: "Quotes", href: undefined }, { label: "Details", href: undefined },
    ]);
    assert.deepEqual(breadcrumbsFor("/rfqs/3/quotes/new", null, "ADMIN").slice(-3), [
      { label: "Details", href: "/rfqs/3" }, { label: "Quotes", href: undefined }, { label: "New", href: undefined },
    ]);
    assert.deepEqual(breadcrumbsFor("/quotations/new/deal/4/9", null, "ADMIN").slice(-4), [
      { label: "New", href: "/quotations/new" }, { label: "Deal", href: undefined }, { label: "Details", href: undefined }, { label: "Details", href: undefined },
    ]);
    // Round 3: the audit trail of one record lives at /settings/audit/<entity>/<id>; /settings/audit/<entity> has no page.
    assert.equal(hasPage("/settings/audit/Jobcard"), false);
    assert.deepEqual(breadcrumbsFor("/settings/audit/Jobcard/5", null, "ADMIN").slice(-3), [
      { label: "Audit Log", href: "/settings/audit" }, { label: "Jobcard", href: undefined }, { label: "Details", href: undefined },
    ]);
    // Paths that do have a page stay linked.
    assert.deepEqual(breadcrumbsFor("/rfqs/3/compare", null, "ADMIN").slice(-2), [{ label: "Details", href: "/rfqs/3" }, { label: "Compare", href: undefined }]);
    assert.deepEqual(breadcrumbsFor("/processes/new", null, "ADMIN").slice(-2), [{ label: "Processes", href: "/processes" }, { label: "New", href: undefined }]);
    assert.deepEqual(breadcrumbsFor("/downtime/logs/4/edit", null, "ADMIN").slice(-3), [
      { label: "Production Logs", href: "/downtime/logs" }, { label: "Details", href: "/downtime/logs/4" }, { label: "Edit", href: undefined },
    ]);
  });

  it("covers the nested routes round 3 added, and every crumb of theirs opens a page", () => {
    const round3 = [
      "/quality-templates/ncr", "/quality-templates/ncr/1", "/quality-templates/aql", "/lots/serials", "/lots/allocate", "/lots/reconciliation",
      "/lots/settings", "/mrp/forecasts", "/routings/apply", "/downtime/logs", "/downtime/logs/new", "/downtime/logs/1", "/downtime/logs/1/edit",
      "/tds/receivable", "/tds/sections", "/settings/audit/Jobcard/1",
    ];
    const dashboardUrls = new Set(DASHBOARD_ROUTES.map(sampleUrl));
    for (const url of round3) {
      assert.ok(hasPage(url), `${url} is a page`);
      assert.ok(DASHBOARD_ROUTES.some((r) => routeMatches(r, url.split("/").filter(Boolean))), `${url} is walked by the crumb check`);
      for (const role of [undefined, "ADMIN", "MANAGER", "STAFF"]) {
        const crumbs = breadcrumbsFor(url, null, role);
        for (const c of crumbs) if (c.href) assert.ok(hasPage(c.href), `${url} (${role ?? "any role"}) → ${c.label} ${c.href}`);
      }
    }
    assert.ok(dashboardUrls.has("/settings/audit/1/1"), "the audit-trail route is in the walk");
  });

  it("does not guess customer or supplier for a party opened without its type", () => {
    const none = new URLSearchParams();
    // /parties/27 may be a supplier: one neutral crumb for the shared path, no Sales / Purchase group.
    assert.deepEqual(breadcrumbsFor("/parties/27", none, "ADMIN"), [{ label: "Parties", href: "/parties" }, { label: "Details", href: undefined }]);
    assert.deepEqual(breadcrumbsFor("/parties/27/edit", none, "ADMIN"), [
      { label: "Parties", href: "/parties" }, { label: "Details", href: "/parties/27" }, { label: "Edit", href: undefined },
    ]);
    assert.deepEqual(breadcrumbsFor("/parties", none, "ADMIN"), [{ label: "Parties", href: undefined }]);
    assert.ok(hasPage("/parties"), "the neutral crumb opens the all-parties list");
    // With the type in the URL the trail stays the one of that nav link.
    const supplier = breadcrumbsFor("/parties", new URLSearchParams("type=SUPPLIER"), "ADMIN");
    assert.deepEqual(supplier.map((c) => c.label), ["Purchase", "Suppliers"]);
    assert.equal(supplier[1].href, undefined);
    const customer = breadcrumbsFor("/parties", new URLSearchParams("type=CUSTOMER"), "ADMIN");
    assert.deepEqual(customer.map((c) => c.label), ["Sales", "Customers"]);
    assert.deepEqual(breadcrumbsFor("/parties/27", new URLSearchParams("type=CUSTOMER"), "ADMIN").slice(-2), [
      { label: "Customers", href: "/parties?type=CUSTOMER" }, { label: "Details", href: undefined },
    ]);
    // Every role that may open parties gets the same neutral trail; the others get none.
    for (const role of [undefined, ...ROLES]) {
      const crumbs = breadcrumbsFor("/parties/27", null, role);
      if (role && !crumbs.length) continue;
      assert.deepEqual(crumbs, [{ label: "Parties", href: "/parties" }, { label: "Details", href: undefined }], role ?? "any role");
    }
    assert.deepEqual(breadcrumbsFor("/parties/27", null, "OPERATOR"), [], "operators cannot open parties");
  });
});
