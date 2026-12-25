import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { can, moduleForPath, requiresWriteForPath } from "../src/lib/permissions";
import { STOCK_REF_TYPES } from "../src/lib/stockRefTypes";
import {
  advanceTabOf, partyAdvanceKpis, partyCreateLinks, partyCrmLinks, partyModuleLinks, partyRecordLinks, type Allow,
} from "../src/components/party/party360Data";
import {
  emptyItemValues, itemToFormValues, trackingChanged, trackingErrorField, trackingErrors, trackingOf, withoutTracking,
} from "../src/components/item/itemFormValues";
import {
  REF_LABEL, REF_PATH, itemActionLinks, itemRelatedLinks, qualityTemplateLinks, refLabel, routingNote, stockRefHref, trackingBadges,
} from "../src/app/(dashboard)/items/[id]/_links";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Round-2 wrap-up of the Party 360 / Item 360 masters: links to the round-2 modules (proforma,
// advances, service, projects, RFQs, routing, quality templates, lots), the advance balance KPI,
// lot / serial tracking on the item form (saved through the lots API) and expenses booked to a
// project at entry.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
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
function rejected(result: CallResult, status: number, message?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (message) assert.match(String(result.body.error), message);
}

const allowFor = (role: string): Allow => (module, action = "read") => can(role, module, action);
const pathOf = (href: string) => href.split("?")[0];
const queryOf = (href: string) => new URLSearchParams(href.split("?")[1] ?? "");

/** The page file a link opens (dynamic [segment] folders match any value). */
const APP = path.resolve(process.cwd(), "src", "app", "(dashboard)");
function pageExists(href: string): boolean {
  let dir = APP;
  for (const seg of pathOf(href).split("/").filter(Boolean)) {
    const exact = path.join(dir, seg);
    if (fs.existsSync(exact) && fs.statSync(exact).isDirectory()) { dir = exact; continue; }
    const dynamic = fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.isDirectory() && /^\[[^\]]+\]$/.test(e.name));
    if (!dynamic) return false;
    dir = path.join(dir, dynamic.name);
  }
  return fs.existsSync(path.join(dir, "page.tsx"));
}

describe("Party 360: round-2 module links (pure)", () => {
  const keys = (type: string, role: string, isActive = true) => partyModuleLinks({ id: 7, type, isActive }, allowFor(role)).map((l) => l.key);

  it("follow the party type, write access on each module and the party status", () => {
    assert.deepEqual(keys("CUSTOMER", "STAFF"), ["proforma", "advance-received", "service-call", "service-contract"], "Staff only read projects");
    assert.deepEqual(keys("SUPPLIER", "STAFF"), ["rfq", "advance-paid"]);
    assert.deepEqual(keys("BOTH", "ADMIN"), ["proforma", "advance-received", "service-call", "service-contract", "project", "rfq", "advance-paid"]);
    assert.deepEqual(keys("CUSTOMER", "MANAGER", false), [], "an inactive party gets no new documents");
    assert.deepEqual(keys("BOTH", "PROJECT_ENGINEER"), ["project"], "engineers write projects but only read service calls and RFQs");
    assert.deepEqual(keys("SUPPLIER", "PROJECT_ENGINEER"), [], "projects are for customers");
    assert.deepEqual(keys("BOTH", "DEPARTMENT_HEAD"), []);
    assert.deepEqual(keys("CUSTOMER", "OPERATOR"), []);
    assert.deepEqual(keys("BOTH", "VENDOR"), []);
  });

  it("open the round-2 create forms with the party preselected", () => {
    const links = partyModuleLinks({ id: 7, type: "BOTH", isActive: true }, allowFor("ADMIN"));
    const href = Object.fromEntries(links.map((l) => [l.key, l.href]));
    assert.deepEqual(href, {
      proforma: "/proforma-invoices/new?partyId=7",
      "advance-received": "/advances/new?direction=RECEIVED&partyId=7",
      "service-call": "/service-calls/new?partyId=7",
      "service-contract": "/service-calls/contracts/new?partyId=7",
      project: "/pm/projects/new?partyId=7",
      rfq: "/rfqs/new?supplierId=7",
      "advance-paid": "/advances/new?direction=PAID&partyId=7",
    });
    for (const l of links) {
      assert.equal(l.icon, l.key.startsWith("advance-") ? "banknote" : "plus", l.key);
      assert.ok(l.name.length > 0 && l.label.length > 0);
      assert.equal(l.primary, undefined, "the existing create links keep the primary action");
      assert.ok(requiresWriteForPath(pathOf(l.href)), `${l.href} is a create form`);
      assert.ok(pageExists(l.href), `${l.href} has a page`);
    }
  });

  it("gate each link on write access to the module its page checks", () => {
    for (const role of ["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR", "VENDOR"]) {
      for (const l of partyModuleLinks({ id: 3, type: "BOTH", isActive: true }, allowFor(role))) {
        const area = moduleForPath(pathOf(l.href));
        assert.ok(area, l.href);
        assert.equal(can(role, area, "write"), true, `${role} gets ${l.key} only with ${area} write`);
      }
    }
  });

  it("leave the pinned create and CRM shortcuts as they are", () => {
    assert.deepEqual(partyCreateLinks({ id: 7, type: "BOTH", isActive: true }, allowFor("ADMIN")).map((l) => l.key),
      ["quotation", "sales-order", "invoice", "receipt", "purchase-order", "vendor-bill", "delivery-challan"]);
    assert.deepEqual(partyCrmLinks({ id: 7, type: "CUSTOMER", isActive: true }, allowFor("STAFF")).map((l) => l.key), ["deal", "task"]);
    const all = [...partyCreateLinks({ id: 7, type: "BOTH", isActive: true }, allowFor("ADMIN")), ...partyModuleLinks({ id: 7, type: "BOTH", isActive: true }, allowFor("ADMIN"))];
    assert.equal(new Set(all.map((l) => l.key)).size, all.length, "keys stay unique across both rows");
  });
});

