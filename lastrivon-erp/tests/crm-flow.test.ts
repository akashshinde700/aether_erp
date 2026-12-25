import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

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
function rejected(result: CallResult, status: number, pattern?: RegExp): Json {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
  return result.body;
}

async function makeUsers(prisma: PrismaClient) {
  const mk = async (email: string, name: string, role: "ADMIN" | "MANAGER" | "STAFF"): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name, role, passwordHash: "x" }, select: { id: true, email: true, name: true, role: true } });
    return { id: u.id, email: u.email, name: u.name, role: u.role };
  };
  return {
    admin: await mk("admin@shreeforge.example.com", "CRM Admin", "ADMIN"),
    manager: await mk("manager@shreeforge.example.com", "CRM Manager", "MANAGER"),
    staffA: await mk("staff@shreeforge.example.com", "Asha Staff", "STAFF"),
    staffB: await mk("staff.b@test", "Bala Staff", "STAFF"),
  };
}

it("CRM API: lead rules, duplicates, ownership, conversion, deal stages, tasks and activities", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createCrm, updateCrm, crmAction, markDealsWonForQuotation, deleteCrmTask, deleteCrmActivity } = await import("../src/server/api/crm");
    const { crmExt } = await import("../src/server/api/ext/crm");
    const { admin, manager, staffA, staffB } = await makeUsers(prisma);
    const existing = await prisma.party.create({
      data: { code: "C-0001", name: "Existing Forge Pvt Ltd", type: "CUSTOMER", mobile: "9811100011", email: "buy@existingforge.example.com" },
    });
    await prisma.party.create({ data: { code: "S-0001", name: "Steel Supplier", type: "SUPPLIER" } });

    // ── Lead validation ──────────────────────────────────────────────────────
    rejected(await call(createCrm("leads", { name: "No Contact", company: "Nowhere Ltd" }, staffA)), 422, /phone number or an email/);
    rejected(await call(createCrm("leads", { name: "Bad Phone", phone: "12345" }, staffA)), 422, /Phone/);
    rejected(await call(createCrm("leads", { name: "Bad Mail", email: "not-an-email" }, staffA)), 422, /email/);
    rejected(await call(createCrm("leads", { name: "", phone: "9822012345" }, staffA)), 422);
    rejected(await call(createCrm("leads", { name: "Starts Converted", phone: "9822012399", status: "CONVERTED" }, staffA)), 422);
    rejected(await call(createCrm("leads", { name: "Lost No Reason", phone: "9822012398", status: "LOST" }, staffA)), 422, /reason/);

    const lead1 = ok(await call(createCrm("leads", {
      name: "Pradeep Kulkarni", company: "Kolhapur Pumps", phone: "+91 98220 12345", email: "Pradeep@KolhapurPumps.example.com",
      source: "EXHIBITION", value: "450000", requirement: "200 flanges per month",
    }, staffA)));
    const l1 = await prisma.lead.findUniqueOrThrow({ where: { id: lead1.id } });
    assert.equal(l1.ownerId, staffA.id, "owner defaults to the creator");
    assert.equal(l1.email, "pradeep@kolhapurpumps.example.com", "email stored lower-case");
    assert.equal(l1.status, "NOT_CONTACTED");

    // ── Duplicate open lead (normalised phone / case-insensitive email) → 409 naming the lead ──
    const dupPhone = rejected(await call(createCrm("leads", { name: "Someone Else", phone: "098220-12345" }, staffB)), 409, /Pradeep Kulkarni/);
    assert.equal(dupPhone.duplicate.id, lead1.id);
    assert.equal(dupPhone.duplicate.matchedOn, "phone");
    const dupMail = rejected(await call(createCrm("leads", { name: "Mail Twin", email: "PRADEEP@kolhapurpumps.example.com" }, staffB)), 409);
    assert.equal(dupMail.duplicate.matchedOn, "email");
    const forced = ok(await call(createCrm("leads", { name: "Shared Landline", phone: "9822012345", allowDuplicate: true }, staffB)));
    assert.ok(forced.id, "allowDuplicate creates a separate lead");
    // A lost lead no longer blocks a new enquiry with the same number.
    const lostLead = ok(await call(createCrm("leads", { name: "Old Lost", phone: "9900011122", status: "LOST", lostReason: "Price" }, staffA)));
    ok(await call(createCrm("leads", { name: "Came Back", phone: "9900011122" }, staffA)));
    // Editing a lead into another lead's number is refused as well.
    const other = ok(await call(createCrm("leads", { name: "Other Lead", email: "other@example.com" }, staffB)));
    rejected(await call(updateCrm("leads", String(other.id), { phone: "9822012345" }, staffB)), 409);
    // crm-duplicates finds open leads, customers and contacts by phone / email.
    const dupReq = new NextRequest("http://localhost/api/crm-duplicates?phone=%2B91%2098111%2000011&email=pradeep%40kolhapurpumps.example.com");
    const matches = ok(await call(crmExt.get!(dupReq, ["crm-duplicates"], staffA)));
    assert.ok(matches.leads.some((l: Json) => l.id === lead1.id), "lead matched by email");
    assert.ok(matches.parties.some((p: Json) => p.id === existing.id), "customer matched by mobile");
    assert.deepEqual(crmExt.permission!("GET", ["crm-duplicates"]), { kind: "module", module: "crm", action: "read" });
    assert.deepEqual(crmExt.permission!("DELETE", ["crm-tasks", "5"]), { kind: "module", module: "crm", action: "write" });
    assert.equal(crmExt.permission!("GET", ["crm-tasks"]), undefined, "core routes stay with rbac.ts");

    // ── Ownership: another staff member can't change the lead; a manager can ──
    rejected(await call(updateCrm("leads", String(lead1.id), { company: "Hijacked" }, staffB)), 403);
    rejected(await call(crmAction("leads", lead1.id, "status", { status: "CONTACTED" }, staffB)), 403);
    ok(await call(updateCrm("leads", String(lead1.id), { rating: "HOT" }, manager)));
    rejected(await call(updateCrm("leads", String(lead1.id), { phone: "", email: "" }, staffA)), 422, /phone number or an email/);

    // ── Status rules ──
    rejected(await call(crmAction("leads", lead1.id, "status", { status: "LOST" }, staffA)), 422, /reason/);
    rejected(await call(crmAction("leads", lead1.id, "status", { status: "CONTACT_IN_FUTURE" }, staffA)), 422);
    rejected(await call(crmAction("leads", lead1.id, "status", { status: "CONVERTED" }, staffA)), 422);
    ok(await call(crmAction("leads", lead1.id, "status", { status: "QUALIFIED" }, staffA)));
    const statusNote = await prisma.crmActivity.findFirst({ where: { leadId: lead1.id, type: "NOTE" }, orderBy: { id: "desc" } });
    assert.equal(statusNote?.subject, "Status: Not Contacted → Qualified");

    // ── Activities: a logged call marks the lead contacted; a follow-up date is kept ──
    const fresh = ok(await call(createCrm("leads", { name: "Call Me", phone: "9877700011" }, staffA)));
    const act = ok(await call(createCrm("crm-activities", { leadId: fresh.id, type: "CALL", subject: "First call", followUpAt: "2027-01-05" }, staffA)));
    const touched = await prisma.lead.findUniqueOrThrow({ where: { id: fresh.id } });
    assert.equal(touched.status, "CONTACTED");
    assert.ok(touched.lastContactedAt, "lastContactedAt set by the call");
    assert.equal(touched.nextFollowUpAt?.toISOString().slice(0, 10), "2027-01-05");
    rejected(await call(deleteCrmActivity(act.id, staffB)), 403);
    ok(await call(deleteCrmActivity(act.id, staffA)));

    // ── Conversion: new customer gets the next C-NNNN code, a contact and a deal ──
    const task = ok(await call(createCrm("crm-tasks", { subject: "Send catalogue", leadId: lead1.id, dueDate: "2027-01-02" }, staffA)));
    const conv = ok(await call(crmAction("leads", lead1.id, "convert", { createParty: true, dealName: "Kolhapur Pumps — flanges", value: 450000 }, staffA)));
    assert.equal(conv.partyCode, "C-0002", "next customer code after C-0001 (nextPartyCode)");
    assert.match(conv.dealNumber, /^DEAL-\d{2}-00001$/);
    const newParty = await prisma.party.findUniqueOrThrow({ where: { id: conv.partyId } });
    assert.equal(newParty.name, "Kolhapur Pumps");
    assert.equal(newParty.type, "CUSTOMER");
    const contact = await prisma.contact.findUniqueOrThrow({ where: { id: conv.contactId } });
    assert.equal(contact.partyId, conv.partyId);
    assert.equal(contact.isPrimary, true);
    const converted = await prisma.lead.findUniqueOrThrow({ where: { id: lead1.id } });
    assert.equal(converted.status, "CONVERTED");
    assert.equal(converted.partyId, conv.partyId);
    const movedTask = await prisma.crmTask.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(movedTask.dealId, conv.dealId, "lead tasks follow the deal");
    rejected(await call(crmAction("leads", lead1.id, "convert", { createParty: true }, staffA)), 409, /already converted/);
    rejected(await call(crmAction("leads", lead1.id, "status", { status: "CONTACTED" }, staffA)), 409);
    // Same company name as an existing customer → link instead of duplicating.
    const twin = ok(await call(createCrm("leads", { name: "Twin Buyer", company: "existing forge pvt ltd", phone: "9811122233" }, staffA)));
    rejected(await call(crmAction("leads", twin.id, "convert", { createParty: true }, staffA)), 409, /already exists/);
    rejected(await call(crmAction("leads", twin.id, "convert", { partyId: (await prisma.party.findUniqueOrThrow({ where: { code: "S-0001" } })).id }, staffA)), 422, /supplier/);
    const linked = ok(await call(crmAction("leads", twin.id, "convert", { partyId: existing.id, createDeal: false }, staffA)));
    assert.equal(linked.partyId, existing.id);
    assert.equal(linked.dealId, null);
    rejected(await call(crmAction("leads", lostLead.id, "convert", { createParty: true }, staffA)), 409, /Re-open/);

    // ── Deal stages: WON = 100 % + closedAt, lost = 0 %, lost needs a reason / competitor ──
    const deal = ok(await call(createCrm("deals", { name: "Existing Forge — shafts", partyId: existing.id, value: 120000, stage: "PROPOSAL" }, staffA)));
    const d0 = await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
    assert.equal(d0.probability, 60, "stage default probability");
    assert.equal(d0.closedAt, null);
    rejected(await call(crmAction("deals", deal.id, "stage", { stage: "LOST" }, staffA)), 422, /reason/);
    rejected(await call(crmAction("deals", deal.id, "stage", { stage: "LOST_TO_COMPETITION", lostReason: "Price" }, staffA)), 422, /competitor/);
    rejected(await call(crmAction("deals", deal.id, "stage", { stage: "WON" }, staffB)), 403);
    ok(await call(crmAction("deals", deal.id, "stage", { stage: "WON" }, staffA)));
    const won = await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
    assert.equal(won.stage, "WON");
    assert.equal(won.probability, 100);
    assert.ok(won.closedAt, "closedAt set when won");
    ok(await call(crmAction("deals", deal.id, "stage", { stage: "LOST_TO_COMPETITION", lostReason: "Cheaper elsewhere", competitor: "Rival Forgings" }, staffA)));
    const lost = await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
    assert.equal(lost.probability, 0);
    assert.equal(lost.competitor, "Rival Forgings");
    assert.ok(lost.closedAt);
    ok(await call(crmAction("deals", deal.id, "stage", { stage: "NEGOTIATION" }, staffA)));
    const reopened = await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
    assert.equal(reopened.closedAt, null, "re-opening clears closedAt");
    assert.equal(reopened.lostReason, null);
    assert.equal(reopened.probability, 75);
    // Created straight as won / via PUT: same rules.
    const wonNow = ok(await call(createCrm("deals", { name: "Spot order", partyId: existing.id, value: 5000, stage: "WON", probability: 40 }, staffA)));
    const wonRow = await prisma.deal.findUniqueOrThrow({ where: { id: wonNow.id } });
    assert.equal(wonRow.probability, 100);
    assert.ok(wonRow.closedAt);
    rejected(await call(updateCrm("deals", String(deal.id), { stage: "LOST" }, staffA)), 422);
    ok(await call(updateCrm("deals", String(deal.id), { stage: "LOST", lostReason: "Project dropped" }, staffA)));
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } })).probability, 0);
    rejected(await call(createCrm("deals", { name: "Orphan" }, staffA)), 422, /customer or a lead/);
    // A contact of another customer can't be put on the deal.
    rejected(await call(createCrm("deals", { name: "Wrong contact", partyId: existing.id, contactId: conv.contactId }, staffA)), 422, /different customer/);

    // ── Quotation → sales order marks linked deals won ──
    const quotation = await prisma.quotation.create({ data: { number: "QTN-TEST-1", date: new Date("2026-12-20T00:00:00Z"), partyId: existing.id, total: 59000 } });
    const qDeal = ok(await call(createCrm("deals", { name: "Quoted deal", partyId: existing.id, stage: "QUALIFIED" }, staffA)));
    ok(await call(updateCrm("deals", String(qDeal.id), { quotationId: quotation.id }, staffA)));
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: qDeal.id } })).stage, "PROPOSAL", "linking a quotation moves an early deal to Proposal");
    await markDealsWonForQuotation(quotation.id, prisma, admin.id);
    const qWon = await prisma.deal.findUniqueOrThrow({ where: { id: qDeal.id } });
    assert.equal(qWon.stage, "WON");
    assert.equal(qWon.probability, 100);

    // ── Tasks: dates, status, ownership and delete ──
    rejected(await call(createCrm("crm-tasks", { subject: "Backwards", startDate: "2027-01-10", dueDate: "2027-01-05" }, staffA)), 422);
    const t2 = ok(await call(createCrm("crm-tasks", { subject: "Visit plant", assignedToId: staffA.id, dueDate: "2027-01-03" }, manager)));
    ok(await call(crmAction("crm-tasks", t2.id, "status", { status: "COMPLETED" }, staffA)));
    const done = await prisma.crmTask.findUniqueOrThrow({ where: { id: t2.id } });
    assert.ok(done.completedAt, "completedAt set");
    rejected(await call(crmAction("crm-tasks", t2.id, "status", { status: "IN_PROGRESS" }, staffB)), 403);
    rejected(await call(deleteCrmTask(t2.id, staffA)), 403, /creator or a manager/);
    ok(await call(deleteCrmTask(t2.id, manager)));
    assert.equal(await prisma.crmTask.count({ where: { id: t2.id } }), 0);
  } finally {
    await db.cleanup();
  }
});

