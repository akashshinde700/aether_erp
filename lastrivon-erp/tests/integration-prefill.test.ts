import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { can } from "../src/lib/permissions";
import { challanQtyOut, partyCreateLinks, partyCrmLinks, type Allow } from "../src/components/party/party360Data";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Party 360 / CRM deal → new-document prefill (?partyId=, ?dealId=, ?itemId=), the deal-link step
// of /quotations/new and the Party 360 delivery-challan section.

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

const allowFor = (role: string): Allow => (module, action = "read") => can(role, module, action);

let db: TestDb;
// Loaded after the test DB is set up: these modules reach @/lib/db, which must bind to the test database.
let prefill: typeof import("../src/components/party/prefill");

before(async () => {
  db = await setupPrismaTestDb();
  prefill = await import("../src/components/party/prefill");
});
after(async () => {
  await db?.cleanup();
});

describe("prefill rules (pure)", () => {
  it("ids follow posInt and take the first of repeated params", () => {
    const { paramId } = prefill;
    assert.equal(paramId("12"), 12);
    assert.equal(paramId(["7", "8"]), 7);
    for (const bad of [undefined, null, "", "0", "-4", "2.5", "abc", "12abc", []]) assert.equal(paramId(bad as never), null, String(bad));
  });

  it("a party prefills only when it exists, is active and has a type the form accepts", () => {
    const { pickPrefillParty, partyFitsPrefill } = prefill;
    const parties = [
      { id: 1, type: "CUSTOMER", isActive: true }, { id: 2, type: "SUPPLIER", isActive: true },
      { id: 3, type: "BOTH", isActive: true }, { id: 4, type: "CUSTOMER", isActive: false },
    ];
    const pick = (raw: string, role: "customer" | "supplier" | "any") => pickPrefillParty(raw, parties, role)?.id ?? null;
    // quotations / sales orders / invoices / receipts
    assert.equal(pick("1", "customer"), 1);
    assert.equal(pick("3", "customer"), 3, "BOTH is a customer too");
    assert.equal(pick("2", "customer"), null, "a supplier is not offered on sales documents");
    assert.equal(pick("4", "customer"), null, "inactive parties are ignored");
    assert.equal(pick("99", "customer"), null, "unknown id");
    assert.equal(pick("x", "customer"), null, "not an id");
    // purchase orders / vendor bills
    assert.equal(pick("2", "supplier"), 2);
    assert.equal(pick("3", "supplier"), 3);
    assert.equal(pick("1", "supplier"), null);
    // CRM tasks: any active party
    assert.equal(pick("2", "any"), 2);
    assert.equal(pick("4", "any"), null);
    assert.equal(partyFitsPrefill(null, "any"), false);
    // The type rule holds even if a form's list were broader than its role.
    assert.equal(pickPrefillParty("2", [{ id: 2, type: "SUPPLIER", isActive: true }], "customer"), null);
  });

  it("a receipt opens on the prefilled customer: its open invoices go first, the order is kept", () => {
    const { invoicesForPartyFirst } = prefill;
    const inv = [{ id: 1, partyId: 5 }, { id: 2, partyId: 6 }, { id: 3, partyId: 5 }, { id: 4, partyId: 6 }, { id: 5, partyId: 7 }];
    assert.deepEqual(invoicesForPartyFirst(inv, 6).map((i) => i.id), [2, 4, 1, 3, 5]);
    assert.deepEqual(invoicesForPartyFirst(inv, null).map((i) => i.id), [1, 2, 3, 4, 5]);
    // A customer with nothing open: the first invoice belongs to someone else (the page shows "nothing to receive").
    assert.notEqual(invoicesForPartyFirst(inv, 9)[0].partyId, 9);
  });

  it("the CRM customer picker keeps a supplier or inactive link visible, without duplicates", () => {
    const { withPartyOption } = prefill;
    const customers = [{ value: "1", label: "Acme Castings", sub: "C-0001" }];
    assert.equal(withPartyOption(customers, { id: 1, name: "Acme Castings", code: "C-0001", type: "CUSTOMER" }).length, 1);
    assert.deepEqual(withPartyOption(customers, { id: 2, name: "Ravi Job Works", code: "S-0002", type: "SUPPLIER", city: "Pune" }).at(-1),
      { value: "2", label: "Ravi Job Works", sub: "S-0002 · supplier · Pune" });
    assert.equal(withPartyOption(customers, { id: 3, name: "Old Buyer", code: "C-0003", type: "CUSTOMER", isActive: false }).at(-1)?.sub, "C-0003 · inactive");
    assert.equal(withPartyOption(customers, null).length, 1);
  });

  it("'Quote this item' starts one line with an active item, its name and sale rate", () => {
    const { prefillItemLine } = prefill;
    const items = [
      { id: 5, name: "Ball valve DN40", isActive: true, saleRate: 1850 },
      { id: 6, name: "Old valve", isActive: false, saleRate: 900 },
      { id: 7, name: "Service visit", isActive: true, saleRate: null },
    ];
    assert.deepEqual(prefillItemLine("5", items), { itemId: 5, description: "Ball valve DN40", qty: "", rate: 1850 });
    assert.equal(prefillItemLine("6", items), null, "inactive item");
    assert.equal(prefillItemLine("8", items), null, "unknown item");
    assert.equal(prefillItemLine("7", items)?.rate, 0);
  });

  it("a deal decides the quotation's customer and whether the quotation is linked", () => {
    const { planDealQuotation } = prefill;
    const owner = { id: 100, role: "STAFF" };
    const deal = {
      id: 10, number: "DEAL-26-00010", name: "Ball valves for the refinery", stage: "QUALIFIED",
      partyId: 1, ownerId: 100, createdById: 100, quotationId: null,
      party: { id: 1, name: "Acme Castings", type: "CUSTOMER", isActive: true }, quotation: null,
    };
    const yes = { canWriteCrm: true };

    assert.deepEqual(planDealQuotation(deal, owner, yes), { partyId: 1, link: true, movesToProposal: true, notes: [] });
    assert.equal(planDealQuotation(deal, owner, { ...yes, fallbackPartyId: 3 }).partyId, 1, "the deal's customer wins over ?partyId=");
    assert.equal(planDealQuotation({ ...deal, stage: "NEGOTIATION" }, owner, yes).movesToProposal, false, "later stages stay");
    assert.equal(planDealQuotation({ ...deal, stage: "PROPOSAL" }, owner, yes).movesToProposal, false);

    // Who may link: the same rule as PUT /api/deals/:id (owner, creator, manager; unowned = anyone in CRM).
    const other = planDealQuotation(deal, { id: 200, role: "STAFF" }, yes);
    assert.equal(other.link, false);
    assert.equal(other.partyId, 1, "the customer is still preselected");
    assert.match(other.notes.join(" "), /will not be linked/);
    assert.equal(planDealQuotation(deal, { id: 300, role: "MANAGER" }, yes).link, true);
    assert.equal(planDealQuotation({ ...deal, ownerId: null, createdById: null }, { id: 200, role: "STAFF" }, yes).link, true);
    assert.equal(planDealQuotation(deal, owner, { canWriteCrm: false }).link, false);

    // Closed deals keep their quotation.
    const won = planDealQuotation({ ...deal, stage: "WON" }, owner, yes);
    assert.equal(won.link, false);
    assert.match(won.notes.join(" "), /won/);
    assert.equal(planDealQuotation({ ...deal, stage: "LOST_TO_COMPETITION" }, owner, yes).link, false);

    // A revised quotation replaces the linked one (said up front).
    const revised = planDealQuotation({ ...deal, quotationId: 4, quotation: { id: 4, number: "QTN-26-00004" } }, owner, yes);
    assert.equal(revised.link, true);
    assert.match(revised.notes.join(" "), /replaces QTN-26-00004/);

    // An inactive customer is not preselected (the reason is shown); the API still links a quotation
    // the user makes for it, so the link stays planned.
    const inactive = planDealQuotation({ ...deal, party: { ...deal.party, isActive: false } }, owner, yes);
    assert.equal(inactive.partyId, null);
    assert.equal(inactive.link, true);
    assert.match(inactive.notes.join(" "), /inactive/);
    // A supplier on the deal can never be quoted, and the deal API only links its own party's
    // quotation: no prefill, no link (a plain quotation), one note that says both.
    const supplierDeal = planDealQuotation({ ...deal, party: { ...deal.party, type: "SUPPLIER" } }, owner, { ...yes, fallbackPartyId: 3 });
    assert.deepEqual([supplierDeal.partyId, supplierDeal.link, supplierDeal.movesToProposal], [null, false, false]);
    assert.equal(supplierDeal.notes.length, 1, supplierDeal.notes.join(" | "));
    assert.match(supplierDeal.notes[0], /supplier, not a customer.*will not be linked/);
    // Without CRM write the reason names the role, not the deal's owner.
    assert.match(planDealQuotation(deal, owner, { canWriteCrm: false }).notes.join(" "), /Your role cannot change CRM deals/);

    // A lead-only deal (no customer yet) keeps a valid ?partyId=.
    const leadOnly = { ...deal, partyId: null, party: null };
    assert.equal(planDealQuotation(leadOnly, owner, { ...yes, fallbackPartyId: 3 }).partyId, 3);
    assert.equal(planDealQuotation(leadOnly, owner, yes).partyId, null);
  });

  it("the link step re-checks the deal: open, editable, and the quotation of the deal's own customer", () => {
    const { dealLinkBlocker } = prefill;
    const owner = { id: 100, role: "STAFF" };
    const deal = { stage: "QUALIFIED", partyId: 1, ownerId: 100, createdById: 100, party: { name: "Acme Castings", type: "CUSTOMER" } };
    const yes = { canWriteCrm: true };
    assert.equal(dealLinkBlocker(deal, owner, yes), null);
    assert.equal(dealLinkBlocker(deal, owner, { ...yes, quotationPartyId: 1 }), null);
    assert.match(String(dealLinkBlocker(deal, owner, { ...yes, quotationPartyId: 2 })), /different customer than the deal \(Acme Castings\)/);
    assert.equal(dealLinkBlocker({ ...deal, partyId: null, party: null }, owner, { ...yes, quotationPartyId: 2 }), null, "a lead-only deal takes any customer's quotation");
    assert.match(String(dealLinkBlocker({ ...deal, stage: "LOST" }, owner, { ...yes, quotationPartyId: 1 })), /deal is lost/);
    assert.match(String(dealLinkBlocker(deal, { id: 200, role: "STAFF" }, yes)), /owner, its creator or a manager/);
    assert.equal(dealLinkBlocker(deal, { id: 200, role: "MANAGER" }, yes), null);
    assert.match(String(dealLinkBlocker({ ...deal, party: { name: "Ravi Job Works", type: "SUPPLIER" } }, owner, yes)), /Ravi Job Works is a supplier/);
  });
});