describe("Party 360: read-only lists and the advance balance KPI (pure)", () => {
  const links = (type: string, role: string, name = "Shree Fabricators", isActive = true) => {
    const party = { id: 7, type, name, isActive };
    return partyRecordLinks(party, allowFor(role));
  };

  it("list the party's round-2 records, gated by read access", () => {
    assert.deepEqual(links("CUSTOMER", "STAFF").map((l) => l.key), ["proformas", "service-calls", "service-contracts", "advances"]);
    assert.deepEqual(links("SUPPLIER", "STAFF").map((l) => l.key), ["advances", "rfqs", "vendor-prices", "tds"], "Staff read TDS");
    assert.deepEqual(links("BOTH", "ADMIN").map((l) => l.key), ["proformas", "service-calls", "service-contracts", "advances", "rfqs", "vendor-prices", "tds"]);
    assert.deepEqual(links("BOTH", "PROJECT_ENGINEER").map((l) => l.key), ["service-calls", "service-contracts", "rfqs", "vendor-prices"]);
    assert.deepEqual(links("CUSTOMER", "OPERATOR").map((l) => l.key), ["service-calls", "service-contracts"]);
    assert.deepEqual(links("BOTH", "VENDOR"), []);
    assert.deepEqual(links("SUPPLIER", "STAFF", "Shree Fabricators", false).map((l) => l.key), ["advances", "rfqs", "vendor-prices", "tds"], "an inactive party keeps its history");
    for (const role of ["ADMIN", "STAFF", "PROJECT_ENGINEER", "OPERATOR"]) {
      for (const l of links("BOTH", role)) {
        const area = moduleForPath(pathOf(l.href));
        assert.ok(area && can(role, area, "read"), `${role}: ${l.href}`);
        assert.equal(requiresWriteForPath(pathOf(l.href)), false);
        assert.ok(pageExists(l.href), `${l.href} has a page`);
      }
    }
  });

  it("filter each list page on the party (and the advances tab it lives on)", () => {
    const href = Object.fromEntries(links("BOTH", "ADMIN", "Ravi & Sons / Pune").map((l) => [l.key, l.href]));
    assert.equal(href.proformas, "/proforma-invoices?partyId=7");
    assert.equal(href["service-calls"], "/service-calls?partyId=7");
    assert.equal(href["service-contracts"], "/service-calls/contracts?partyId=7");
    assert.equal(href.advances, "/advances?tab=all&partyId=7");
    assert.equal(href.rfqs, "/rfqs?supplierId=7");
    assert.equal(href.tds, "/tds?party=7");
    assert.equal(queryOf(href["vendor-prices"]).get("q"), "Ravi & Sons / Pune", "the name is URL-encoded");
    assert.equal(href["vendor-prices"], "/vendor-prices?q=Ravi%20%26%20Sons%20%2F%20Pune");
    assert.equal(advanceTabOf("CUSTOMER"), "customer");
    assert.equal(advanceTabOf("SUPPLIER"), "supplier");
    assert.equal(links("SUPPLIER", "STAFF").find((l) => l.key === "advances")?.href, "/advances?tab=supplier&partyId=7");
  });

  it("sums amount − adjusted − refunded over open advances, per side the party trades on", () => {
    const rows = [
      { direction: "RECEIVED", amount: "1000.50", adjustedAmount: 300, refundedAmount: "0" },
      { direction: "RECEIVED", amount: 500, adjustedAmount: "500", refundedAmount: 0 }, // nothing left: not counted as open
      { direction: "RECEIVED", amount: { toString: () => "0.1" }, adjustedAmount: 0, refundedAmount: null },
      { direction: "RECEIVED", amount: 0.2, adjustedAmount: null, refundedAmount: undefined },
      { direction: "PAID", amount: 2500, adjustedAmount: 1000, refundedAmount: 250 },
    ];
    const customer = partyAdvanceKpis({ id: 4, type: "CUSTOMER" }, rows);
    assert.deepEqual(customer, [{ key: "advance-received", label: "Advance balance", balance: 700.8, open: 3, href: "/advances?tab=customer&partyId=4" }]);
    const supplier = partyAdvanceKpis({ id: 5, type: "SUPPLIER" }, rows);
    assert.deepEqual(supplier, [{ key: "advance-paid", label: "Advance balance", balance: 1250, open: 1, href: "/advances?tab=supplier&partyId=5" }]);
    const both = partyAdvanceKpis({ id: 6, type: "BOTH" }, rows);
    assert.deepEqual(both.map((k) => [k.label, k.balance]), [["Advance received", 700.8], ["Advance paid", 1250]]);
    assert.deepEqual(partyAdvanceKpis({ id: 6, type: "CUSTOMER" }, []), [{ key: "advance-received", label: "Advance balance", balance: 0, open: 0, href: "/advances?tab=customer&partyId=6" }]);
    // An over-adjusted row never makes the balance negative (advanceBalance clamps at 0).
    assert.equal(partyAdvanceKpis({ id: 1, type: "SUPPLIER" }, [{ direction: "PAID", amount: 100, adjustedAmount: 150, refundedAmount: 0 }])[0].balance, 0);
  });
});