it("CRM seed: leads in every status, deals in every stage, dated tasks, DEAL sequence", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { seedCrm } = await import("../prisma/seeds/crm");
    const { admin, manager, staffA } = await makeUsers(prisma);
    const partyIds: Record<string, number> = {};
    for (let i = 1; i <= 16; i++) {
      const code = `C-${String(i).padStart(4, "0")}`;
      partyIds[code] = (await prisma.party.create({ data: { code, name: `Customer ${i}`, type: "CUSTOMER" } })).id;
    }
    const q5 = await prisma.quotation.create({ data: { number: "QTN-26-00005", date: new Date("2026-11-25T00:00:00Z"), partyId: partyIds["C-0005"], total: 36816 } });
    await seedCrm({
      prisma, YY: "26", D: (s) => new Date(s), daysAgo: (n) => new Date(Date.now() - n * 86_400_000),
      users: { [admin.email]: admin.id, [manager.email]: manager.id, [staffA.email]: staffA.id },
      partyIds, itemIds: {}, whIds: {}, deptIds: {},
    });

    const leadStatuses = new Set((await prisma.lead.findMany({ select: { status: true } })).map((l) => l.status));
    for (const s of ["NOT_CONTACTED", "CONTACTED", "CONTACT_IN_FUTURE", "PRE_QUALIFIED", "QUALIFIED", "NOT_QUALIFIED", "CONVERTED", "LOST"]) {
      assert.ok(leadStatuses.has(s as never), `a lead in ${s}`);
    }
    // The e2e flow creates a lead with this phone; the demo data must not block it as a duplicate.
    assert.equal(await prisma.lead.count({ where: { phone: { contains: "9765012345" } } }), 0);

    const deals = await prisma.deal.findMany();
    const stages = new Set(deals.map((d) => d.stage));
    for (const s of ["NEW_LEAD", "NEEDS_ANALYSIS", "QUALIFIED", "PROPOSAL", "NEGOTIATION", "FINAL_NEGOTIATION", "WON", "LOST", "LOST_TO_COMPETITION"]) {
      assert.ok(stages.has(s as never), `a deal in ${s}`);
    }
    for (const d of deals) {
      if (d.stage === "WON") { assert.equal(d.probability, 100); assert.ok(d.closedAt); }
      if (d.stage === "LOST" || d.stage === "LOST_TO_COMPETITION") { assert.equal(d.probability, 0); assert.ok(d.lostReason); assert.ok(d.closedAt); }
      if (d.stage === "LOST_TO_COMPETITION") assert.ok(d.competitor);
    }
    const converted = await prisma.lead.findFirstOrThrow({ where: { status: "CONVERTED" } });
    assert.equal(converted.partyId, partyIds["C-0001"]);
    assert.ok(deals.some((d) => d.leadId === converted.id), "a deal comes from the converted lead");
    const vikrant = deals.find((d) => d.partyId === partyIds["C-0005"]);
    assert.equal(vikrant?.quotationId, q5.id, "seeded deal linked to the customer's quotation");
    const seq = await prisma.numberSequence.findUniqueOrThrow({ where: { key: "DEAL-26" } });
    assert.equal(seq.current, deals.length);
    assert.ok(deals.every((d) => /^DEAL-26-\d{5}$/.test(d.number)));

    const { businessDay } = await import("../src/lib/format");
    const today = businessDay();
    const tasks = await prisma.crmTask.findMany();
    const open = tasks.filter((t) => ["NOT_STARTED", "IN_PROGRESS", "WAITING"].includes(t.status));
    assert.ok(open.some((t) => t.dueDate && t.dueDate < today), "an overdue task");
    assert.ok(open.some((t) => t.dueDate && t.dueDate.getTime() === today.getTime()), "a task due today");
    assert.ok(open.some((t) => t.dueDate && t.dueDate > today), "an upcoming task");
    assert.ok(tasks.some((t) => t.status === "COMPLETED" && t.completedAt), "a completed task");
    const assignees = new Set(tasks.map((t) => t.assignedToId));
    for (const u of [admin, manager, staffA]) assert.ok(assignees.has(u.id), `tasks assigned to ${u.email}`);
    const primaries = await prisma.contact.groupBy({ by: ["partyId"], where: { isPrimary: true, partyId: { not: null } }, _count: { _all: true } });
    assert.ok(primaries.every((p) => p._count._all === 1), "one primary contact per customer");
    assert.ok((await prisma.crmActivity.count()) >= 20, "an activity history");
  } finally {
    await db.cleanup();
  }
});