describe("Party 360 rules (pure)", () => {
  it("create shortcuts follow the party type, the viewer's permissions and the party status", () => {
    const keys = (type: string, role: string, isActive = true) => partyCreateLinks({ id: 7, type, isActive }, allowFor(role)).map((l) => l.key);
    assert.deepEqual(keys("CUSTOMER", "STAFF"), ["quotation", "sales-order", "invoice", "receipt", "delivery-challan"]);
    assert.deepEqual(keys("SUPPLIER", "STAFF"), ["purchase-order", "vendor-bill", "delivery-challan"]);
    assert.deepEqual(keys("BOTH", "ADMIN"), ["quotation", "sales-order", "invoice", "receipt", "purchase-order", "vendor-bill", "delivery-challan"]);
    assert.deepEqual(keys("CUSTOMER", "STAFF", false), [], "an inactive party gets no new documents (the forms ignore it)");
    assert.deepEqual(keys("BOTH", "PROJECT_ENGINEER"), ["quotation"], "read-only modules give no shortcut");
    assert.deepEqual(keys("SUPPLIER", "DEPARTMENT_HEAD"), []);

    const links = partyCreateLinks({ id: 7, type: "SUPPLIER", isActive: true }, allowFor("STAFF"));
    const dc = links.find((l) => l.key === "delivery-challan")!;
    assert.equal(dc.href, "/delivery-challans/new?partyId=7");
    assert.equal(dc.name, "New delivery challan");
    assert.equal(links.find((l) => l.key === "purchase-order")?.primary, true, "a pure supplier's main action is the PO");
    assert.equal(partyCreateLinks({ id: 7, type: "BOTH", isActive: true }, allowFor("STAFF")).find((l) => l.key === "purchase-order")?.primary, false);
    for (const l of partyCreateLinks({ id: 7, type: "BOTH", isActive: true }, allowFor("ADMIN"))) assert.match(l.href, /\?partyId=7$/, l.key);
  });

  it("the delivery-challan section and shortcut use the delivery-challans permissions", () => {
    assert.equal(can("DEPARTMENT_HEAD", "delivery-challans", "read"), true, "department heads see the section");
    assert.equal(can("DEPARTMENT_HEAD", "delivery-challans", "write"), false, "…but get no shortcut");
    assert.equal(can("OPERATOR", "delivery-challans", "read"), false);
    assert.equal(can("STAFF", "delivery-challans", "write"), true);
  });

  it("CRM shortcuts need CRM write and an active party; deals are for customers only", () => {
    const keys = (type: string, role: string, isActive = true) => partyCrmLinks({ id: 3, type, isActive }, allowFor(role)).map((l) => l.key);
    assert.deepEqual(keys("CUSTOMER", "STAFF"), ["deal", "task"]);
    assert.deepEqual(keys("BOTH", "STAFF"), ["deal", "task"]);
    assert.deepEqual(keys("SUPPLIER", "STAFF"), ["task"]);
    assert.deepEqual(keys("CUSTOMER", "STAFF", false), []);
    assert.deepEqual(keys("CUSTOMER", "PROJECT_ENGINEER"), []);
    assert.equal(partyCrmLinks({ id: 3, type: "SUPPLIER", isActive: true }, allowFor("STAFF"))[0].href, "/crm/tasks/new?partyId=3");
  });

  it("challan quantities: what was sent and what is still with the party", () => {
    const lines = [{ qty: "10", returnedQty: "4" }, { qty: 2.5, returnedQty: 0 }];
    assert.deepEqual(challanQtyOut({ challanType: "RETURNABLE", status: "ISSUED", lines }), { planned: 12.5, sent: 12.5, stillOut: 8.5 });
    assert.deepEqual(challanQtyOut({ challanType: "RETURNABLE", status: "PARTIALLY_RETURNED", lines }), { planned: 12.5, sent: 12.5, stillOut: 8.5 });
    assert.deepEqual(challanQtyOut({ challanType: "RETURNABLE", status: "RETURNED", lines }), { planned: 12.5, sent: 12.5, stillOut: 0 });
    assert.deepEqual(challanQtyOut({ challanType: "RETURNABLE", status: "CLOSED", lines }), { planned: 12.5, sent: 12.5, stillOut: 0 }, "closed: the rest was written off");
    assert.deepEqual(challanQtyOut({ challanType: "NON_RETURNABLE", status: "ISSUED", lines }), { planned: 12.5, sent: 12.5, stillOut: 0 });
    assert.deepEqual(challanQtyOut({ challanType: "NON_RETURNABLE", status: "INVOICED", lines }), { planned: 12.5, sent: 12.5, stillOut: 0 });
    // Nothing is out for a draft (not issued) or a cancelled challan (its stock-out was reversed).
    assert.deepEqual(challanQtyOut({ challanType: "RETURNABLE", status: "DRAFT", lines }), { planned: 12.5, sent: 0, stillOut: 0 });
    assert.deepEqual(challanQtyOut({ challanType: "RETURNABLE", status: "CANCELLED", lines: [{ qty: 3, returnedQty: 0 }] }), { planned: 3, sent: 0, stillOut: 0 });
    assert.equal(challanQtyOut({ challanType: "RETURNABLE", status: "ISSUED", lines: [{ qty: 0.1, returnedQty: 0.2 }, { qty: 0.2, returnedQty: 0 }] }).stillOut, 0.2);
  });

  it("every Party 360 shortcut opens a page that reads ?partyId=", () => {
    const all = [
      ...partyCreateLinks({ id: 1, type: "BOTH", isActive: true }, allowFor("ADMIN")),
      ...partyCrmLinks({ id: 1, type: "BOTH", isActive: true }, allowFor("ADMIN")),
    ];
    assert.equal(all.length, 9);
    for (const link of all) {
      const route = link.href.split("?")[0];
      const file = path.join(process.cwd(), "src", "app", "(dashboard)", ...route.split("/").filter(Boolean), "page.tsx");
      assert.ok(fs.existsSync(file), `${route} has a page`);
      assert.match(fs.readFileSync(file, "utf8"), /sp\.partyId/, `${route} reads ?partyId=`);
    }
  });
});