describe("Item 360: stock references and round-2 links (pure)", () => {
  const item = { id: 5, code: "FG/100-A", type: "FINISHED", isActive: true, lotTracked: true, serialTracked: false, shelfLifeDays: null as number | null };

  it("links service-call spares to the call and labels them", () => {
    assert.equal(REF_PATH.SVC, "/service-calls");
    assert.equal(REF_PATH.SVC_RETURN, "/service-calls");
    assert.equal(REF_LABEL.SVC, "Service call spares");
    assert.equal(REF_LABEL.SVC_RETURN, "Service spares returned");
    assert.equal(refLabel("SVC"), "Service call spares");
    assert.equal(refLabel("SOME_NEW_TYPE"), "Some new type", "unknown types are prettified");
    // Round-3 movements keep their acronyms and open their document (refId = document id).
    assert.equal(refLabel("GRN_CANCEL"), "GRN cancelled");
    assert.equal(refLabel("QC_RELEASE_IN"), "QC release in");
    assert.equal(refLabel("TRANSFER_OUT"), "Transfer out");
    assert.equal(stockRefHref("GRN_CANCEL", 4, allowFor("STAFF")), "/grn/4");
    assert.equal(stockRefHref("TRANSFER_IN", 6, allowFor("STAFF")), "/stock-transfers/6");
    assert.equal(stockRefHref("TRANSFER_IN", 6, allowFor("OPERATOR")), null, "operators cannot open stock transfers");
    assert.equal(stockRefHref("STOCK_ENTRY_CANCEL", 2, allowFor("ADMIN")), "/stock-entries/2");
    for (const type of ["GRN_CANCEL", "STOCK_ENTRY_CANCEL", "TRANSFER_OUT", "TRANSFER_IN", "TRANSFER_CANCEL_OUT", "TRANSFER_CANCEL_IN", "QC_RELEASE_OUT", "QC_RELEASE_IN", "QC_REWORK_OUT", "QC_SCRAP_OUT", "PRODUCTION_CANCEL_OUT", "PRODUCTION_CANCEL_IN"]) {
      assert.ok(type in STOCK_REF_TYPES && REF_LABEL[type], `${type} is registered and labelled`);
    }
    assert.equal(stockRefHref("SVC", 12, allowFor("STAFF")), "/service-calls/12");
    assert.equal(stockRefHref("SVC_RETURN", 12, allowFor("OPERATOR")), "/service-calls/12");
    assert.equal(stockRefHref("SVC", 12, (m) => m !== "service-calls"), null, "no link the viewer cannot open");
    assert.equal(stockRefHref("GRN", 3, allowFor("STAFF")), "/grn/3");
    assert.equal(stockRefHref("GRN", null, allowFor("STAFF")), null);
    assert.equal(stockRefHref("ADJUSTMENT", 3, allowFor("ADMIN")), null, "refTypes without a document page");
    for (const [type, p] of Object.entries(REF_PATH)) {
      assert.ok(type in STOCK_REF_TYPES, `${type} is a registered stock refType`);
      assert.ok(moduleForPath(p), `${p} maps to a module`);
      assert.ok(pageExists(`${p}/1`), `${p}/[id] has a page`);
    }
  });

  it("offers an RFQ for active items and the round-2 views by read access", () => {
    assert.deepEqual(itemActionLinks(item, allowFor("STAFF")), [{ key: "rfq", href: "/rfqs/new?itemId=5&qty=1", label: "Request quotation" }]);
    assert.deepEqual(itemActionLinks({ ...item, isActive: false }, allowFor("ADMIN")), [], "the RFQ form lists active items only");
    assert.deepEqual(itemActionLinks(item, allowFor("PROJECT_ENGINEER")), [], "engineers only read RFQs");

    const related = itemRelatedLinks(item, allowFor("STAFF"));
    assert.deepEqual(related.map((l) => l.key), ["routing", "vendor-prices", "trace"]);
    assert.equal(related[0].href, "/routings/5");
    assert.equal(related[1].href, "/vendor-prices?q=FG%2F100-A");
    assert.equal(related[2].href, "/lots/trace?item=FG%2F100-A");
    assert.deepEqual(itemRelatedLinks({ ...item, type: "RAW_MATERIAL", lotTracked: false }, allowFor("STAFF")).map((l) => l.key), ["vendor-prices"],
      "routing is for made items; trace for tracked ones");
    assert.deepEqual(itemRelatedLinks({ ...item, type: "SEMI_FINISHED", lotTracked: false, serialTracked: true }, allowFor("ADMIN")).map((l) => l.key), ["routing", "vendor-prices", "trace"]);
    assert.deepEqual(itemRelatedLinks(item, allowFor("OPERATOR")).map((l) => l.key), ["trace"], "operators read lots, not routing or RFQs");
    assert.deepEqual(itemRelatedLinks(item, allowFor("VENDOR")), []);
    for (const l of [...itemActionLinks(item, allowFor("ADMIN")), ...itemRelatedLinks(item, allowFor("ADMIN"))]) assert.ok(pageExists(l.href), l.href);
  });

  it("counts the routing the link opens: active default-route operations, BOM routes apart", () => {
    // The page passes groupBy(bomId) over active operations only, so archived steps never count.
    assert.equal(routingNote([]), "not set up");
    assert.equal(routingNote([{ bomId: null, count: 1 }]), "1 operation");
    assert.equal(routingNote([{ bomId: null, count: 7 }, { bomId: 7, count: 7 }]), "7 operations · 1 BOM route",
      "a BOM-specific route is an alternative, not 7 more operations");
    assert.equal(routingNote([{ bomId: 3, count: 4 }, { bomId: 9, count: 2 }]), "2 BOM routes");
    assert.equal(routingNote([{ bomId: null, count: 0 }, { bomId: 4, count: 0 }]), "not set up");
  });

  it("shows lot, serial and shelf-life badges that open the tracking settings", () => {
    const tracked = { ...item, serialTracked: true, shelfLifeDays: 180 };
    assert.deepEqual(trackingBadges(tracked, allowFor("STAFF")), [
      { key: "lot", label: "Lot tracked", href: "/lots/settings" },
      { key: "serial", label: "Serial tracked", href: "/lots/settings" },
      { key: "shelf", label: "Shelf life 180 days", href: "/lots/settings" },
    ]);
    assert.equal(trackingBadges({ ...item, shelfLifeDays: 1 }, allowFor("STAFF"))[1].label, "Shelf life 1 day");
    assert.deepEqual(trackingBadges(tracked, allowFor("VENDOR")).map((b) => b.href), [null, null, null], "no link without lots read");
    assert.deepEqual(trackingBadges({ ...item, lotTracked: false }, allowFor("STAFF")), []);
    assert.ok(pageExists("/lots/settings"));
  });

  it("lists the item's and its category's active quality templates, item first", () => {
    const templates = [
      { id: 1, code: "QT-CAT", name: "Flange incoming", stage: "INCOMING", itemId: null, categoryId: 3 },
      { id: 2, code: "QT-ITEM", name: "Body final", stage: "FINAL", itemId: 5, categoryId: null },
      { id: 3, code: "QT-OTHER", name: "Other item", stage: "FINAL", itemId: 9, categoryId: 3 },
      { id: 4, code: "QT-WRONGCAT", name: "Item under another category", stage: "FINAL", itemId: 5, categoryId: 4 },
      { id: 5, code: "QT-BOTH", name: "Item and category", stage: "IN_PROCESS", itemId: 5, categoryId: 3 },
      { id: 6, code: "QT-STAGE", name: "Stage default", stage: "INCOMING", itemId: null, categoryId: null },
    ];
    const admin = qualityTemplateLinks({ id: 5, categoryId: 3 }, templates, allowFor("ADMIN"));
    assert.deepEqual(admin.rows.map((r) => [r.key, r.scope]), [["qt-5", "item"], ["qt-2", "item"], ["qt-1", "category"]]);
    assert.equal(admin.rows[0].href, "/quality-templates/5");
    assert.equal(admin.rows[2].label, "QT-CAT · Flange incoming");
    assert.deepEqual(admin.create, { key: "qt-new", href: "/quality-templates/new?itemId=5", label: "New quality template" });
    assert.equal(qualityTemplateLinks({ id: 5, categoryId: 3 }, templates, allowFor("STAFF")).create, null, "Staff only read templates");
    assert.deepEqual(qualityTemplateLinks({ id: 5, categoryId: null }, templates, allowFor("ADMIN")).rows.map((r) => r.key), ["qt-2"], "no category: only its own");
    assert.ok(pageExists(admin.create!.href) && pageExists(admin.rows[0].href));
  });
});

