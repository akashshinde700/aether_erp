import assert from "node:assert/strict";
import { it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// Round 3 A10 (crmRules): lead transition matrix and re-open rights, deal won / final rules, deal
// customers, follow-up derivation, supplier → customer upgrade on convert, deals/new party guard,
// lost-reason histogram and new-enquiry helpers. All names, e-mails and numbers are fictional.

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
const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const D = (s: string) => new Date(`${s}T00:00:00.000Z`);

async function makeUsers(prisma: PrismaClient) {
  const mk = async (email: string, name: string, role: SessionUser["role"]): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name, role, passwordHash: "x" }, select: { id: true, email: true, name: true, role: true } });
    return { id: u.id, email: u.email, name: u.name, role: u.role };
  };
  return {
    admin: await mk("admin@crmrules.example.com", "Rules Admin", "ADMIN"),
    manager: await mk("manager@crmrules.example.com", "Rules Manager", "MANAGER"),
    staffA: await mk("asha@crmrules.example.com", "Asha Sales", "STAFF"),
    staffB: await mk("bala@crmrules.example.com", "Bala Sales", "STAFF"),
    pe: await mk("pe@crmrules.example.com", "Prakash Engineer", "PROJECT_ENGINEER"),
  };
}

it("CRM rules (pure): transition matrix, re-open rights, deal finality, follow-up maths, lost reasons, new enquiries", async () => {
  const {
    LEAD_TRANSITIONS, LEAD_STATUS_KEYS, STALE_LEAD_DAYS, leadTransitionProblem, leadStatusOptions, canReopenLead, isDealFinal,
    dealFinalMessage, DEAL_WON_NEEDS_PARTY, nextFollowUp, earlierDate, isNewEnquiry, newEnquirySince, lostReasonHistogram, lostReasonKey,
  } = await import("../src/lib/crm");
  const owner = { id: 11, role: "STAFF" };
  const other = { id: 12, role: "STAFF" };
  const manager = { id: 13, role: "MANAGER" };
  const lead = { ownerId: owner.id };

  // The matrix: converted is final, nothing returns to Not Contacted, nothing reaches Converted except Convert.
  assert.deepEqual(LEAD_TRANSITIONS.CONVERTED, []);
  for (const from of LEAD_STATUS_KEYS) {
    assert.ok(!LEAD_TRANSITIONS[from].includes("NOT_CONTACTED"), `${from} never goes back to Not Contacted`);
    assert.ok(!LEAD_TRANSITIONS[from].includes("CONVERTED"), `${from} reaches Converted only through Convert`);
    assert.ok(!LEAD_TRANSITIONS[from].includes(from), "no self-loops in the matrix");
  }
  assert.equal(leadTransitionProblem("NOT_CONTACTED", "QUALIFIED", owner, lead), null, "a firm enquiry can be qualified straight away");
  assert.equal(leadTransitionProblem("QUALIFIED", "QUALIFIED", other, lead), null, "same status is a no-op");
  assert.equal(leadTransitionProblem("CONTACTED", "NOT_CONTACTED", owner, lead)?.status, 422);
  assert.match(leadTransitionProblem("QUALIFIED", "NOT_CONTACTED", manager, lead)!.message, /can't go back to Not Contacted/);
  assert.equal(leadTransitionProblem("CONVERTED", "CONTACTED", manager, lead)?.status, 409);
  assert.equal(leadTransitionProblem("QUALIFIED", "CONVERTED", manager, lead)?.status, 422);
  // Re-opening a lost / not-qualified lead: owner or manager only; dead → dead is not a re-open.
  assert.equal(leadTransitionProblem("LOST", "CONTACTED", other, lead)?.status, 403);
  assert.match(leadTransitionProblem("NOT_QUALIFIED", "QUALIFIED", other, lead)!.message, /owner or a manager can re-open a not qualified lead/);
  assert.equal(leadTransitionProblem("LOST", "CONTACT_IN_FUTURE", owner, lead), null);
  assert.equal(leadTransitionProblem("LOST", "PRE_QUALIFIED", manager, lead), null);
  assert.equal(leadTransitionProblem("LOST", "NOT_QUALIFIED", other, lead), null);
  assert.equal(leadTransitionProblem("LOST", "CONTACTED", other, { ownerId: null })?.status, 403, "an unowned lost lead needs a manager");
  assert.equal(canReopenLead(owner, lead), true);
  assert.equal(canReopenLead(other, lead), false);
  assert.equal(canReopenLead({ id: 99, role: "ADMIN" }, { ownerId: null }), true);
  // Status pickers offer only allowed moves.
  assert.deepEqual([...leadStatusOptions("LOST", other, lead)].sort(), ["LOST", "NOT_QUALIFIED"]);
  assert.deepEqual([...leadStatusOptions("LOST", owner, lead)].sort(), ["CONTACTED", "CONTACT_IN_FUTURE", "LOST", "NOT_QUALIFIED", "PRE_QUALIFIED", "QUALIFIED"]);
  const fromContacted = leadStatusOptions("CONTACTED", owner, lead);
  assert.ok(fromContacted.includes("CONTACTED") && fromContacted.includes("QUALIFIED") && fromContacted.includes("LOST"));
  assert.ok(!fromContacted.includes("NOT_CONTACTED") && !fromContacted.includes("CONVERTED"));
  assert.deepEqual(leadStatusOptions("CONVERTED", manager, lead), ["CONVERTED"]);

  // Deals: final only when won AND the quotation became a (not cancelled) sales order.
  assert.equal(isDealFinal({ stage: "WON", quotation: { salesOrder: { status: "CONFIRMED" } } }), true);
  assert.equal(isDealFinal({ stage: "WON", quotation: { salesOrder: { status: "CANCELLED" } } }), false);
  assert.equal(isDealFinal({ stage: "WON", quotation: { salesOrder: null } }), false);
  assert.equal(isDealFinal({ stage: "WON" }), false);
  assert.equal(isDealFinal({ stage: "NEGOTIATION", quotation: { salesOrder: { status: "CONFIRMED" } } }), false);
  assert.equal(dealFinalMessage("DEAL-27-00001", "SO-27-00009"), "Deal DEAL-27-00001 is won with sales order SO-27-00009");
  assert.equal(DEAL_WON_NEEDS_PARTY, "Convert the lead to a customer before marking the deal won");

  // Follow-up maths: earliest open task vs the latest activity / explicit date.
  assert.equal(earlierDate(null, null), null);
  assert.equal(day(earlierDate(D("2030-01-05"), null)), "2030-01-05");
  assert.equal(day(earlierDate(D("2030-01-05"), D("2030-01-03"))), "2030-01-03");
  assert.equal(day(nextFollowUp({ current: null, earliestOpenTaskDue: D("2030-01-10") })), "2030-01-10");
  assert.equal(day(nextFollowUp({ current: D("2030-01-05"), earliestOpenTaskDue: D("2030-01-10") })), "2030-01-05");
  assert.equal(day(nextFollowUp({ current: D("2030-01-05"), earliestOpenTaskDue: D("2030-01-10"), activityFollowUpAt: D("2030-01-20") })), "2030-01-10",
    "a new activity date replaces the old one, the earlier task still wins");
  assert.equal(day(nextFollowUp({ current: D("2030-01-05"), earliestOpenTaskDue: null, activityFollowUpAt: D("2030-01-20") })), "2030-01-20");
  assert.equal(nextFollowUp({ current: D("2030-01-05"), earliestOpenTaskDue: null, touchedAt: new Date("2030-01-05T06:00:00Z") }), null,
    "a call on the follow-up day fulfils it");
  assert.equal(day(nextFollowUp({ current: D("2030-01-05"), earliestOpenTaskDue: null, touchedAt: new Date("2030-01-04T06:00:00Z") })), "2030-01-05",
    "a call before the day keeps it");
  assert.equal(day(nextFollowUp({ current: D("2030-01-10"), earliestOpenTaskDue: D("2030-01-15"), removedTaskDue: D("2030-01-10") })), "2030-01-15",
    "the date that came from a closed task moves to the next open task");
  assert.equal(day(nextFollowUp({ current: D("2030-01-04"), earliestOpenTaskDue: D("2030-01-15"), removedTaskDue: D("2030-01-10") })), "2030-01-04",
    "an earlier activity date survives a task being closed");

  // New enquiries: Not Contacted and younger than STALE_LEAD_DAYS days.
  const now = new Date("2030-06-10T10:00:00Z");
  assert.equal(isNewEnquiry({ status: "NOT_CONTACTED", createdAt: new Date(now.getTime() - 3_600_000) }, now), true);
  assert.equal(isNewEnquiry({ status: "NOT_CONTACTED", createdAt: new Date(now.getTime() - (STALE_LEAD_DAYS + 1) * 86_400_000) }, now), false);
  assert.equal(isNewEnquiry({ status: "CONTACTED", createdAt: now }, now), false);
  assert.equal(newEnquirySince(now).getTime(), now.getTime() - STALE_LEAD_DAYS * 86_400_000);

  // Lost reasons: grouped case / punctuation-insensitively, most frequent first, blanks as "No reason given".
  assert.equal(lostReasonKey("  Price too HIGH. "), "price too high");
  const hist = lostReasonHistogram([
    { reason: "Price too high.", kind: "lead", value: 1000 },
    { reason: "price too high", kind: "deal", value: 25000 },
    { reason: "Price too high", kind: "deal", value: 5000 },
    { reason: "", kind: "lead" },
    { reason: null, kind: "deal", value: 700 },
    { reason: "Went with another vendor", kind: "deal", value: 90000 },
    { reason: "Project shelved", kind: "lead", value: 10 },
  ]);
  assert.equal(hist[0].label, "Price too high", "the spelling used most often is shown");
  assert.deepEqual({ count: hist[0].count, leads: hist[0].leads, deals: hist[0].deals, value: hist[0].value }, { count: 3, leads: 1, deals: 2, value: 31000 });
  assert.equal(hist[1].label, "No reason given");
  assert.equal(hist[1].count, 2);
  assert.equal(hist[2].label, "Went with another vendor", "ties are ordered by value");
  const folded = lostReasonHistogram([
    { reason: "A", kind: "lead" }, { reason: "A", kind: "deal" }, { reason: "B", kind: "lead" }, { reason: "C", kind: "deal", value: 5 },
  ], 1);
  assert.equal(folded.length, 2);
  assert.equal(folded[1].label, "Other reasons (2)");
  assert.equal(folded[1].count, 2);
  assert.deepEqual(lostReasonHistogram([]), []);
});

it("CRM rules (API): lead matrix, won / final deals, deal customers, follow-ups, supplier upgrade, prefill guard", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createCrm, updateCrm, crmAction, deleteCrmTask, deleteCrmActivity, markDealsWonForQuotation, dealFinalSalesOrder, recomputeLeadFollowUp } =
      await import("../src/server/api/crm");
    const { resolveDealPrefillParty } = await import("../src/app/(dashboard)/crm/_lib/data");
    const { admin, manager, staffA, staffB, pe } = await makeUsers(prisma);
    const customer = await prisma.party.create({ data: { code: "C-0001", name: "Fictional Gears Pvt Ltd", type: "CUSTOMER" } });
    const both = await prisma.party.create({ data: { code: "C-0002", name: "Twofold Traders", type: "BOTH" } });
    const inactive = await prisma.party.create({ data: { code: "C-0003", name: "Dormant Dies Ltd", type: "CUSTOMER", isActive: false } });
    const supplier = await prisma.party.create({ data: { code: "S-0001", name: "Imaginary Castings", type: "SUPPLIER" } });
    const supplier2 = await prisma.party.create({ data: { code: "S-0002", name: "Pretend Pressings", type: "SUPPLIER" } });
    let n = 0;
    const newLead = async (by: SessionUser, extra: Record<string, unknown> = {}) => {
      n += 1;
      return ok(await call(createCrm("leads", { name: `Buyer ${n}`, company: `Example Works ${n}`, email: `buyer${n}@works${n}.example.com`, ...extra }, by)));
    };
    const leadRow = (id: number) => prisma.lead.findUniqueOrThrow({ where: { id } });

    // ── Lead matrix through the API (status action and PUT) ─────────────────────────────────
    const la = await newLead(staffA);
    ok(await call(crmAction("leads", la.id, "status", { status: "QUALIFIED" }, staffA)));
    assert.equal((await leadRow(la.id)).status, "QUALIFIED", "Not Contacted → Qualified is free");
    rejected(await call(crmAction("leads", la.id, "status", { status: "NOT_CONTACTED" }, staffA)), 422, /Not Contacted/);
    rejected(await call(updateCrm("leads", String(la.id), { status: "NOT_CONTACTED" }, manager)), 422, /Not Contacted/);
    ok(await call(updateCrm("leads", String(la.id), { status: "PRE_QUALIFIED" }, staffA)));
    const statusAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Lead", entityId: la.id, action: "STATUS:QUALIFIED" } });
    assert.deepEqual(JSON.parse(statusAudit.details!), { from: "NOT_CONTACTED", to: "QUALIFIED" });
    const putAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Lead", entityId: la.id, action: "UPDATE" }, orderBy: { id: "desc" } });
    assert.deepEqual(JSON.parse(putAudit.details!).status, { from: "QUALIFIED", to: "PRE_QUALIFIED" }, "the PUT audit row carries the diff");

    // Created by Asha, owned by Bala: Asha may edit it but not re-open it once lost.
    const lb = await newLead(staffA, { ownerId: staffB.id });
    ok(await call(crmAction("leads", lb.id, "status", { status: "LOST", lostReason: "Budget cut" }, staffB)));
    rejected(await call(crmAction("leads", lb.id, "status", { status: "CONTACTED" }, staffA)), 403, /owner or a manager/);
    rejected(await call(updateCrm("leads", String(lb.id), { status: "QUALIFIED" }, staffA)), 403, /owner or a manager/);
    assert.equal((await leadRow(lb.id)).status, "LOST");
    ok(await call(crmAction("leads", lb.id, "status", { status: "NOT_QUALIFIED" }, staffA)));
    rejected(await call(crmAction("leads", lb.id, "status", { status: "PRE_QUALIFIED" }, staffA)), 403);
    ok(await call(crmAction("leads", lb.id, "status", { status: "CONTACTED" }, staffB)));
    assert.equal((await leadRow(lb.id)).status, "CONTACTED", "the owner re-opens");
    ok(await call(crmAction("leads", lb.id, "status", { status: "LOST", lostReason: "Went quiet" }, staffB)));
    ok(await call(updateCrm("leads", String(lb.id), { status: "QUALIFIED" }, manager)));
    assert.equal((await leadRow(lb.id)).status, "QUALIFIED", "a manager re-opens");
    // Contact-in-future needs a date (create, status action, PUT; a PUT can't clear it either).
    rejected(await call(createCrm("leads", { name: "Later Buyer", email: "later@buyer.example.com", status: "CONTACT_IN_FUTURE" }, staffA)), 422, /date to contact/);
    rejected(await call(updateCrm("leads", String(la.id), { status: "CONTACT_IN_FUTURE" }, staffA)), 422, /date to contact/);
    ok(await call(updateCrm("leads", String(la.id), { status: "CONTACT_IN_FUTURE", nextFollowUpAt: "2030-02-01" }, staffA)));
    rejected(await call(updateCrm("leads", String(la.id), { nextFollowUpAt: "" }, staffA)), 422, /date to contact/);
    assert.equal(day((await leadRow(la.id)).nextFollowUpAt), "2030-02-01");

    // ── Contacts need a phone or an email ───────────────────────────────────────────────────
    rejected(await call(createCrm("contacts", { name: "Unreachable Person" }, staffA)), 422, /phone number or an email/);
    const contact = ok(await call(createCrm("contacts", { name: "Reachable Person", email: "reach@contact.example.com" }, staffA)));
    rejected(await call(updateCrm("contacts", String(contact.id), { email: "" }, staffA)), 422, /phone number or an email/);
    ok(await call(updateCrm("contacts", String(contact.id), { phone: "9000000101", email: "" }, staffA)));

    // ── Deals: won needs a customer; a lead's customer becomes the deal's ─────────────────────
    const lc = await newLead(staffA);
    const noParty = ok(await call(createCrm("deals", { name: "Open idea", leadId: lc.id }, staffA)));
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: noParty.id } })).partyId, null);
    rejected(await call(crmAction("deals", noParty.id, "stage", { stage: "WON" }, staffA)), 422, /Convert the lead to a customer before marking the deal won/);
    rejected(await call(updateCrm("deals", String(noParty.id), { stage: "WON" }, staffA)), 422, /Convert the lead to a customer/);
    rejected(await call(createCrm("deals", { name: "Instant win", leadId: lc.id, stage: "WON" }, staffA)), 422, /Convert the lead to a customer/);
    rejected(await call(createCrm("deals", { name: "Supplier deal", partyId: supplier.id }, staffA)), 422, /supplier/);
    rejected(await call(createCrm("deals", { name: "Dormant deal", partyId: inactive.id }, staffA)), 422, /inactive/);
    rejected(await call(updateCrm("deals", String(noParty.id), { partyId: supplier.id }, staffA)), 422, /supplier/);
    ok(await call(createCrm("deals", { name: "Both-ways deal", partyId: both.id }, staffA)));
    // Giving the lead a customer hands it to the lead's deals that had none.
    ok(await call(updateCrm("leads", String(lc.id), { partyId: customer.id }, staffA)));
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: noParty.id } })).partyId, customer.id, "the deal adopts the lead's customer");
    const fromLead = ok(await call(createCrm("deals", { name: "From a known lead", leadId: lc.id }, staffA)));
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: fromLead.id } })).partyId, customer.id, "a deal raised from a lead with a customer belongs to it");
    ok(await call(crmAction("deals", noParty.id, "stage", { stage: "WON" }, staffA)));
    rejected(await call(updateCrm("deals", String(noParty.id), { partyId: null, leadId: null }, staffA)), 422);

    // ── Won is final once the quotation became a sales order ───────────────────────────────
    const q1 = await prisma.quotation.create({ data: { number: "QTN-CR-1", date: D("2026-12-20"), partyId: customer.id, total: 11800 } });
    const dq = ok(await call(createCrm("deals", { name: "Quoted gears", partyId: customer.id, stage: "QUALIFIED" }, staffA)));
    ok(await call(updateCrm("deals", String(dq.id), { quotationId: q1.id }, staffA)));
    const so = await prisma.salesOrder.create({ data: { number: "SO-CR-1", date: D("2026-12-21"), partyId: customer.id, quotationId: q1.id, status: "CONFIRMED" } });
    await markDealsWonForQuotation(q1.id, prisma, admin.id);
    const wonRow = await prisma.deal.findUniqueOrThrow({ where: { id: dq.id } });
    assert.equal(wonRow.stage, "WON");
    assert.deepEqual(await dealFinalSalesOrder(wonRow, prisma), { id: so.id, number: "SO-CR-1" });
    rejected(await call(crmAction("deals", dq.id, "stage", { stage: "NEGOTIATION" }, staffA)), 409, new RegExp(`Deal ${wonRow.number} is won with sales order SO-CR-1`));
    rejected(await call(crmAction("deals", dq.id, "stage", { stage: "LOST", lostReason: "Changed mind" }, manager)), 409, /won with sales order/);
    rejected(await call(updateCrm("deals", String(dq.id), { stage: "LOST", lostReason: "Changed mind" }, staffA)), 409, /won with sales order/);
    rejected(await call(updateCrm("deals", String(dq.id), { quotationId: null }, staffA)), 409, /won with sales order/);
    rejected(await call(updateCrm("deals", String(dq.id), { partyId: both.id }, staffA)), 409, /won with sales order/);
    ok(await call(updateCrm("deals", String(dq.id), { name: "Quoted gears (ordered)" }, staffA)));
    // The order is cancelled: the deal can be worked again.
    await prisma.salesOrder.update({ where: { id: so.id }, data: { status: "CANCELLED" } });
    assert.equal(await dealFinalSalesOrder(wonRow, prisma), null);
    ok(await call(crmAction("deals", dq.id, "stage", { stage: "NEGOTIATION" }, staffA)));
    // A deal won by hand (no sales order) stays re-openable.
    const handWon = ok(await call(createCrm("deals", { name: "Handshake order", partyId: customer.id, stage: "WON" }, staffA)));
    ok(await call(crmAction("deals", handWon.id, "stage", { stage: "FINAL_NEGOTIATION" }, staffA)));
    // Quotation → order wins open deals only; a deal still without a customer takes the quotation's.
    const ld = await newLead(staffA);
    const orphan = ok(await call(createCrm("deals", { name: "Lead-only deal", leadId: ld.id }, staffA)));
    const q2 = await prisma.quotation.create({ data: { number: "QTN-CR-2", date: D("2026-12-22"), partyId: customer.id, total: 5900 } });
    ok(await call(updateCrm("deals", String(orphan.id), { quotationId: q2.id }, staffA)));
    const lostOnQ2 = await prisma.deal.create({
      data: { number: "DEAL-CR-L", name: "Lost earlier", partyId: customer.id, quotationId: q2.id, stage: "LOST", lostReason: "Too slow", probability: 0, closedAt: new Date() },
    });
    await markDealsWonForQuotation(q2.id, prisma, admin.id);
    const orphanWon = await prisma.deal.findUniqueOrThrow({ where: { id: orphan.id } });
    assert.equal(orphanWon.stage, "WON");
    assert.equal(orphanWon.partyId, customer.id, "a won deal always has a customer");
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: lostOnQ2.id } })).stage, "LOST", "a closed deal is left alone");

    // ── Follow-ups: earliest open task vs the latest activity / explicit date ──────────────────
    const lf = await newLead(staffA);
    const t1 = ok(await call(createCrm("crm-tasks", { subject: "Send drawings", leadId: lf.id, dueDate: "2030-03-05" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-03-05", "a dated task sets the follow-up");
    const t2 = ok(await call(createCrm("crm-tasks", { subject: "Chase PO", leadId: lf.id, dueDate: "2030-03-20" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-03-05", "the earliest open task wins");
    ok(await call(updateCrm("crm-tasks", String(t1.id), { dueDate: "2030-03-08" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-03-08", "rescheduling the task moves the follow-up");
    ok(await call(crmAction("crm-tasks", t1.id, "status", { status: "COMPLETED" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-03-20", "completing it moves to the next open task");
    ok(await call(crmAction("crm-tasks", t1.id, "status", { status: "IN_PROGRESS" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-03-08", "re-opening it brings its date back");
    ok(await call(deleteCrmTask(t1.id, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-03-20", "deleting it drops its date");
    ok(await call(deleteCrmTask(t2.id, manager)));
    assert.equal((await leadRow(lf.id)).nextFollowUpAt, null, "no open task, no activity date: no follow-up");
    // An activity's follow-up date counts next to the tasks.
    const call1 = ok(await call(createCrm("crm-activities", { leadId: lf.id, type: "CALL", subject: "Intro call", followUpAt: "2030-04-01" }, staffA)));
    const afterCall = await leadRow(lf.id);
    assert.equal(afterCall.status, "CONTACTED");
    assert.equal(day(afterCall.nextFollowUpAt), "2030-04-01");
    const t3 = ok(await call(createCrm("crm-tasks", { subject: "Plant visit", leadId: lf.id, dueDate: "2030-04-10" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-04-01", "the earlier activity date wins over a later task");
    ok(await call(crmAction("crm-tasks", t3.id, "status", { status: "COMPLETED" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-04-01", "closing a later task keeps the activity date");
    ok(await call(createCrm("crm-activities", { leadId: lf.id, type: "MEETING", subject: "Review", followUpAt: "2030-05-15" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-05-15", "the latest activity's date replaces the older one");
    // An explicit date (status action / PUT) wins until the next event re-derives it.
    const t4 = ok(await call(createCrm("crm-tasks", { subject: "Send samples", leadId: lf.id, dueDate: "2030-05-01" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-05-01");
    ok(await call(updateCrm("leads", String(lf.id), { nextFollowUpAt: "2030-06-01" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-06-01", "explicit date kept as given");
    const note = ok(await call(createCrm("crm-activities", { leadId: lf.id, type: "NOTE", subject: "Internal note" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-05-01", "the next event brings the earlier task back");
    ok(await call(crmAction("leads", lf.id, "status", { status: "CONTACT_IN_FUTURE", nextFollowUpAt: "2030-07-01" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-07-01");
    ok(await call(deleteCrmActivity(note.id, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-05-01", "deleting an activity re-derives the follow-up too");
    // A real touch-point on or after the follow-up day fulfils it.
    ok(await call(deleteCrmTask(t4.id, staffA)));
    ok(await call(crmAction("leads", lf.id, "status", { status: "QUALIFIED", nextFollowUpAt: "2026-12-01" }, staffA)));
    ok(await call(createCrm("crm-activities", { leadId: lf.id, type: "CALL", subject: "Follow-up call" }, staffA)));
    assert.equal((await leadRow(lf.id)).nextFollowUpAt, null, "the call on / after the day clears the past follow-up");
    // A task moved to another lead takes its date along.
    const lg = await newLead(staffA);
    const t5 = ok(await call(createCrm("crm-tasks", { subject: "Quote follow-up", leadId: lf.id, dueDate: "2030-08-08" }, staffA)));
    assert.equal(day((await leadRow(lf.id)).nextFollowUpAt), "2030-08-08");
    ok(await call(updateCrm("crm-tasks", String(t5.id), { leadId: lg.id }, staffA)));
    assert.equal((await leadRow(lf.id)).nextFollowUpAt, null);
    assert.equal(day((await leadRow(lg.id)).nextFollowUpAt), "2030-08-08");
    assert.equal(day(await recomputeLeadFollowUp(lg.id, prisma)), "2030-08-08", "recompute is idempotent");
    ok(await call(deleteCrmActivity(call1.id, staffA)));

    // ── Convert onto a supplier: refused unless the user opts in to make it customer + supplier ──
    const ls = await newLead(staffA);
    rejected(await call(crmAction("leads", ls.id, "convert", { partyId: supplier.id }, staffA)), 422, /supplier/);
    assert.equal((await leadRow(ls.id)).status, "NOT_CONTACTED", "a refused conversion changes nothing");
    rejected(await call(crmAction("leads", ls.id, "convert", { partyId: inactive.id }, staffA)), 422, /inactive/);
    const upgraded = ok(await call(crmAction("leads", ls.id, "convert", { partyId: supplier.id, upgradeToBoth: true }, staffA)));
    assert.equal(upgraded.upgradedSupplier, true);
    assert.equal((await prisma.party.findUniqueOrThrow({ where: { id: supplier.id } })).type, "BOTH");
    const partyAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Party", entityId: supplier.id, action: "UPDATE" } });
    assert.deepEqual(JSON.parse(partyAudit.details!), { type: { from: "SUPPLIER", to: "BOTH" } });
    const convertAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Lead", entityId: ls.id, action: "CONVERT" } });
    assert.equal(JSON.parse(convertAudit.details!).upgradedSupplier, true);
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: upgraded.dealId } })).partyId, supplier.id);
    rejected(await call(crmAction("leads", ls.id, "convert", { partyId: customer.id }, staffA)), 409, /already converted/);
    // The upgrade needs write access to parties (a project engineer owning a lead has read only).
    const lp = await newLead(manager, { ownerId: pe.id });
    rejected(await call(crmAction("leads", lp.id, "convert", { partyId: supplier2.id, upgradeToBoth: true }, pe)), 403, /write access to parties/);
    assert.equal((await prisma.party.findUniqueOrThrow({ where: { id: supplier2.id } })).type, "SUPPLIER");
    assert.equal((await leadRow(lp.id)).status, "NOT_CONTACTED");
    // Converting hands the lead's earlier customer-less deals to the customer.
    const lh = await newLead(staffA);
    const early = ok(await call(createCrm("deals", { name: "Early sketch", leadId: lh.id }, staffA)));
    ok(await call(crmAction("leads", lh.id, "convert", { partyId: customer.id, createDeal: false }, staffA)));
    assert.equal((await prisma.deal.findUniqueOrThrow({ where: { id: early.id } })).partyId, customer.id);
    // Two conversions racing: exactly one wins.
    const lr = await newLead(staffA);
    const races = await Promise.all([
      call(crmAction("leads", lr.id, "convert", { partyId: customer.id }, staffA)),
      call(crmAction("leads", lr.id, "convert", { partyId: customer.id }, manager)),
    ]);
    assert.equal(races.filter((r) => r.status === 200).length, 1, `exactly one conversion wins: ${JSON.stringify(races)}`);
    assert.equal(races.filter((r) => r.status === 409).length, 1);
    assert.equal(await prisma.deal.count({ where: { leadId: lr.id } }), 1, "one deal from the race");
    // A converted lead's follow-up becomes a task on its deal.
    const dealOfLr = await prisma.deal.findFirstOrThrow({ where: { leadId: lr.id } });
    ok(await call(createCrm("crm-activities", { leadId: lr.id, type: "CALL", subject: "Post-conversion call", followUpAt: "2030-09-09" }, staffA)));
    const followTask = await prisma.crmTask.findFirstOrThrow({ where: { leadId: lr.id, dueDate: D("2030-09-09") } });
    assert.equal(followTask.dealId, dealOfLr.id);
    assert.equal(followTask.partyId, customer.id);
    assert.equal((await leadRow(lr.id)).nextFollowUpAt, null, "a converted lead keeps no follow-up of its own");

    // ── crm/deals/new ?partyId guard ────────────────────────────────────────────────────────
    assert.deepEqual(await resolveDealPrefillParty(null, null, prisma), { partyId: null, notice: null });
    assert.deepEqual(await resolveDealPrefillParty(customer.id, null, prisma), { partyId: customer.id, notice: null });
    assert.deepEqual(await resolveDealPrefillParty(both.id, null, prisma), { partyId: both.id, notice: null });
    assert.deepEqual(await resolveDealPrefillParty(null, customer.id, prisma), { partyId: customer.id, notice: null }, "the lead's customer is preselected");
    const missing = await resolveDealPrefillParty(987654, null, prisma);
    assert.equal(missing.partyId, null);
    assert.match(missing.notice!, /customer in the link \(#987654\) was not found/);
    const asSupplier = await resolveDealPrefillParty(supplier2.id, null, prisma);
    assert.equal(asSupplier.partyId, null);
    assert.match(asSupplier.notice!, /Pretend Pressings \(S-0002\) is a supplier/);
    const asInactive = await resolveDealPrefillParty(inactive.id, null, prisma);
    assert.equal(asInactive.partyId, null);
    assert.match(asInactive.notice!, /inactive/);
    assert.match((await resolveDealPrefillParty(null, 987654, prisma)).notice!, /lead's customer/);

    // Review fixes run on this database too: the API modules stay bound to the first test database of the file.
    await reviewApiChecks(prisma, admin, staffA);
  } finally {
    await db.cleanup();
  }
});

// Review fixes: contact-in-future keeps its date, a cleared date falls back to open tasks, a same-status
// save keeps the reason, legacy customer-less deals, final legacy deals, prefill fallback, quote link and
// the audit details of contacts, tasks, conversions, adoptions and quotation-won deals.
it("CRM rules review (pure): contact-in-future keeps its date, quote link from a converted lead", async () => {
  const { nextFollowUp, leadQuoteHref } = await import("../src/lib/crm");
  // A contact-in-future lead never loses its date: the status requires one.
  assert.equal(day(nextFollowUp({ current: D("2030-01-05"), earliestOpenTaskDue: null, touchedAt: new Date("2030-01-06T06:00:00Z"), status: "CONTACT_IN_FUTURE" })), "2030-01-05");
  assert.equal(nextFollowUp({ current: D("2030-01-05"), earliestOpenTaskDue: null, touchedAt: new Date("2030-01-06T06:00:00Z"), status: "CONTACTED" }), null);
  assert.equal(day(nextFollowUp({ current: D("2030-01-10"), earliestOpenTaskDue: null, removedTaskDue: D("2030-01-10"), status: "CONTACT_IN_FUTURE" })), "2030-01-10");
  assert.equal(day(nextFollowUp({ current: D("2030-01-10"), earliestOpenTaskDue: D("2030-01-03"), status: "CONTACT_IN_FUTURE" })), "2030-01-03", "an earlier open task still wins");
  // "Quote" on a converted lead: for its customer and / or through its open deal.
  assert.equal(leadQuoteHref({ status: "CONVERTED", partyId: 5 }, null), "/quotations/new?partyId=5");
  assert.equal(leadQuoteHref({ status: "CONVERTED", partyId: 5 }, 9), "/quotations/new?partyId=5&dealId=9");
  assert.equal(leadQuoteHref({ status: "CONVERTED", partyId: null }, 9), "/quotations/new?dealId=9", "a deal-only conversion is quoted through its deal");
  assert.equal(leadQuoteHref({ status: "CONVERTED", partyId: null }, null), null);
  assert.equal(leadQuoteHref({ status: "QUALIFIED", partyId: 5 }, 9), null);
});

/** Review fixes through the API; called from the API test above, on its database. */
async function reviewApiChecks(prisma: PrismaClient, admin: SessionUser, staffA: SessionUser): Promise<void> {
  {
    const { createCrm, updateCrm, crmAction, markDealsWonForQuotation, dealCustomerId } = await import("../src/server/api/crm");
    const { resolveDealPrefillParty } = await import("../src/app/(dashboard)/crm/_lib/data");
    const customer = await prisma.party.create({ data: { code: "C-0101", name: "Notional Bearings Ltd", type: "CUSTOMER" } });
    const other = await prisma.party.create({ data: { code: "C-0102", name: "Hypothetical Hydraulics", type: "CUSTOMER" } });
    const dormant = await prisma.party.create({ data: { code: "C-0103", name: "Sleepy Sprockets", type: "CUSTOMER", isActive: false } });
    const supplier = await prisma.party.create({ data: { code: "S-0101", name: "Makebelieve Metals", type: "SUPPLIER" } });
    let n = 0;
    const newLead = async (extra: Record<string, unknown> = {}) => {
      n += 1;
      return ok(await call(createCrm("leads", { name: `Reviewer ${n}`, company: `Sample Plant ${n}`, email: `reviewer${n}@plant${n}.example.com`, ...extra }, staffA)));
    };
    const leadRow = (id: number) => prisma.lead.findUniqueOrThrow({ where: { id } });
    const dealRow = (id: number) => prisma.deal.findUniqueOrThrow({ where: { id } });
    const auditOf = async (entity: string, entityId: number, action: string) => {
      const row = await prisma.auditLog.findFirstOrThrow({ where: { entity, entityId, action }, orderBy: { id: "desc" } });
      return row.details ? JSON.parse(row.details) : null;
    };

    // ── Contact in future: a later call or a closed same-day task keeps the date ──────────────
    const lc = await newLead();
    ok(await call(crmAction("leads", lc.id, "status", { status: "CONTACT_IN_FUTURE", nextFollowUpAt: "2025-01-05" }, staffA)));
    ok(await call(createCrm("crm-activities", { leadId: lc.id, type: "CALL", subject: "Courtesy call", at: "2025-01-06" }, staffA)));
    assert.equal((await leadRow(lc.id)).status, "CONTACT_IN_FUTURE");
    assert.equal(day((await leadRow(lc.id)).nextFollowUpAt), "2025-01-05", "a contact-in-future lead keeps its (now overdue) date");
    const lc2 = await newLead();
    ok(await call(crmAction("leads", lc2.id, "status", { status: "CONTACT_IN_FUTURE", nextFollowUpAt: "2030-04-01" }, staffA)));
    const sameDay = ok(await call(createCrm("crm-tasks", { subject: "Call back", leadId: lc2.id, dueDate: "2030-04-01" }, staffA)));
    const taskBefore = (await prisma.crmTask.findUniqueOrThrow({ where: { id: sameDay.id } })).status;
    ok(await call(crmAction("crm-tasks", sameDay.id, "status", { status: "COMPLETED" }, staffA)));
    assert.equal(day((await leadRow(lc2.id)).nextFollowUpAt), "2030-04-01", "closing a task due the same day keeps the contact-in-future date");
    assert.deepEqual(await auditOf("CrmTask", sameDay.id, "STATUS:COMPLETED"), { from: taskBefore, to: "COMPLETED" });

    // ── A cleared date (PUT) or a status move without one falls back to the earliest open task ──
    const lt = await newLead();
    ok(await call(createCrm("crm-tasks", { subject: "Send catalogue", leadId: lt.id, dueDate: "2030-05-01" }, staffA)));
    ok(await call(updateCrm("leads", String(lt.id), { nextFollowUpAt: "2030-04-20" }, staffA)));
    assert.equal(day((await leadRow(lt.id)).nextFollowUpAt), "2030-04-20");
    ok(await call(updateCrm("leads", String(lt.id), { nextFollowUpAt: "" }, staffA)));
    assert.equal(day((await leadRow(lt.id)).nextFollowUpAt), "2030-05-01", "clearing the date hands the follow-up back to the open task");
    assert.deepEqual((await auditOf("Lead", lt.id, "UPDATE")).nextFollowUpAt, { from: "2030-04-20T00:00:00.000Z", to: "2030-05-01T00:00:00.000Z" });
    ok(await call(updateCrm("leads", String(lt.id), { nextFollowUpAt: "2030-04-25" }, staffA)));
    ok(await call(crmAction("leads", lt.id, "status", { status: "QUALIFIED" }, staffA)));
    assert.equal(day((await leadRow(lt.id)).nextFollowUpAt), "2030-05-01", "a status move without a date falls back to the open task");

    // ── Re-saving Not Qualified only to set a revisit date keeps the reason ──────────────────────
    const lq = await newLead();
    ok(await call(crmAction("leads", lq.id, "status", { status: "NOT_QUALIFIED", lostReason: "No budget this year" }, staffA)));
    ok(await call(crmAction("leads", lq.id, "status", { status: "NOT_QUALIFIED", nextFollowUpAt: "2030-07-01" }, staffA)));
    assert.equal((await leadRow(lq.id)).lostReason, "No budget this year");
    assert.equal(day((await leadRow(lq.id)).nextFollowUpAt), "2030-07-01");

    // ── Activities: a next step needs its date; the automatic first contact is audited ───────────
    rejected(await call(createCrm("crm-activities", { leadId: lq.id, type: "CALL", subject: "Call", followUpSubject: "Send the price list" }, staffA)), 422,
      /date of the next follow-up/);
    const la = await newLead();
    const firstCall = ok(await call(createCrm("crm-activities", { leadId: la.id, type: "CALL", subject: "First call" }, staffA)));
    assert.equal((await leadRow(la.id)).status, "CONTACTED");
    assert.deepEqual(await auditOf("Lead", la.id, "STATUS:CONTACTED"), { from: "NOT_CONTACTED", to: "CONTACTED", activityId: firstCall.id });

    // ── Contact audit rows carry their details ───────────────────────────────────────────────
    const person = ok(await call(createCrm("contacts", { name: "Audit Person", email: "audit.person@notional.example.com", partyId: customer.id, isPrimary: true }, staffA)));
    assert.deepEqual(await auditOf("Contact", person.id, "CREATE"), { partyId: customer.id, isPrimary: true, ownerId: staffA.id });
    ok(await call(updateCrm("contacts", String(person.id), { designation: "Purchase head", isPrimary: true }, staffA)));
    assert.deepEqual(await auditOf("Contact", person.id, "UPDATE"), { designation: { from: null, to: "Purchase head" } }, "only what changed");

    // ── Conversion and adoption audit rows ────────────────────────────────────────────────────
    const lv = await newLead({ company: "Speculative Springs" });
    const conv = ok(await call(crmAction("leads", lv.id, "convert", { createParty: true }, staffA)));
    const newParty = await prisma.party.findUniqueOrThrow({ where: { id: conv.partyId } });
    assert.deepEqual(await auditOf("Party", conv.partyId, "CREATE"), { code: newParty.code, name: newParty.name, type: "CUSTOMER", fromLeadId: lv.id });
    assert.deepEqual(await auditOf("Deal", conv.dealId, "CREATE"), { stage: "QUALIFIED", partyId: conv.partyId, leadId: lv.id, value: 0 });
    const lo = await newLead();
    const early = ok(await call(createCrm("deals", { name: "Early idea", leadId: lo.id }, staffA)));
    ok(await call(updateCrm("leads", String(lo.id), { partyId: customer.id }, staffA)));
    assert.equal((await dealRow(early.id)).partyId, customer.id);
    assert.deepEqual(await auditOf("Deal", early.id, "UPDATE"), { partyId: { from: null, to: customer.id } }, "the adopted deal's history shows its new customer");

    // ── A legacy deal without a customer is won for its lead's customer ──────────────────────────
    const lw = await newLead();
    const legacy = ok(await call(createCrm("deals", { name: "Legacy idea", leadId: lw.id }, staffA)));
    await prisma.lead.update({ where: { id: lw.id }, data: { partyId: customer.id } }); // linked before deals adopted it
    const legacyRow = await dealRow(legacy.id);
    assert.equal(legacyRow.partyId, null);
    assert.equal(await dealCustomerId(legacyRow, prisma), customer.id, "the deal page offers Won");
    ok(await call(crmAction("deals", legacy.id, "stage", { stage: "WON" }, staffA)));
    const legacyWon = await dealRow(legacy.id);
    assert.equal(legacyWon.stage, "WON");
    assert.equal(legacyWon.partyId, customer.id, "the stage move adopts the lead's customer");
    assert.deepEqual(await auditOf("Deal", legacy.id, "STAGE:WON"), { from: legacyRow.stage, to: "WON", partyId: customer.id });

    // ── A legacy deal whose contact belongs to another customer still saves unrelated edits ─────
    const lm = await newLead();
    const otherPerson = ok(await call(createCrm("contacts", { name: "Other Buyer", email: "buyer@hypothetical.example.com", partyId: other.id }, staffA)));
    const otherPerson2 = ok(await call(createCrm("contacts", { name: "Second Buyer", email: "second@hypothetical.example.com", partyId: other.id }, staffA)));
    const mixed = ok(await call(createCrm("deals", { name: "Mixed contact deal", leadId: lm.id, contactId: otherPerson.id }, staffA)));
    ok(await call(updateCrm("leads", String(lm.id), { partyId: customer.id }, staffA)));
    assert.equal((await dealRow(mixed.id)).partyId, null, "not adopted: its contact belongs to another customer");
    assert.equal(await dealCustomerId(await dealRow(mixed.id), prisma), null);
    ok(await call(updateCrm("deals", String(mixed.id), { notes: "Spoke to the plant head" }, staffA)));
    ok(await call(updateCrm("deals", String(mixed.id), { notes: "Second note", contactId: otherPerson.id }, staffA)));
    assert.equal((await dealRow(mixed.id)).notes, "Second note");
    assert.equal((await dealRow(mixed.id)).partyId, null);
    rejected(await call(updateCrm("deals", String(mixed.id), { contactId: otherPerson2.id }, staffA)), 422, /different customer/);
    rejected(await call(crmAction("deals", mixed.id, "stage", { stage: "WON" }, staffA)), 422, /Convert the lead to a customer/);

    // ── A final legacy deal (won with a sales order, no customer of its own) stays editable ──────
    const lx = await newLead();
    const oldWon = ok(await call(createCrm("deals", { name: "Won before customers", leadId: lx.id }, staffA)));
    const q3 = await prisma.quotation.create({ data: { number: "QTN-RV-3", date: D("2026-12-21"), partyId: other.id, total: 1180 } });
    await prisma.deal.update({ where: { id: oldWon.id }, data: { quotationId: q3.id, stage: "WON", probability: 100, closedAt: new Date() } });
    await prisma.salesOrder.create({ data: { number: "SO-RV-3", date: D("2026-12-22"), partyId: other.id, quotationId: q3.id, status: "CONFIRMED" } });
    await prisma.lead.update({ where: { id: lx.id }, data: { partyId: customer.id } });
    ok(await call(updateCrm("deals", String(oldWon.id), { notes: "Delivered in full" }, staffA)));
    assert.equal((await dealRow(oldWon.id)).notes, "Delivered in full");
    assert.equal((await dealRow(oldWon.id)).partyId, null, "a final deal is not re-derived");
    rejected(await call(updateCrm("deals", String(oldWon.id), { partyId: customer.id }, staffA)), 409, /won with sales order SO-RV-3/);

    // ── Quotation → sales order: the won deals are audited (a stale user id never fails it) ──────
    const q1 = await prisma.quotation.create({ data: { number: "QTN-RV-1", date: D("2026-12-20"), partyId: customer.id, total: 2360 } });
    const quoted = ok(await call(createCrm("deals", { name: "Quoted bearings", partyId: customer.id, stage: "QUALIFIED" }, staffA)));
    ok(await call(updateCrm("deals", String(quoted.id), { quotationId: q1.id }, staffA)));
    await markDealsWonForQuotation(q1.id, prisma, admin.id);
    const wonAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Deal", entityId: quoted.id, action: "STAGE:WON" } });
    assert.equal(wonAudit.userEmail, admin.email);
    assert.equal(wonAudit.userId, admin.id);
    assert.deepEqual(JSON.parse(wonAudit.details!), { from: "PROPOSAL", to: "WON", quotationId: q1.id, quotation: "QTN-RV-1" });
    const lz = await newLead();
    const orphan = ok(await call(createCrm("deals", { name: "Lead-only quoted", leadId: lz.id }, staffA)));
    const q2 = await prisma.quotation.create({ data: { number: "QTN-RV-2", date: D("2026-12-20"), partyId: customer.id, total: 590 } });
    ok(await call(updateCrm("deals", String(orphan.id), { quotationId: q2.id }, staffA)));
    await markDealsWonForQuotation(q2.id, prisma, 987654);
    assert.equal((await dealRow(orphan.id)).stage, "WON");
    const orphanAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Deal", entityId: orphan.id, action: "STAGE:WON" } });
    assert.equal(orphanAudit.userEmail, "system");
    assert.equal(orphanAudit.userId, null);
    assert.equal(JSON.parse(orphanAudit.details!).partyId, customer.id, "the customer taken from the quotation is recorded");
    const wonNote = await prisma.crmActivity.findFirstOrThrow({ where: { dealId: orphan.id, subject: { contains: "quotation converted" } } });
    assert.equal(wonNote.userId, null);

    // ── crm/deals/new: an unusable ?partyId= falls back to the lead's own customer ─────────────
    const viaLead = await resolveDealPrefillParty(supplier.id, customer.id, prisma);
    assert.equal(viaLead.partyId, customer.id);
    assert.match(viaLead.notice!, /Makebelieve Metals \(S-0101\) is a supplier, not a customer, so the lead's customer is preselected instead/);
    const missingLink = await resolveDealPrefillParty(987654, customer.id, prisma);
    assert.equal(missingLink.partyId, customer.id);
    assert.match(missingLink.notice!, /\(#987654\) was not found, so the lead's customer is preselected instead/);
    const noFallback = await resolveDealPrefillParty(supplier.id, dormant.id, prisma);
    assert.equal(noFallback.partyId, null, "an inactive lead customer is no fallback");
    assert.match(noFallback.notice!, /is a supplier, not a customer, so it is not preselected/);
  }
}