describe("prefill against the database", () => {
  it("loads parties and deals with the same rules", async () => {
    const { prisma } = db;
    const { loadPrefillParty, loadPrefillDeal } = prefill;
    const cust = await prisma.party.create({ data: { code: "PF-C1", name: "Prefill Customer", type: "CUSTOMER", stateCode: 27 } });
    const off = await prisma.party.create({ data: { code: "PF-C2", name: "Dormant Customer", type: "CUSTOMER", isActive: false } });
    const sup = await prisma.party.create({ data: { code: "PF-S1", name: "Prefill Supplier", type: "SUPPLIER", city: "Nashik" } });

    assert.equal((await loadPrefillParty(prisma, String(cust.id), "customer"))?.name, "Prefill Customer");
    assert.equal(await loadPrefillParty(prisma, String(off.id), "customer"), null);
    assert.equal(await loadPrefillParty(prisma, String(sup.id), "customer"), null);
    assert.equal((await loadPrefillParty(prisma, String(sup.id), "any"))?.city, "Nashik");
    assert.equal(await loadPrefillParty(prisma, "999999", "any"), null);
    assert.equal(await loadPrefillParty(prisma, "abc", "any"), null);

    const deal = await prisma.deal.create({ data: { number: "DEAL-PF-1", name: "Prefill deal", partyId: cust.id, stage: "NEEDS_ANALYSIS" } });
    const loaded = await loadPrefillDeal(prisma, [String(deal.id)]);
    assert.equal(loaded?.party?.name, "Prefill Customer");
    assert.equal(loaded?.party?.isActive, true);
    assert.equal(loaded?.quotation, null);
    assert.equal(await loadPrefillDeal(prisma, "999999"), null);
    assert.equal(await loadPrefillDeal(prisma, undefined), null);
  });

  it("deal link step: a fresh quotation links through PUT /deals/:id, moves the deal to Proposal; refusals keep the quotation", async () => {
    const { prisma } = db;
    const { createDoc } = await import("../src/server/api/documents");
    const { updateCrm } = await import("../src/server/api/crm");
    const { createdRecentlyBy, loadPrefillDeal, planDealQuotation } = prefill;
    const mk = async (email: string, role: "MANAGER" | "STAFF"): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], role, passwordHash: "x" } });
      return { id: u.id, email: u.email, name: u.name, role };
    };
    const owner = await mk("deal-owner@prefill.test", "STAFF");
    const colleague = await mk("colleague@prefill.test", "STAFF");
    const buyer = await prisma.party.create({ data: { code: "PF-C3", name: "Valve Buyer", type: "CUSTOMER", stateCode: 27 } });
    const otherBuyer = await prisma.party.create({ data: { code: "PF-C4", name: "Other Buyer", type: "CUSTOMER", stateCode: 24 } });
    const deal = await prisma.deal.create({
      data: { number: "DEAL-PF-2", name: "Valves for the dairy", partyId: buyer.id, stage: "QUALIFIED", ownerId: owner.id, createdById: owner.id },
    });

    // What /quotations/new?dealId= decides for the owner: preselect the buyer and link after saving.
    const plan = planDealQuotation((await loadPrefillDeal(prisma, String(deal.id)))!, owner, { canWriteCrm: can(owner.role, "crm", "write") });
    assert.deepEqual([plan.partyId, plan.link, plan.movesToProposal], [buyer.id, true, true]);

    // DocForm posts the quotation (payload unchanged) …
    const q = ok(await call(createDoc("quotations", { partyId: buyer.id, date: "2026-12-20", lines: [{ description: "Ball valve DN50", qty: 4, rate: 2100 }] }, owner)));
    // … and lands on the link step, which runs on its own only for the user who just saved it.
    assert.equal(await createdRecentlyBy(prisma, "Quotation", q.id, owner.email), true);
    assert.equal(await createdRecentlyBy(prisma, "Quotation", q.id, colleague.email), false, "someone else's quotation");
    assert.equal(await createdRecentlyBy(prisma, "Quotation", q.id, owner.email, undefined, Date.now() + 16 * 60_000), false, "an old link-step URL");

    // A colleague who may not edit the deal is refused; the quotation stays.
    const denied = await call(updateCrm("deals", String(deal.id), { quotationId: q.id }, colleague));
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.ok(denied.body.error);

    // A quotation of another customer cannot be linked.
    const foreign = ok(await call(createDoc("quotations", { partyId: otherBuyer.id, date: "2026-12-20", lines: [{ description: "Gate valve", qty: 1, rate: 500 }] }, owner)));
    const wrong = await call(updateCrm("deals", String(deal.id), { quotationId: foreign.id }, owner));
    assert.equal(wrong.status, 422);
    assert.match(String(wrong.body.error), /different customer/);

    // The link step's PUT body: { quotationId } links the quotation and moves the deal to Proposal.
    ok(await call(updateCrm("deals", String(deal.id), { quotationId: q.id }, owner)));
    const linked = await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
    assert.equal(linked.quotationId, q.id);
    assert.equal(linked.stage, "PROPOSAL");
    assert.equal(await prisma.quotation.count({ where: { id: { in: [q.id, foreign.id] } } }), 2, "refused links keep both quotations");
    const notes = await prisma.crmActivity.findMany({ where: { dealId: deal.id }, select: { subject: true } });
    assert.ok(notes.some((n) => /Quotation QTN-.* linked/.test(n.subject)), JSON.stringify(notes));

    // Reloaded, the deal now plans a replacement (a revised quotation) and no further stage move.
    const again = planDealQuotation((await loadPrefillDeal(prisma, String(deal.id)))!, owner, { canWriteCrm: true });
    assert.equal(again.movesToProposal, false);
    assert.match(again.notes.join(" "), /replaces QTN-/);
  });

  it("the link step page decides from the database: link, explain, open the deal, or just open the quotation", async () => {
    const { prisma } = db;
    const { createDoc } = await import("../src/server/api/documents");
    const { updateCrm } = await import("../src/server/api/crm");
    const { resolveDealLinkStep } = prefill;
    const mk = async (email: string, role: "MANAGER" | "STAFF"): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], role, passwordHash: "x" } });
      return { id: u.id, email: u.email, name: u.name, role };
    };
    const owner = await mk("step-owner@prefill.test", "STAFF");
    const other = await mk("step-other@prefill.test", "STAFF");
    const buyer = await prisma.party.create({ data: { code: "PF-C5", name: "Pump Buyer", type: "CUSTOMER", stateCode: 27 } });
    const rival = await prisma.party.create({ data: { code: "PF-C6", name: "Rival Buyer", type: "CUSTOMER", stateCode: 27 } });
    const deal = await prisma.deal.create({
      data: { number: "DEAL-PF-3", name: "Pumps for the plant", partyId: buyer.id, stage: "NEEDS_ANALYSIS", ownerId: owner.id, createdById: owner.id },
    });
    const quote = async (user: SessionUser, partyId: number) =>
      Number(ok(await call(createDoc("quotations", { partyId, date: "2026-12-21", lines: [{ description: "Centrifugal pump", qty: 2, rate: 18000 }] }, user))).id);
    const crm = { canReadCrm: true, canWriteCrm: true };
    const step = (user: SessionUser, dealId: unknown, quotationId: unknown, opts: { canReadCrm: boolean; canWriteCrm: boolean; now?: number } = crm) =>
      resolveDealLinkStep(prisma, user, { dealId: String(dealId), quotationId: String(quotationId) }, opts);

    const q = await quote(owner, buyer.id);
    assert.deepEqual(await step(owner, deal.id, q), {
      kind: "link", dealId: deal.id, dealLabel: "DEAL-PF-3 — Pumps for the plant", quotation: { id: q, number: (await prisma.quotation.findUniqueOrThrow({ where: { id: q } })).number }, reason: null,
    });
    // Bad or unknown ids are a 404; a stale URL, no CRM access or a missing deal only open the quotation.
    assert.deepEqual(await step(owner, "abc", q), { kind: "notFound" });
    assert.deepEqual(await step(owner, deal.id, 999999), { kind: "notFound" });
    assert.deepEqual(await step(owner, deal.id, q, { ...crm, now: Date.now() + 16 * 60_000 }), { kind: "redirect", to: `/quotations/${q}` });
    assert.deepEqual(await step(owner, deal.id, q, { canReadCrm: false, canWriteCrm: false }), { kind: "redirect", to: `/quotations/${q}` });
    assert.deepEqual(await step(owner, 999999, q), { kind: "redirect", to: `/quotations/${q}` });
    assert.deepEqual(await step(other, deal.id, q), { kind: "redirect", to: `/quotations/${q}` }, "someone else's quotation never links");

    // Another customer chosen in the form: explained, no PUT that would fail.
    const foreign = await quote(owner, rival.id);
    const mismatch = await step(owner, deal.id, foreign);
    assert.equal(mismatch.kind, "blocked");
    assert.match(String(mismatch.kind === "blocked" && mismatch.reason), /different customer than the deal \(Pump Buyer\)/);
    // A colleague who may not change the deal saved a quotation for it: explained as well.
    const colleagues = await quote(other, buyer.id);
    const denied = await step(other, deal.id, colleagues);
    assert.equal(denied.kind, "blocked");
    assert.match(String(denied.kind === "blocked" && denied.reason), /owner, its creator or a manager/);

    // The link itself (what the client step sends), then the same URL just opens the deal.
    ok(await call(updateCrm("deals", String(deal.id), { quotationId: q }, owner)));
    assert.deepEqual(await step(owner, deal.id, q), { kind: "redirect", to: `/crm/deals/${deal.id}` });
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } })).stage, "PROPOSAL");

    // Won while the form was open: a newer quotation does not replace the won deal's quotation.
    await prisma.deal.update({ where: { id: deal.id }, data: { stage: "WON", closedAt: new Date() } });
    const late = await quote(owner, buyer.id);
    const won = await step(owner, deal.id, late);
    assert.equal(won.kind, "blocked");
    assert.match(String(won.kind === "blocked" && won.reason), /deal is won/);
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } })).quotationId, q);
  });
});