describe("Item form: lot / serial tracking values (pure)", () => {
  it("carries the tracking fields in empty and stored values", () => {
    const blank = emptyItemValues("RAW_MATERIAL");
    assert.equal(blank.lotTracked, false);
    assert.equal(blank.serialTracked, false);
    assert.equal(blank.shelfLifeDays, "");
    const stored = itemToFormValues({ code: "RM-9", name: "Resin", type: "CONSUMABLE", lotTracked: true, serialTracked: false, shelfLifeDays: 180 });
    assert.equal(stored.lotTracked, true);
    assert.equal(stored.serialTracked, false);
    assert.equal(stored.shelfLifeDays, "180");
    assert.equal(itemToFormValues({ code: "RM-9", name: "Resin", serialTracked: true, shelfLifeDays: null }).shelfLifeDays, "");
    assert.equal(itemToFormValues({ code: "RM-9", name: "Resin", serialTracked: true }).serialTracked, true);
  });

  it("calls the lots API only for a real change and never sends tracking with the item", () => {
    const base = emptyItemValues("RAW_MATERIAL");
    const renamed = { ...base, name: "changed" };
    assert.equal(trackingChanged(base, renamed), false, "other fields are not tracking");
    assert.equal(trackingChanged(base, { ...base, lotTracked: true }), true);
    assert.equal(trackingChanged(base, { ...base, serialTracked: true }), true);
    assert.equal(trackingChanged(base, { ...base, shelfLifeDays: "30" }), true);
    assert.equal(trackingChanged({ ...base, shelfLifeDays: "30" }, { ...base, shelfLifeDays: " 030 " }), false);
    assert.equal(trackingChanged({ ...base, shelfLifeDays: "30" }, base), true, "clearing the shelf life is a change");
    assert.deepEqual(trackingOf({ ...base, lotTracked: true, shelfLifeDays: " 45 " }), { lotTracked: true, serialTracked: false, shelfLifeDays: "45" });
    const sent = withoutTracking({ ...base, name: "Bar", lotTracked: true, serialTracked: true, shelfLifeDays: "10" });
    for (const k of ["lotTracked", "serialTracked", "shelfLifeDays"]) assert.equal(k in sent, false, k);
    assert.equal(sent.name, "Bar");
    assert.equal(sent.qcRequired, false);
  });

  it("mirrors the lots rules client-side and maps API errors to the right field", () => {
    const base = emptyItemValues("RAW_MATERIAL");
    assert.deepEqual(trackingErrors({ ...base, lotTracked: true, shelfLifeDays: "365" }), {});
    assert.deepEqual(trackingErrors(base), {});
    assert.ok(trackingErrors({ ...base, type: "SERVICE", lotTracked: true }).lotTracked);
    assert.ok(trackingErrors({ ...base, type: "SERVICE", serialTracked: true }).serialTracked);
    for (const bad of ["0", "1.5", "abc", "36501", "-3"]) assert.ok(trackingErrors({ ...base, shelfLifeDays: bad }).shelfLifeDays, bad);
    assert.deepEqual(trackingErrors({ ...base, shelfLifeDays: "36500" }), {});
    assert.equal(trackingErrorField("shelfLifeDays: enter whole days between 1 and 36500, or leave it blank"), "shelfLifeDays");
    assert.equal(trackingErrorField("SV-1 is a service item; services cannot be lot or serial tracked"), "lotTracked");
    assert.equal(trackingErrorField("2 lots of SERIAL-PUMP still hold stock; consume, adjust or void them before turning tracking off"), "lotTracked");
    assert.equal(trackingErrorField("3 serial numbers of PUMP-1 are still in stock; turn serial tracking off once they have left"), "serialTracked");
    assert.equal(trackingErrorField("Your role cannot change lot settings"), "lotTracked");
  });
});

describe("Expenses booked to a project at entry", () => {
  let db: TestDb;
  before(async () => { db = await setupPrismaTestDb(); });
  after(async () => { await db.cleanup(); });

  const staff: SessionUser = { id: 11, email: "accounts-staff@test", name: "Accounts Staff", role: "STAFF" };
  const vendor: SessionUser = { id: 12, email: "vendor@test", name: "Vendor User", role: "VENDOR" };

  it("stores an open project, refuses missing or closed ones and keeps the old behaviour without one", async () => {
    const { prisma } = db;
    const { createExpense } = await import("../src/server/api/misc");
    const { projectCosts } = await import("../src/server/api/pm");
    for (const [code, name, type] of [
      ["1005", "Cash", "ASSET"], ["1200", "Bank", "ASSET"], ["1305", "Input GST", "ASSET"],
      ["5100", "Material", "EXPENSE"], ["5400", "Utility", "EXPENSE"], ["5700", "Other expenses", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.user.create({ data: { id: staff.id, email: staff.email, name: staff.name, passwordHash: "x", role: "STAFF" } });
    const project = async (code: string, status: "PLANNING" | "ACTIVE" | "ON_HOLD" | "COMPLETED" | "CANCELLED") =>
      prisma.project.create({ data: { code, name: `${code} skid`, status } });
    const active = await project("PRJ-T-ACT", "ACTIVE");
    const hold = await project("PRJ-T-HOLD", "ON_HOLD");
    const planning = await project("PRJ-T-PLAN", "PLANNING");
    const done = await project("PRJ-T-DONE", "COMPLETED");
    const cancelled = await project("PRJ-T-CAN", "CANCELLED");
    const base = { date: "2026-12-20", category: "Utility", description: "Site generator diesel", amount: 1000, taxAmount: 180, mode: "BANK" };

    // Booked to an active project: stored, journal unchanged (Dr expense + input GST / Cr bank), audited with the project.
    const a = ok(await call(createExpense({ ...base, projectId: active.id }, staff)));
    const expA = await prisma.expense.findUniqueOrThrow({ where: { id: a.id } });
    assert.equal(expA.projectId, active.id);
    const je = await prisma.journalEntry.findFirstOrThrow({ where: { narration: { startsWith: `Expense ${expA.number}` } }, include: { lines: { include: { account: true } } } });
    assert.deepEqual(Object.fromEntries(je.lines.map((l) => [l.account.code, Number(l.debit) - Number(l.credit)])), { "5400": 1000, "1305": 180, "1200": -1180 });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Expense", entityId: expA.id, action: "CREATE" } });
    assert.match(String(log.details), /PRJ-T-ACT/);
    assert.equal(log.userId, staff.id);

    // A string id (EntityForm select) and the other open statuses work too.
    const b = ok(await call(createExpense({ ...base, amount: 250.5, taxAmount: 0, projectId: String(hold.id) }, staff)));
    assert.equal((await prisma.expense.findUniqueOrThrow({ where: { id: b.id } })).projectId, hold.id, "on hold is still open");
    const c = ok(await call(createExpense({ ...base, amount: 99, taxAmount: 0, projectId: ` ${planning.id} ` }, staff)));
    assert.equal((await prisma.expense.findUniqueOrThrow({ where: { id: c.id } })).projectId, planning.id);

    // Without a project (absent, blank or null): exactly as before.
    for (const projectId of [undefined, "", null]) {
      const r = ok(await call(createExpense({ ...base, ...(projectId === undefined ? {} : { projectId }) }, staff)));
      assert.equal((await prisma.expense.findUniqueOrThrow({ where: { id: r.id } })).projectId, null, String(projectId));
    }

    // Refusals leave no expense, journal or number behind.
    const before = { expenses: await prisma.expense.count(), journals: await prisma.journalEntry.count() };
    rejected(await call(createExpense({ ...base, projectId: 999999 }, staff)), 422, /^Project not found$/);
    rejected(await call(createExpense({ ...base, projectId: done.id }, staff)), 422, /^Project PRJ-T-DONE is completed — only open projects take costs$/);
    rejected(await call(createExpense({ ...base, projectId: cancelled.id }, staff)), 422, /^Project PRJ-T-CAN is cancelled — only open projects take costs$/);
    for (const bad of ["abc", -3, 0, 1.5, true, "12x", { id: 1 }]) {
      rejected(await call(createExpense({ ...base, projectId: bad }, staff)), 422, /^Invalid project$/);
    }
    rejected(await call(createExpense({ ...base, projectId: active.id }, vendor)), 403, /can't see projects/);
    assert.deepEqual({ expenses: await prisma.expense.count(), journals: await prisma.journalEntry.count() }, before);
    const next = ok(await call(createExpense({ ...base }, staff)));
    const numbers = (await prisma.expense.findMany({ orderBy: { id: "asc" }, select: { number: true } })).map((e) => Number(e.number.slice(-5)));
    assert.deepEqual(numbers, numbers.map((_, i) => numbers[0] + i), "refused bookings consumed no expense number");
    assert.ok(next.id);

    // The project's "other" actual cost counts the amount before input GST.
    const costs = await projectCosts([active, hold, done].map((p) => ({ id: p.id, code: p.code })), prisma);
    assert.equal(costs.actuals.get(active.id)?.other, 1000);
    assert.equal(costs.actuals.get(hold.id)?.other, 250.5);
    assert.equal(costs.actuals.get(done.id)?.other, 0);
  });
});
