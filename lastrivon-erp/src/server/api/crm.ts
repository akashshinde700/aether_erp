import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, bad, HttpError, ok, optionalDate, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { notifyUsers } from "@/lib/notify";
import { parseBody } from "@/lib/validation";
import { can } from "@/lib/permissions";
import {
  ACTIVITY_TYPE_KEYS, CLOSED_DEAL_STAGES, DEAL_STAGE_KEYS, DEAL_STAGES, DEAL_TYPE_KEYS, DEAL_WON_NEEDS_PARTY, LEAD_STATUS_KEYS, LOST_DEAL_STAGES,
  OPEN_DEAL_STAGES, OPEN_LEAD_STATUSES, OPEN_TASK_STATUSES, PRIORITY_KEYS, TASK_STATUS_KEYS, TASK_TYPE_KEYS,
  crmCanEdit, dealFinalMessage, dealStageLabel, defaultProbability, isCrmManager, isOpenLeadStatus, isOpenTaskStatus, leadStatusLabel,
  leadTransitionProblem, nextFollowUp, normalizeEmail, normalizePhone,
  type DealStageKey, type FollowUpEvent,
} from "@/lib/crm";
import { EMAIL_REGEX, GST_REG_TYPES, checkGstin, gstRegTypeLabel, isPhone, requiresGstin } from "@/lib/partyMaster";
import { diffFields, hasChanges } from "@/lib/auditTrail";
import { auditMasterUpdate } from "./masterAudit";
import { nextPartyCode, partiesUsingGstin } from "./parties";
import { r2 } from "./helpers";

/* ───────── input helpers ───────── */

const text = (max = 200) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? undefined : String(v).trim()))
  .refine((v) => v === undefined || v.length <= max, `must be at most ${max} characters`);
const idRef = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === "" || v === undefined ? (v === undefined ? undefined : null) : posInt(v) ?? -1))
  .refine((v) => v !== -1, "invalid id");
const money = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v === "" ? undefined : Number(v)))
  .refine((v) => v === undefined || (Number.isFinite(v) && v >= 0 && v < 1e12), "must be a non-negative amount");
const dateRef = z.union([z.string(), z.null()]).optional();
const flag = z.union([z.boolean(), z.string(), z.number()]).optional();

/** "" clears a field on update (null), undefined leaves it untouched. */
function nullable(v: string | undefined): string | null | undefined {
  if (v === undefined) return undefined;
  return v === "" ? null : v;
}
function nullableEmail(v: string | undefined): string | null | undefined {
  if (v === undefined) return undefined;
  return v === "" ? null : normalizeEmail(v);
}

function checkContactFields(email?: string, phone?: string, altPhone?: string) {
  if (email && !EMAIL_REGEX.test(email)) throw new HttpError("Enter a valid email address", 422);
  if (phone && !isPhone(phone)) throw new HttpError("Phone must be a 10-digit mobile or a landline with STD code", 422);
  if (altPhone && !isPhone(altPhone)) throw new HttpError("Alternate phone must be a 10-digit mobile or a landline with STD code", 422);
}

function dateOrNull(v: string | null | undefined, label: string): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const d = optionalDate(v);
  if (!d) throw new HttpError(`Invalid ${label}`, 400);
  return d;
}

async function assertUser(id: number | null | undefined, db: DbClient = prisma) {
  if (!id) return;
  const u = await db.user.findFirst({ where: { id, isActive: true, role: { not: "VENDOR" } }, select: { id: true } });
  if (!u) throw new HttpError("Selected owner / assignee is not an active internal user", 422);
}
async function assertExists(model: "party" | "lead" | "deal" | "contact", id: number | null | undefined, db: DbClient = prisma) {
  if (!id) return;
  const found =
    model === "party" ? await db.party.findUnique({ where: { id }, select: { id: true } })
      : model === "lead" ? await db.lead.findUnique({ where: { id }, select: { id: true } })
        : model === "deal" ? await db.deal.findUnique({ where: { id }, select: { id: true } })
          : await db.contact.findUnique({ where: { id }, select: { id: true } });
  if (!found) throw new HttpError(`Linked ${model} #${id} not found`, 422);
}

/** A deal's contact must belong to the deal's customer (or to no customer at all). */
async function assertContactOfParty(contactId: number | null | undefined, partyId: number | null | undefined, db: DbClient = prisma) {
  if (!contactId || !partyId) return;
  const c = await db.contact.findUnique({ where: { id: contactId }, select: { partyId: true } });
  if (c && c.partyId && c.partyId !== partyId) throw new HttpError("The selected contact belongs to a different customer", 422);
}

function denyEdit(what: string): Response {
  return bad(`Only the ${what}'s owner, the user who created it, or a manager can change it`, 403);
}

/* ───────── round-3 rules (crmRules): lead matrix, deal finality, deal customers, follow-ups ───────── */

/** Throws the lead transition matrix refusal (409 converted, 422 not allowed, 403 re-open rights). */
export function assertLeadTransition(
  from: string,
  to: string,
  user: { id: number; role: string },
  lead: { ownerId?: number | null },
): void {
  const problem = leadTransitionProblem(from, to, user, lead);
  if (problem) throw new HttpError(problem.message, problem.status);
}

const LEAD_CHANGED = "This lead was changed by someone else just now; reload the page and try again";
const DEAL_CHANGED = "This deal was changed by someone else just now; reload the page and try again";

/** Lead / deal columns whose changes the UPDATE audit rows record (AuditLog.details diff). */
const LEAD_AUDIT_KEYS = [
  "name", "company", "designation", "email", "phone", "altPhone", "source", "rating", "status", "value", "ownerId", "partyId",
  "nextFollowUpAt", "lostReason", "annualRevenue",
] as const;
const DEAL_AUDIT_KEYS = [
  "name", "partyId", "leadId", "contactId", "stage", "dealType", "value", "probability", "expectedCloseDate", "ownerId", "quotationId",
  "competitor", "lostReason",
] as const;
const CONTACT_AUDIT_KEYS = [
  "name", "designation", "department", "email", "phone", "altPhone", "partyId", "company", "city", "isPrimary", "ownerId",
] as const;

/** The sales order that makes a won deal final (its quotation's order, unless cancelled), else null. */
export async function dealFinalSalesOrder(
  deal: { stage: string; quotationId: number | null },
  db: DbClient = prisma,
): Promise<{ id: number; number: string } | null> {
  if (deal.stage !== "WON" || !deal.quotationId) return null;
  return db.salesOrder.findFirst({ where: { quotationId: deal.quotationId, status: { not: "CANCELLED" } }, select: { id: true, number: true } });
}

/**
 * Deal stage rules: a won deal whose quotation became a sales order is final (409); a deal can only be
 * won with a customer (422). Other won deals stay re-openable.
 */
export async function assertDealStageChange(
  deal: { number: string; stage: string; quotationId: number | null },
  to: string,
  partyId: number | null,
  db: DbClient = prisma,
): Promise<void> {
  const so = await dealFinalSalesOrder(deal, db);
  if (so && to !== deal.stage) throw new HttpError(dealFinalMessage(deal.number, so.number), 409);
  if (to === "WON" && !partyId) throw new HttpError(DEAL_WON_NEEDS_PARTY, 422);
}

/** A deal's customer must be an active customer (CUSTOMER or BOTH). */
async function assertDealCustomer(partyId: number, db: DbClient = prisma): Promise<void> {
  const p = await db.party.findUnique({ where: { id: partyId }, select: { name: true, code: true, type: true, isActive: true } });
  if (!p) throw new HttpError(`Linked party #${partyId} not found`, 422);
  if (p.type === "SUPPLIER") throw new HttpError(`${p.name} (${p.code}) is a supplier; a deal needs a customer`, 422);
  if (!p.isActive) throw new HttpError(`${p.name} (${p.code}) is inactive; reactivate it before using it on a deal`, 422);
}

/**
 * The lead's customer when it is an active CUSTOMER / BOTH party (a deal raised from the lead belongs to it), else null.
 * With `contactId` (an existing deal's contact) it is also null when that contact belongs to another customer, so an
 * older deal is never given a customer its contact does not belong to (same rule as adoptLeadCustomer).
 */
async function leadCustomerId(leadId: number, db: DbClient = prisma, contactId?: number | null): Promise<number | null> {
  const lead = await db.lead.findUnique({ where: { id: leadId }, select: { party: { select: { id: true, type: true, isActive: true } } } });
  const p = lead?.party;
  if (!p || !p.isActive || p.type === "SUPPLIER") return null;
  if (contactId) {
    const c = await db.contact.findUnique({ where: { id: contactId }, select: { partyId: true } });
    if (c?.partyId && c.partyId !== p.id) return null;
  }
  return p.id;
}

/** The customer a deal is (or would be) won for: its own, else its lead's customer (see leadCustomerId). Pages use it too. */
export async function dealCustomerId(
  deal: { partyId: number | null; leadId: number | null; contactId: number | null },
  db: DbClient = prisma,
): Promise<number | null> {
  if (deal.partyId) return deal.partyId;
  return deal.leadId ? leadCustomerId(deal.leadId, db, deal.contactId) : null;
}

/**
 * Give the lead's customer to its deals that have none yet (a deal raised from a lead before the lead
 * had a customer), unless the deal's contact belongs to another customer. Each adopted deal is audited.
 */
async function adoptLeadCustomer(leadId: number, partyId: number, db: DbClient, user: Pick<SessionUser, "id" | "email">): Promise<number> {
  const where: Prisma.DealWhereInput = { leadId, partyId: null, OR: [{ contactId: null }, { contact: { partyId: null } }, { contact: { partyId } }] };
  const deals = await db.deal.findMany({ where, select: { id: true } });
  if (!deals.length) return 0;
  const res = await db.deal.updateMany({ where: { ...where, id: { in: deals.map((d) => d.id) } }, data: { partyId } });
  for (const d of deals) {
    // Same diff shape as a PUT, so the deal's history shows the customer it took from the lead.
    await audit(user.email, "UPDATE", "Deal", d.id, db, { userId: user.id, details: { partyId: { from: null, to: partyId } } });
  }
  return res.count;
}

/** Due date of the lead's earliest open (not done / deferred) dated task, else null. */
async function earliestOpenTaskDue(leadId: number, db: DbClient = prisma): Promise<Date | null> {
  const task = await db.crmTask.findFirst({
    where: { leadId, status: { in: OPEN_TASK_STATUSES }, dueDate: { not: null } },
    orderBy: [{ dueDate: "asc" }, { id: "asc" }],
    select: { dueDate: true },
  });
  return task?.dueDate ?? null;
}

/**
 * Re-derive an open lead's next follow-up after an activity or task event (see nextFollowUp in
 * lib/crm.ts): the earliest due date of its open tasks, or the latest activity's follow-up date,
 * whichever is earlier. Leads that are converted, lost or not qualified are left as they are.
 */
export async function recomputeLeadFollowUp(leadId: number, db: DbClient = prisma, event: FollowUpEvent = {}): Promise<Date | null> {
  const lead = await db.lead.findUnique({ where: { id: leadId }, select: { status: true, nextFollowUpAt: true } });
  if (!lead) return null;
  if (!isOpenLeadStatus(lead.status)) return lead.nextFollowUpAt;
  const taskDue = await earliestOpenTaskDue(leadId, db);
  const next = nextFollowUp({ current: lead.nextFollowUpAt, earliestOpenTaskDue: taskDue, status: lead.status, ...event });
  if ((next?.getTime() ?? null) !== (lead.nextFollowUpAt?.getTime() ?? null)) {
    await db.lead.update({ where: { id: leadId }, data: { nextFollowUpAt: next } });
  }
  return next;
}

type TaskSnapshot = { leadId: number | null; status: string; dueDate: Date | null } | null;

/** Recompute the follow-up of every lead a task belonged to before or after a change (create / update / status / delete). */
async function followUpAfterTaskChange(before: TaskSnapshot, after: TaskSnapshot, db: DbClient): Promise<void> {
  const leadIds = new Set([before?.leadId, after?.leadId].filter((x): x is number => !!x));
  for (const leadId of leadIds) {
    const wasFollowUp = !!before && before.leadId === leadId && isOpenTaskStatus(before.status) && !!before.dueDate;
    const stillSame = !!after && after.leadId === leadId && isOpenTaskStatus(after.status)
      && (after.dueDate?.getTime() ?? null) === (before?.dueDate?.getTime() ?? null);
    await recomputeLeadFollowUp(leadId, db, { removedTaskDue: wasFollowUp && !stillSame ? before!.dueDate : null });
  }
}

/* ───────── duplicate detection ───────── */

export type LeadDuplicate = {
  id: number; name: string; company: string | null; status: string; ownerName: string | null; matchedOn: "phone" | "email";
};

/** Open leads (still being worked) that share a phone number or an email with the given values. */
export async function findDuplicateLeads(
  input: { phone?: string | null; altPhone?: string | null; email?: string | null },
  excludeId?: number,
  db: DbClient = prisma,
): Promise<LeadDuplicate[]> {
  const phones = new Set([input.phone, input.altPhone].map((p) => normalizePhone(p)).filter(Boolean));
  const email = normalizeEmail(input.email);
  if (!phones.size && !email) return [];
  const candidates = await db.lead.findMany({
    where: {
      status: { in: OPEN_LEAD_STATUSES },
      ...(excludeId ? { id: { not: excludeId } } : {}),
      OR: [{ phone: { not: null } }, { altPhone: { not: null } }, { email: { not: null } }],
    },
    select: { id: true, name: true, company: true, status: true, phone: true, altPhone: true, email: true, owner: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
  });
  const out: LeadDuplicate[] = [];
  for (const c of candidates) {
    const emailHit = !!email && normalizeEmail(c.email) === email;
    const phoneHit = [c.phone, c.altPhone].some((p) => {
      const n = normalizePhone(p);
      return !!n && phones.has(n);
    });
    if (emailHit || phoneHit) {
      out.push({ id: c.id, name: c.name, company: c.company, status: c.status, ownerName: c.owner?.name ?? null, matchedOn: emailHit ? "email" : "phone" });
    }
  }
  return out;
}

function duplicateResponse(dup: LeadDuplicate): Response {
  const who = `${dup.name}${dup.company ? ` (${dup.company})` : ""}`;
  return ok({
    error: `An open lead with the same ${dup.matchedOn} already exists: ${who} — #${dup.id}, ${leadStatusLabel(dup.status)}${dup.ownerName ? `, owner ${dup.ownerName}` : ""}. Open that lead instead, or confirm to create a separate one.`,
    duplicate: dup,
  }, 409);
}

/* ───────── schemas ───────── */

const leadSchema = z.object({
  name: text(150), company: text(200), designation: text(100), email: text(200), phone: text(30), altPhone: text(30),
  website: text(200), industry: text(100), source: text(40), rating: z.enum(["HOT", "WARM", "COLD", ""]).optional(),
  status: z.enum(LEAD_STATUS_KEYS).optional(), value: money, requirement: text(2000), address: text(300), city: text(100),
  stateCode: idRef, ownerId: idRef, partyId: idRef, nextFollowUpAt: dateRef, lostReason: text(500), notes: text(4000),
  allowDuplicate: flag,
  // Round 6: the prospect's annual turnover (qualification).
  annualRevenue: money,
});

const dealSchema = z.object({
  name: text(200), partyId: idRef, leadId: idRef, contactId: idRef, stage: z.enum(DEAL_STAGE_KEYS).optional(),
  dealType: z.union([z.enum(DEAL_TYPE_KEYS), z.literal("")]).optional(),
  value: money, probability: z.union([z.number(), z.string()]).optional(), expectedCloseDate: dateRef, ownerId: idRef,
  source: text(40), competitor: text(200), lostReason: text(500), notes: text(4000), quotationId: idRef,
});

const contactSchema = z.object({
  name: text(150), designation: text(100), department: text(100), email: text(200), phone: text(30), altPhone: text(30),
  partyId: idRef, company: text(200), city: text(100), isPrimary: flag, notes: text(2000),
  ownerId: idRef,
});

const taskSchema = z.object({
  subject: text(200), description: text(4000), startDate: dateRef, dueDate: dateRef, priority: z.enum(PRIORITY_KEYS).optional(),
  status: z.enum(TASK_STATUS_KEYS).optional(), assignedToId: idRef, leadId: idRef, dealId: idRef, contactId: idRef, partyId: idRef,
  // Round 6: CALL | MEETING | TASK | EMAIL.
  type: z.enum(TASK_TYPE_KEYS).optional(),
});

const activitySchema = z.object({
  type: z.enum(ACTIVITY_TYPE_KEYS).optional(), subject: text(200), notes: text(4000), outcome: text(500), at: dateRef,
  leadId: idRef, dealId: idRef, contactId: idRef, partyId: idRef,
  /** Optional next step: on a lead it sets the follow-up date; elsewhere it creates a follow-up task. */
  followUpAt: dateRef, followUpSubject: text(200),
});

const bool = (v: unknown) => v === true || v === "true" || v === "1" || v === 1 || v === "YES" || v === "on";

function probabilityOf(raw: unknown, stage: string): number {
  if (raw === undefined || raw === null || raw === "") return defaultProbability(stage);
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError("Probability must be between 0 and 100", 422);
  return n;
}

const isClosedStage = (stage: string) => (CLOSED_DEAL_STAGES as string[]).includes(stage);
const isLostStage = (stage: string) => (LOST_DEAL_STAGES as string[]).includes(stage);
const stageIndex = (stage: string) => DEAL_STAGES.findIndex((s) => s.key === stage);

/** Lost stages need a reason; lost-to-competition also names the competitor. */
function checkClosingFields(stage: string, lostReason: string | null | undefined, competitor: string | null | undefined) {
  if (isLostStage(stage) && !lostReason) throw new HttpError("Give a reason when a deal is lost", 422);
  if (stage === "LOST_TO_COMPETITION" && !competitor) throw new HttpError("Name the competitor who won the deal", 422);
}

/** Won deals are certain (100 %), lost ones are 0 %; open stages keep an explicit value or the stage default. */
function probabilityFor(stage: string, explicit: unknown): number {
  if (stage === "WON") return 100;
  if (isLostStage(stage)) return 0;
  return probabilityOf(explicit, stage);
}

/* ───────── list ───────── */

export async function listCrm(resource: string): Promise<Response | null> {
  switch (resource) {
    case "leads":
      return ok(await prisma.lead.findMany({ orderBy: { createdAt: "desc" }, include: { owner: { select: { id: true, name: true } } } }));
    case "deals":
      return ok(await prisma.deal.findMany({ orderBy: { createdAt: "desc" }, include: { party: { select: { id: true, name: true } }, owner: { select: { id: true, name: true } } } }));
    case "contacts":
      return ok(await prisma.contact.findMany({ orderBy: { name: "asc" }, include: { party: { select: { id: true, name: true } } } }));
    case "crm-tasks":
      return ok(await prisma.crmTask.findMany({ orderBy: [{ status: "asc" }, { dueDate: "asc" }], include: { assignedTo: { select: { id: true, name: true } } } }));
    case "crm-activities":
      return ok(await prisma.crmActivity.findMany({ orderBy: { at: "desc" }, take: 500, include: { user: { select: { id: true, name: true } } } }));
    default:
      return null;
  }
}

/* ───────── create ───────── */

export async function createCrm(resource: string, body: Record<string, unknown>, user: SessionUser): Promise<Response | null> {
  switch (resource) {
    case "leads": {
      const d = parseBody(leadSchema, body);
      if (!d.name) return bad("Lead / contact person name is required", 422);
      checkContactFields(d.email, d.phone, d.altPhone);
      if (!d.phone && !d.email) return bad("Give a phone number or an email so the lead can be contacted", 422);
      const status = d.status ?? "NOT_CONTACTED";
      if (status === "CONVERTED") return bad("A new lead can't start as converted; create it, then use Convert", 422);
      if (status === "LOST" && !d.lostReason) return bad("Give a reason when marking a lead lost", 422);
      if (status === "CONTACT_IN_FUTURE" && !dateOrNull(d.nextFollowUpAt, "follow-up date")) return bad("Pick the date to contact this lead again", 422);
      await Promise.all([assertUser(d.ownerId), assertExists("party", d.partyId)]);
      if (isOpenLeadStatus(status) && !bool(d.allowDuplicate)) {
        const [dup] = await findDuplicateLeads({ phone: d.phone, altPhone: d.altPhone, email: d.email });
        if (dup) return duplicateResponse(dup);
      }
      // Round 6: every lead gets a LEAD-YY-nnnnn number in the same transaction.
      const name = d.name;
      const row = await prisma.$transaction(async (tx) => tx.lead.create({
        data: {
          number: await nextNumber("LEAD", tx),
          name, company: d.company || null, designation: d.designation || null, email: d.email ? normalizeEmail(d.email) : null,
          phone: d.phone || null, altPhone: d.altPhone || null, website: d.website || null, industry: d.industry || null,
          source: d.source || null, rating: d.rating || null, status,
          value: d.value !== undefined ? r2(d.value) : null, requirement: d.requirement || null, address: d.address || null,
          city: d.city || null, stateCode: d.stateCode ?? null, ownerId: d.ownerId ?? user.id, partyId: d.partyId ?? null,
          nextFollowUpAt: dateOrNull(d.nextFollowUpAt, "follow-up date") ?? null, lostReason: d.lostReason || null,
          ...(status === "CONTACTED" ? { lastContactedAt: new Date() } : {}),
          annualRevenue: d.annualRevenue !== undefined ? r2(d.annualRevenue) : null,
          notes: d.notes || null, createdById: user.id,
        },
      }));
      if (row.ownerId && row.ownerId !== user.id) {
        await notifyUsers([row.ownerId], { type: "ASSIGNMENT", title: `New lead assigned: ${row.name}`, body: row.company ?? undefined, link: `/crm/leads/${row.id}` });
      }
      await audit(user.email, "CREATE", "Lead", row.id, prisma, { userId: user.id, details: { number: row.number, status, source: row.source, ownerId: row.ownerId } });
      return ok({ id: row.id });
    }
    case "deals": {
      const d = parseBody(dealSchema, body);
      if (!d.name) return bad("Deal name is required", 422);
      let partyId = d.partyId ?? null;
      if (!partyId && d.leadId) {
        // A deal raised from a lead that already maps to a customer belongs to that customer.
        partyId = await leadCustomerId(d.leadId);
      }
      if (!partyId && !d.leadId) return bad("Link the deal to a customer or a lead", 422);
      await Promise.all([assertExists("lead", d.leadId), assertExists("contact", d.contactId), assertUser(d.ownerId)]);
      if (partyId) await assertDealCustomer(partyId);
      await assertContactOfParty(d.contactId, partyId);
      const stage = d.stage ?? "NEW_LEAD";
      if (stage === "WON" && !partyId) return bad(DEAL_WON_NEEDS_PARTY, 422);
      checkClosingFields(stage, d.lostReason, d.competitor);
      const quotationId = d.quotationId ? await quotationForDeal(d.quotationId, partyId) : null;
      const row = await prisma.$transaction(async (tx) => {
        const number = await nextNumber("DEAL", tx);
        const created = await tx.deal.create({
          data: {
            number, name: d.name!, partyId, leadId: d.leadId ?? null, contactId: d.contactId ?? null, stage,
            dealType: d.dealType || null, value: r2(d.value ?? 0), probability: probabilityFor(stage, d.probability),
            expectedCloseDate: dateOrNull(d.expectedCloseDate, "expected close date") ?? null, ownerId: d.ownerId ?? user.id,
            source: d.source || null, competitor: d.competitor || null, lostReason: d.lostReason || null, notes: d.notes || null,
            quotationId, closedAt: isClosedStage(stage) ? new Date() : null, createdById: user.id,
          },
        });
        await audit(user.email, "CREATE", "Deal", created.id, tx, { userId: user.id, details: { stage, partyId, leadId: created.leadId, value: Number(created.value) } });
        return created;
      });
      if (row.ownerId && row.ownerId !== user.id) {
        await notifyUsers([row.ownerId], { type: "ASSIGNMENT", title: `Deal ${row.number} assigned to you`, body: row.name, link: `/crm/deals/${row.id}` });
      }
      return ok({ id: row.id, number: row.number });
    }
    case "contacts": {
      const d = parseBody(contactSchema, body);
      if (!d.name) return bad("Contact name is required", 422);
      checkContactFields(d.email, d.phone, d.altPhone);
      if (!d.phone && !d.altPhone && !d.email) return bad("Give a phone number or an email so the contact can be reached", 422);
      await Promise.all([assertExists("party", d.partyId), assertUser(d.ownerId)]);
      const row = await prisma.$transaction(async (tx) => {
        const isPrimary = bool(d.isPrimary);
        if (isPrimary && d.partyId) await tx.contact.updateMany({ where: { partyId: d.partyId }, data: { isPrimary: false } });
        const created = await tx.contact.create({
          data: {
            name: d.name!, designation: d.designation || null, department: d.department || null, email: d.email ? normalizeEmail(d.email) : null,
            phone: d.phone || null, altPhone: d.altPhone || null, partyId: d.partyId ?? null, company: d.company || null,
            city: d.city || null, isPrimary, notes: d.notes || null, ownerId: d.ownerId ?? user.id,
          },
        });
        await audit(user.email, "CREATE", "Contact", created.id, tx, {
          userId: user.id, details: { partyId: created.partyId, isPrimary: created.isPrimary, ownerId: created.ownerId },
        });
        return created;
      });
      return ok({ id: row.id });
    }
    case "crm-tasks": {
      const d = parseBody(taskSchema, body);
      if (!d.subject) return bad("Task subject is required", 422);
      await Promise.all([
        assertUser(d.assignedToId), assertExists("lead", d.leadId), assertExists("deal", d.dealId),
        assertExists("contact", d.contactId), assertExists("party", d.partyId),
      ]);
      const startDate = dateOrNull(d.startDate, "start date") ?? null;
      const dueDate = dateOrNull(d.dueDate, "due date") ?? null;
      if (startDate && dueDate && startDate > dueDate) return bad("The due date can't be before the start date", 422);
      const status = d.status ?? "NOT_STARTED";
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.crmTask.create({
          data: {
            subject: d.subject!, description: d.description || null, startDate, dueDate, type: d.type ?? "TASK",
            priority: d.priority ?? "MEDIUM", status, assignedToId: d.assignedToId ?? user.id, leadId: d.leadId ?? null,
            dealId: d.dealId ?? null, contactId: d.contactId ?? null, partyId: d.partyId ?? null,
            completedAt: status === "COMPLETED" ? new Date() : null, createdById: user.id,
          },
        });
        // An open dated task on a lead is one of its follow-ups.
        await followUpAfterTaskChange(null, created, tx);
        await audit(user.email, "CREATE", "CrmTask", created.id, tx, { userId: user.id, details: { status, dueDate: created.dueDate, leadId: created.leadId, dealId: created.dealId } });
        return created;
      });
      if (row.assignedToId && row.assignedToId !== user.id) {
        await notifyUsers([row.assignedToId], { type: "ASSIGNMENT", title: `CRM task: ${row.subject}`, body: row.dueDate ? `Due ${row.dueDate.toISOString().slice(0, 10)}` : undefined, link: `/crm/tasks/${row.id}` });
      }
      return ok({ id: row.id });
    }
    case "crm-activities": {
      const d = parseBody(activitySchema, body);
      if (!d.subject) return bad("Activity subject is required", 422);
      if (!d.leadId && !d.dealId && !d.contactId && !d.partyId) return bad("Log the activity against a lead, deal, contact or customer", 422);
      await Promise.all([assertExists("lead", d.leadId), assertExists("deal", d.dealId), assertExists("contact", d.contactId), assertExists("party", d.partyId)]);
      const at = dateOrNull(d.at, "activity date") ?? new Date();
      const followUpAt = dateOrNull(d.followUpAt, "follow-up date") ?? null;
      // A planned next step needs its date, or it would be dropped silently.
      if (d.followUpSubject && !followUpAt) return bad("Pick the date of the next follow-up", 422);
      const type = d.type ?? "CALL";
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.crmActivity.create({
          data: {
            type, subject: d.subject!, notes: d.notes || null, outcome: d.outcome || null, at,
            leadId: d.leadId ?? null, dealId: d.dealId ?? null, contactId: d.contactId ?? null, partyId: d.partyId ?? null, userId: user.id,
          },
        });
        if (d.leadId) {
          const lead = await tx.lead.findUnique({ where: { id: d.leadId }, select: { status: true, lastContactedAt: true, partyId: true } });
          // A real touch-point that already happened counts as contact: first contact moves the lead out of "Not Contacted".
          const happened = at.getTime() <= Date.now() + 5 * 60_000;
          const touched = type !== "NOTE" && happened;
          const openLead = !!lead && isOpenLeadStatus(lead.status);
          await tx.lead.update({
            where: { id: d.leadId },
            data: {
              ...(touched ? { lastContactedAt: !lead?.lastContactedAt || lead.lastContactedAt < at ? at : lead.lastContactedAt } : {}),
              ...(touched && lead?.status === "NOT_CONTACTED" ? { status: "CONTACTED" as const } : {}),
              // Open leads derive the date below; a lost / not-qualified lead keeps the plain date as before.
              ...(followUpAt && lead && !openLead && lead.status !== "CONVERTED" ? { nextFollowUpAt: followUpAt } : {}),
            },
          });
          if (touched && lead?.status === "NOT_CONTACTED") {
            // The automatic first-contact move shows in the lead's history like a status change.
            await audit(user.email, "STATUS:CONTACTED", "Lead", d.leadId, tx, {
              userId: user.id, details: { from: "NOT_CONTACTED", to: "CONTACTED", activityId: created.id },
            });
          }
          if (openLead) {
            await recomputeLeadFollowUp(d.leadId, tx, { activityFollowUpAt: followUpAt, touchedAt: touched ? at : null });
          } else if (followUpAt && lead?.status === "CONVERTED") {
            // A converted lead's follow-ups continue on its deal: the next step becomes a task there.
            const deal = await tx.deal.findFirst({ where: { leadId: d.leadId, stage: { in: OPEN_DEAL_STAGES } }, orderBy: { createdAt: "desc" }, select: { id: true } });
            await tx.crmTask.create({
              data: {
                subject: d.followUpSubject || `Follow up: ${d.subject}`, dueDate: followUpAt, priority: "MEDIUM", status: "NOT_STARTED",
                assignedToId: user.id, leadId: d.leadId, dealId: deal?.id ?? d.dealId ?? null, partyId: lead.partyId ?? d.partyId ?? null, createdById: user.id,
              },
            });
          }
        } else if (followUpAt) {
          await tx.crmTask.create({
            data: {
              subject: d.followUpSubject || `Follow up: ${d.subject}`, dueDate: followUpAt, priority: "MEDIUM", status: "NOT_STARTED",
              assignedToId: user.id, dealId: d.dealId ?? null, contactId: d.contactId ?? null, partyId: d.partyId ?? null, createdById: user.id,
            },
          });
        }
        await audit(user.email, "CREATE", "CrmActivity", created.id, tx, { userId: user.id, details: { type, leadId: created.leadId, dealId: created.dealId, followUpAt } });
        return created;
      });
      return ok({ id: row.id });
    }
    default:
      return null;
  }
}

/* ───────── update ───────── */

export async function updateCrm(resource: string, rawId: string, body: Record<string, unknown>, user: SessionUser): Promise<Response | null> {
  if (!["leads", "deals", "contacts", "crm-tasks"].includes(resource)) return null;
  const id = posInt(rawId);
  if (!id) return bad("Invalid record id");
  switch (resource) {
    case "leads": {
      const d = parseBody(leadSchema, body);
      if (d.name !== undefined && !d.name) return bad("Lead name cannot be empty", 422);
      checkContactFields(d.email, d.phone, d.altPhone);
      await Promise.all([assertUser(d.ownerId), assertExists("party", d.partyId)]);
      const current = await prisma.lead.findUnique({ where: { id } });
      if (!current) return bad("Lead not found", 404);
      if (!crmCanEdit(user, current)) return denyEdit("lead");
      const status = d.status ?? current.status;
      if (d.status && d.status !== current.status) {
        if (current.status === "CONVERTED") return bad("A converted lead's status can't be changed; work the deal instead", 409);
        if (d.status === "CONVERTED") return bad("Use Convert to turn a lead into a deal / customer", 422);
        assertLeadTransition(current.status, d.status, user, current);
      }
      const followUpInput = dateOrNull(d.nextFollowUpAt, "follow-up date");
      if (status === "CONTACT_IN_FUTURE") {
        const intoFuture = !!d.status && d.status !== current.status && !(followUpInput === undefined ? current.nextFollowUpAt : followUpInput);
        const clearing = !!current.nextFollowUpAt && followUpInput === null;
        if (intoFuture || clearing) return bad("Pick the date to contact this lead again", 422);
      }
      const lostReason = d.lostReason !== undefined ? d.lostReason || null : current.lostReason;
      if (status === "LOST" && !lostReason) return bad("Give a reason when marking a lead lost", 422);
      const phone = d.phone !== undefined ? d.phone || null : current.phone;
      const altPhone = d.altPhone !== undefined ? d.altPhone || null : current.altPhone;
      const email = d.email !== undefined ? d.email || null : current.email;
      if (!phone && !email) return bad("Give a phone number or an email so the lead can be contacted", 422);
      const contactChanged = normalizePhone(phone) !== normalizePhone(current.phone) || normalizePhone(altPhone) !== normalizePhone(current.altPhone)
        || normalizeEmail(email) !== normalizeEmail(current.email);
      if (isOpenLeadStatus(status) && (contactChanged || !isOpenLeadStatus(current.status)) && !bool(d.allowDuplicate)) {
        const [dup] = await findDuplicateLeads({ phone, altPhone, email }, id);
        if (dup) return duplicateResponse(dup);
      }
      const statusChanged = !!d.status && d.status !== current.status;
      // A date given here wins until the next activity or task event re-derives it; clearing it hands
      // the follow-up back to the lead's earliest open task (if any), so a dated task is never hidden.
      const nextFollowUpAt = followUpInput === null && isOpenLeadStatus(status) ? await earliestOpenTaskDue(id) : followUpInput;
      const data: Prisma.LeadUncheckedUpdateManyInput = {
        name: d.name, company: nullable(d.company), designation: nullable(d.designation), email: nullableEmail(d.email),
        phone: nullable(d.phone), altPhone: nullable(d.altPhone), website: nullable(d.website), industry: nullable(d.industry),
        source: nullable(d.source), rating: d.rating === undefined ? undefined : d.rating || null, status: d.status,
        value: d.value === undefined ? (body.value === "" || body.value === null ? null : undefined) : r2(d.value),
        annualRevenue: d.annualRevenue === undefined ? (body.annualRevenue === "" || body.annualRevenue === null ? null : undefined) : r2(d.annualRevenue),
        requirement: nullable(d.requirement), address: nullable(d.address),
        city: nullable(d.city), stateCode: d.stateCode, ownerId: d.ownerId, partyId: d.partyId,
        nextFollowUpAt,
        lostReason: status === "LOST" || status === "NOT_QUALIFIED" ? lostReason : statusChanged ? null : nullable(d.lostReason),
        notes: nullable(d.notes),
        ...(statusChanged && d.status === "CONTACTED" ? { lastContactedAt: new Date() } : {}),
      };
      const changes = diffFields(current, data, LEAD_AUDIT_KEYS);
      await prisma.$transaction(async (tx) => {
        if (statusChanged) {
          // Status claim: a concurrent status change in between loses instead of being overwritten.
          const claimed = await tx.lead.updateMany({ where: { id, status: current.status }, data });
          if (claimed.count !== 1) throw new HttpError(LEAD_CHANGED, 409);
        } else {
          await tx.lead.update({ where: { id }, data });
        }
        if (statusChanged) {
          await tx.crmActivity.create({ data: { type: "NOTE", subject: `Status: ${leadStatusLabel(current.status)} → ${leadStatusLabel(d.status!)}`, notes: d.status === "LOST" ? lostReason : null, leadId: id, userId: user.id } });
        }
        if (typeof d.partyId === "number" && d.partyId !== current.partyId) {
          // Deals raised from this lead before it had a customer now belong to that customer.
          const customerId = await leadCustomerId(id, tx);
          if (customerId) await adoptLeadCustomer(id, customerId, tx, user);
        }
        await audit(user.email, "UPDATE", "Lead", id, tx, { userId: user.id, details: hasChanges(changes) ? changes : undefined });
      });
      if (d.ownerId && d.ownerId !== current.ownerId && d.ownerId !== user.id) {
        await notifyUsers([d.ownerId], { type: "ASSIGNMENT", title: `Lead reassigned to you: ${d.name ?? current.name}`, link: `/crm/leads/${id}` });
      }
      return ok({ id });
    }
    case "deals": {
      const d = parseBody(dealSchema, body);
      if (d.name !== undefined && !d.name) return bad("Deal name cannot be empty", 422);
      await Promise.all([assertExists("party", d.partyId), assertExists("lead", d.leadId), assertExists("contact", d.contactId), assertUser(d.ownerId)]);
      const current = await prisma.deal.findUnique({ where: { id } });
      if (!current) return bad("Deal not found", 404);
      if (!crmCanEdit(user, current)) return denyEdit("deal");
      // A newly chosen customer must be an active customer (an unchanged legacy one is left alone).
      if (typeof d.partyId === "number" && d.partyId !== current.partyId) await assertDealCustomer(d.partyId);
      const finalSo = await dealFinalSalesOrder(current);
      let partyId = d.partyId === undefined ? current.partyId : d.partyId;
      const leadId = d.leadId === undefined ? current.leadId : d.leadId;
      const contactId = d.contactId === undefined ? current.contactId : d.contactId;
      // A deal linked to a lead that already has a customer belongs to that customer. An older deal whose
      // (unchanged) contact belongs to another customer stays as it is, so unrelated edits still save; a
      // final deal's record is not re-derived.
      if (!partyId && leadId && !finalSo) partyId = await leadCustomerId(leadId, prisma, contactId === current.contactId ? contactId : undefined);
      if (!partyId && !leadId) return bad("Link the deal to a customer or a lead", 422);
      await assertContactOfParty(contactId, partyId);
      let stage: DealStageKey = d.stage ?? current.stage;
      const lostReason = d.lostReason !== undefined ? d.lostReason || null : current.lostReason;
      const competitor = d.competitor !== undefined ? d.competitor || null : current.competitor;

      let quotationId: number | null | undefined;
      let quotationNumber: string | null = null;
      if (d.quotationId !== undefined) {
        quotationId = d.quotationId === null ? null : await quotationForDeal(d.quotationId, partyId);
        if (quotationId && quotationId !== current.quotationId) {
          quotationNumber = (await prisma.quotation.findUnique({ where: { id: quotationId }, select: { number: true } }))?.number ?? null;
          // Linking a quotation means a price quote is out: an earlier open stage moves to "Proposal".
          if (!d.stage && stageIndex(stage) < stageIndex("PROPOSAL")) stage = "PROPOSAL";
        }
      }
      const stageChanged = stage !== current.stage;
      if (finalSo && (stageChanged || partyId !== current.partyId || (quotationId !== undefined && quotationId !== current.quotationId))) {
        return bad(dealFinalMessage(current.number, finalSo.number), 409);
      }
      if (stage === "WON" && !partyId && (stageChanged || current.partyId)) return bad(DEAL_WON_NEEDS_PARTY, 422);
      if (stageChanged || isLostStage(stage)) checkClosingFields(stage, lostReason, competitor);

      const explicitProbability = d.probability !== undefined && d.probability !== "" ? d.probability : undefined;
      const probability = isClosedStage(stage) ? probabilityFor(stage, undefined)
        : explicitProbability !== undefined ? probabilityOf(explicitProbability, stage)
          : stageChanged ? defaultProbability(stage) : undefined;

      const data: Prisma.DealUncheckedUpdateManyInput = {
        name: d.name, partyId: partyId !== current.partyId ? partyId : d.partyId, leadId: d.leadId, contactId: d.contactId, stage: stageChanged ? stage : undefined,
        dealType: d.dealType === undefined ? undefined : d.dealType || null,
        value: d.value === undefined ? undefined : r2(d.value), probability,
        expectedCloseDate: dateOrNull(d.expectedCloseDate, "expected close date"), ownerId: d.ownerId, source: nullable(d.source),
        competitor: isLostStage(stage) ? (stage === "LOST_TO_COMPETITION" ? competitor : nullable(d.competitor)) : stageChanged ? null : nullable(d.competitor),
        lostReason: isLostStage(stage) ? lostReason : stageChanged ? null : nullable(d.lostReason),
        notes: nullable(d.notes), quotationId,
      };
      if (stageChanged) data.closedAt = isClosedStage(stage) ? new Date() : null;
      const changes = diffFields(current, data, DEAL_AUDIT_KEYS);
      await prisma.$transaction(async (tx) => {
        if (stageChanged) {
          // Stage claim: a concurrent stage move in between loses instead of being overwritten.
          const claimed = await tx.deal.updateMany({ where: { id, stage: current.stage }, data });
          if (claimed.count !== 1) throw new HttpError(DEAL_CHANGED, 409);
        } else {
          await tx.deal.update({ where: { id }, data });
        }
        if (quotationNumber) {
          await tx.crmActivity.create({ data: { type: "NOTE", subject: `Quotation ${quotationNumber} linked`, dealId: id, partyId, userId: user.id } });
        }
        if (stageChanged) {
          await tx.crmActivity.create({ data: { type: "NOTE", subject: `Stage: ${dealStageLabel(current.stage)} → ${dealStageLabel(stage)}`, notes: isLostStage(stage) ? lostReason : null, dealId: id, partyId, userId: user.id } });
        }
        await audit(user.email, stageChanged ? `UPDATE+STAGE:${stage}` : "UPDATE", "Deal", id, tx, { userId: user.id, details: hasChanges(changes) ? changes : undefined });
      });
      if (d.ownerId && d.ownerId !== current.ownerId && d.ownerId !== user.id) {
        await notifyUsers([d.ownerId], { type: "ASSIGNMENT", title: `Deal ${current.number} reassigned to you`, body: d.name ?? current.name, link: `/crm/deals/${id}` });
      }
      return ok({ id });
    }
    case "contacts": {
      const d = parseBody(contactSchema, body);
      if (d.name !== undefined && !d.name) return bad("Contact name cannot be empty", 422);
      checkContactFields(d.email, d.phone, d.altPhone);
      await Promise.all([assertExists("party", d.partyId), assertUser(d.ownerId)]);
      const current = await prisma.contact.findUnique({
        where: { id },
        select: {
          partyId: true, ownerId: true, phone: true, altPhone: true, email: true, name: true, designation: true, department: true,
          company: true, city: true, isPrimary: true,
        },
      });
      if (!current) return bad("Contact not found", 404);
      if (!crmCanEdit(user, current)) return denyEdit("contact");
      // A contact keeps at least one way to reach it (legacy contacts without any stay editable).
      const reachable = (p: string | null | undefined, a: string | null | undefined, e: string | null | undefined) => !!(p || a || e);
      const next = (v: string | undefined, cur: string | null) => (v === undefined ? cur : v || null);
      if (reachable(current.phone, current.altPhone, current.email)
        && !reachable(next(d.phone, current.phone), next(d.altPhone, current.altPhone), next(d.email, current.email))) {
        return bad("Give a phone number or an email so the contact can be reached", 422);
      }
      await prisma.$transaction(async (tx) => {
        const isPrimary = d.isPrimary === undefined ? undefined : bool(d.isPrimary);
        const partyId = d.partyId === undefined ? current.partyId : d.partyId;
        if (isPrimary && partyId) await tx.contact.updateMany({ where: { partyId, id: { not: id } }, data: { isPrimary: false } });
        const data: Prisma.ContactUncheckedUpdateInput = {
          name: d.name, designation: nullable(d.designation), department: nullable(d.department), email: nullableEmail(d.email),
          phone: nullable(d.phone), altPhone: nullable(d.altPhone), partyId: d.partyId, company: nullable(d.company),
          city: nullable(d.city), isPrimary: partyId ? isPrimary : isPrimary === undefined ? undefined : false, notes: nullable(d.notes), ownerId: d.ownerId,
        };
        await tx.contact.update({ where: { id }, data });
        // Same field diff as leads and deals, so a contact's history shows what changed.
        const changes = diffFields(current, data, CONTACT_AUDIT_KEYS);
        await audit(user.email, "UPDATE", "Contact", id, tx, { userId: user.id, details: hasChanges(changes) ? changes : undefined });
      });
      return ok({ id });
    }
    case "crm-tasks": {
      const d = parseBody(taskSchema, body);
      if (d.subject !== undefined && !d.subject) return bad("Task subject cannot be empty", 422);
      await Promise.all([
        assertUser(d.assignedToId), assertExists("lead", d.leadId), assertExists("deal", d.dealId),
        assertExists("contact", d.contactId), assertExists("party", d.partyId),
      ]);
      const current = await prisma.crmTask.findUnique({ where: { id } });
      if (!current) return bad("Task not found", 404);
      if (!crmCanEdit(user, { assignedToId: current.assignedToId, createdById: current.createdById })) return denyEdit("task");
      const startDate = d.startDate === undefined ? current.startDate : dateOrNull(d.startDate, "start date") ?? null;
      const dueDate = d.dueDate === undefined ? current.dueDate : dateOrNull(d.dueDate, "due date") ?? null;
      if (startDate && dueDate && startDate > dueDate) return bad("The due date can't be before the start date", 422);
      await prisma.$transaction(async (tx) => {
        const updated = await tx.crmTask.update({
          where: { id },
          data: {
            subject: d.subject, description: nullable(d.description), startDate: d.startDate === undefined ? undefined : startDate,
            dueDate: d.dueDate === undefined ? undefined : dueDate, priority: d.priority, type: d.type,
            status: d.status, assignedToId: d.assignedToId, leadId: d.leadId, dealId: d.dealId, contactId: d.contactId, partyId: d.partyId,
            ...(d.status && d.status !== current.status ? { completedAt: d.status === "COMPLETED" ? new Date() : null } : {}),
          },
        });
        // Rescheduled, closed or moved to another lead: the lead's next follow-up follows.
        await followUpAfterTaskChange(current, updated, tx);
        const changes = diffFields(current, updated, ["subject", "type", "status", "dueDate", "startDate", "priority", "assignedToId", "leadId", "dealId"]);
        await audit(user.email, "UPDATE", "CrmTask", id, tx, { userId: user.id, details: hasChanges(changes) ? changes : undefined });
      });
      if (d.assignedToId && d.assignedToId !== current.assignedToId && d.assignedToId !== user.id) {
        await notifyUsers([d.assignedToId], { type: "ASSIGNMENT", title: `CRM task assigned to you: ${d.subject ?? current.subject}`, link: `/crm/tasks/${id}` });
      }
      return ok({ id });
    }
  }
  return null;
}

async function quotationForDeal(quotationId: number, partyId: number | null, db: DbClient = prisma): Promise<number> {
  const q = await db.quotation.findUnique({ where: { id: quotationId }, select: { id: true, partyId: true } });
  if (!q) throw new HttpError("Quotation not found", 422);
  if (partyId && q.partyId !== partyId) throw new HttpError("The quotation belongs to a different customer than the deal", 422);
  return q.id;
}

/**
 * Round 6: GST details for a customer created by lead conversion. A GSTIN is checked (format, state,
 * check digit) and gives the state and PAN; its registration type defaults to REGULAR. Without a GSTIN
 * the customer stays UNREGISTERED unless another type that needs no GSTIN is picked.
 */
function convertGstOf(rawGstin: string | undefined, rawType: string | undefined) {
  const gstin = (rawGstin ?? "").trim().toUpperCase();
  const type = rawType || "";
  if (!gstin) {
    if (type && requiresGstin(type)) throw new HttpError(`GST registration "${gstRegTypeLabel(type)}" needs a GSTIN — enter it, or pick Unregistered`, 422);
    return { gstin: null, gstRegType: type || "UNREGISTERED", stateCode: null, pan: null };
  }
  const check = checkGstin(gstin);
  if (!check.ok) throw new HttpError(check.error, 422);
  if (type && !requiresGstin(type)) throw new HttpError(`GST registration "${gstRegTypeLabel(type)}" has no GSTIN — clear the GSTIN, or pick Regular, Composition or SEZ`, 422);
  return { gstin, gstRegType: type || "REGULAR", stateCode: check.stateCode, pan: check.pan };
}

/* ───────── actions: POST /:resource/:id/:action ───────── */

const leadStatusAction = z.object({ status: z.enum(LEAD_STATUS_KEYS), lostReason: text(500), nextFollowUpAt: dateRef });
const convertAction = z.object({
  createParty: flag, partyId: idRef, createContact: flag, dealName: text(200), value: money,
  expectedCloseDate: dateRef, stage: z.enum(DEAL_STAGE_KEYS).optional(), dealType: z.union([z.enum(DEAL_TYPE_KEYS), z.literal("")]).optional(),
  createDeal: flag,
  /** Opt-in: converting onto a SUPPLIER party makes it BOTH (needs parties write); otherwise suppliers are refused. */
  upgradeToBoth: flag,
  /** Round 6: GST details of a customer created here (blank GSTIN → UNREGISTERED). */
  gstin: text(15), gstRegType: z.union([z.enum(GST_REG_TYPES.map((t) => t.value) as [string, ...string[]]), z.literal("")]).optional(),
});
const dealStageAction = z.object({ stage: z.enum(DEAL_STAGE_KEYS), lostReason: text(500), competitor: text(200) });
const taskStatusAction = z.object({ status: z.enum(TASK_STATUS_KEYS) });

export async function crmAction(resource: string, id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response | null> {
  const key = `${resource}/${action}`;
  switch (key) {
    case "leads/status": {
      const d = parseBody(leadStatusAction, body);
      if (d.status === "CONVERTED") return bad("Use Convert to turn a lead into a deal / customer", 422);
      if (d.status === "LOST" && !d.lostReason) return bad("Give a reason when marking a lead lost", 422);
      const followUp = dateOrNull(d.nextFollowUpAt, "follow-up date");
      if (d.status === "CONTACT_IN_FUTURE" && !followUp) return bad("Pick the date to contact this lead again", 422);
      const lead = await prisma.lead.findUnique({ where: { id }, select: { status: true, ownerId: true, createdById: true, lostReason: true } });
      if (!lead) return bad("Lead not found", 404);
      if (!crmCanEdit(user, lead)) return denyEdit("lead");
      if (lead.status === "CONVERTED") return bad("Lead is already converted; work the deal instead", 409);
      if (lead.status === d.status && !followUp) return ok({ id });
      assertLeadTransition(lead.status, d.status, user, lead);
      const closing = d.status === "LOST" || d.status === "NOT_QUALIFIED";
      // An explicit date wins until the next activity or task event re-derives it; without one an open
      // lead falls back to its earliest open dated task, so a planned task is never hidden.
      const nextFollowUpAt = followUp ?? (isOpenLeadStatus(d.status) ? await earliestOpenTaskDue(id) : null);
      await prisma.$transaction(async (tx) => {
        // Status claim: only the status this decision was made on may change (a concurrent move loses).
        const claimed = await tx.lead.updateMany({
          where: { id, status: lead.status },
          data: {
            status: d.status,
            // Re-saving the same closed status (e.g. only to set a revisit date) keeps the recorded reason.
            lostReason: closing ? d.lostReason || (lead.status === d.status ? lead.lostReason : null) : null,
            nextFollowUpAt,
            ...(d.status === "CONTACTED" ? { lastContactedAt: new Date() } : {}),
          },
        });
        if (claimed.count !== 1) throw new HttpError(LEAD_CHANGED, 409);
        if (lead.status !== d.status) {
          await tx.crmActivity.create({ data: { type: "NOTE", subject: `Status: ${leadStatusLabel(lead.status)} → ${leadStatusLabel(d.status)}`, notes: d.lostReason || null, leadId: id, userId: user.id } });
        }
        await audit(user.email, `STATUS:${d.status}`, "Lead", id, tx, {
          userId: user.id,
          details: { from: lead.status, to: d.status, ...(d.lostReason ? { lostReason: d.lostReason } : {}), ...(followUp ? { nextFollowUpAt: followUp } : {}) },
        });
      });
      return ok({ id });
    }
    case "leads/convert": {
      const d = parseBody(convertAction, body);
      const createDeal = d.createDeal === undefined ? true : bool(d.createDeal);
      const result = await prisma.$transaction(async (tx) => {
        const lead = await tx.lead.findUnique({ where: { id } });
        if (!lead) throw new HttpError("Lead not found", 404);
        if (!crmCanEdit(user, lead)) throw new HttpError("Only the lead's owner, the user who created it, or a manager can convert it", 403);
        if (lead.status === "CONVERTED") throw new HttpError("Lead is already converted", 409);
        if (lead.status === "LOST" || lead.status === "NOT_QUALIFIED") throw new HttpError("Re-open the lead (change status) before converting it", 409);
        // Claim the lead first: of two conversions racing, the second finds it already converted.
        const claimed = await tx.lead.updateMany({ where: { id, status: lead.status }, data: { status: "CONVERTED", convertedAt: new Date() } });
        if (claimed.count !== 1) throw new HttpError("Lead is already converted or was changed just now; reload the page", 409);
        let partyId = d.partyId ?? lead.partyId ?? null;
        let contactId: number | null = null;
        let createdParty: { id: number; code: string } | null = null;
        let upgradedSupplier = false;
        if (partyId) {
          const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, code: true, name: true, type: true, isActive: true } });
          if (!party) throw new HttpError("Selected customer not found", 422);
          if (!party.isActive) throw new HttpError(`${party.name} (${party.code}) is inactive; reactivate it in the party master first`, 422);
          if (party.type === "SUPPLIER") {
            if (!bool(d.upgradeToBoth)) {
              throw new HttpError(`Link the lead to a customer, not a supplier — or tick "Also make this supplier a customer" to make ${party.name} customer and supplier`, 422);
            }
            if (!can(user.role, "parties", "write")) throw new HttpError("Making a supplier a customer needs write access to parties", 403);
            const upgraded = await tx.party.updateMany({ where: { id: party.id, type: "SUPPLIER" }, data: { type: "BOTH" } });
            if (upgraded.count === 1) {
              // Same diff format as a party-form edit, so the party's history shows SUPPLIER → BOTH.
              await auditMasterUpdate(tx, user, "Party", party.id, { type: "SUPPLIER" }, { type: "BOTH" }, ["type"]);
              upgradedSupplier = true;
            }
          }
        } else if (bool(d.createParty)) {
          const name = (lead.company || lead.name).trim();
          const wanted = name.toLowerCase();
          const sameName = (await tx.party.findMany({ select: { id: true, code: true, name: true } }))
            .find((p) => p.name.trim().toLowerCase() === wanted);
          if (sameName) throw new HttpError(`A party named "${sameName.name}" already exists (${sameName.code}) — link it instead of creating a duplicate`, 409);
          const gst = convertGstOf(d.gstin, d.gstRegType);
          if (gst.gstin) {
            const [taken] = await partiesUsingGstin(gst.gstin, null, tx);
            if (taken) throw new HttpError(`GSTIN ${gst.gstin} already belongs to ${taken.name} (${taken.code}) — link that customer instead`, 409);
          }
          const code = await nextPartyCode("CUSTOMER", tx);
          const party = await tx.party.create({
            data: {
              code, name, type: "CUSTOMER", email: lead.email, phone: lead.phone, altPhone: lead.altPhone,
              website: lead.website, contactPerson: lead.name, addressLine: lead.address, city: lead.city, stateCode: lead.stateCode,
              gstRegType: gst.gstRegType, salespersonId: lead.ownerId,
              ...(gst.gstin ? { gstin: gst.gstin, stateCode: gst.stateCode, panNo: gst.pan } : {}),
              remarks: `Created from CRM lead ${lead.number ?? `#${lead.id}`}`,
            },
          });
          partyId = party.id;
          createdParty = { id: party.id, code: party.code };
          await audit(user.email, "CREATE", "Party", party.id, tx, {
            userId: user.id,
            details: {
              code: party.code, name: party.name, type: "CUSTOMER", fromLeadId: lead.id,
              // Round 6: GST details only when given (the default stays UNREGISTERED without a GSTIN).
              ...(gst.gstin || gst.gstRegType !== "UNREGISTERED" ? { gstin: party.gstin, gstRegType: party.gstRegType } : {}),
            },
          });
        } else if (!createDeal) {
          throw new HttpError("Choose an existing customer, create a new one, or create a deal", 422);
        }
        // Deals raised from this lead before it had a customer belong to that customer now.
        if (partyId) await adoptLeadCustomer(lead.id, partyId, tx, user);
        if (partyId && (createdParty || d.createContact === undefined || bool(d.createContact))) {
          // Keep the lead's person as a contact of the customer (re-use a matching one).
          const email = normalizeEmail(lead.email);
          const phone = normalizePhone(lead.phone);
          const existing = (await tx.contact.findMany({ where: { partyId }, select: { id: true, name: true, email: true, phone: true } }))
            .find((c) => (email && normalizeEmail(c.email) === email) || (phone && normalizePhone(c.phone) === phone) || c.name.trim().toLowerCase() === lead.name.trim().toLowerCase());
          if (existing) contactId = existing.id;
          else {
            const hasPrimary = await tx.contact.count({ where: { partyId, isPrimary: true } });
            const contact = await tx.contact.create({
              data: {
                name: lead.name, designation: lead.designation, email: lead.email, phone: lead.phone, altPhone: lead.altPhone,
                partyId, city: lead.city, isPrimary: hasPrimary === 0, ownerId: lead.ownerId,
              },
            });
            contactId = contact.id;
          }
        }
        let deal: { id: number; number: string } | null = null;
        if (createDeal) {
          const stage = d.stage ?? "QUALIFIED";
          if (isClosedStage(stage)) throw new HttpError("A converted lead starts an open deal; close it from the deal page", 422);
          const number = await nextNumber("DEAL", tx);
          const value = r2(d.value ?? Number(lead.value ?? 0));
          deal = await tx.deal.create({
            data: {
              number, name: d.dealName || `${lead.company || lead.name} — ${lead.requirement?.slice(0, 60) || "opportunity"}`,
              partyId, leadId: lead.id, contactId, stage, dealType: d.dealType || (createdParty ? "NEW_BUSINESS" : "EXISTING_BUSINESS"),
              value, probability: defaultProbability(stage),
              expectedCloseDate: dateOrNull(d.expectedCloseDate, "expected close date") ?? null, ownerId: lead.ownerId ?? user.id,
              source: lead.source, createdById: user.id,
            },
            select: { id: true, number: true },
          });
          // Re-point the lead's open tasks to the deal so follow-ups continue there.
          await tx.crmTask.updateMany({ where: { leadId: lead.id, dealId: null }, data: { dealId: deal.id, partyId } });
          // Same details as a deal created on the deal form.
          await audit(user.email, "CREATE", "Deal", deal.id, tx, { userId: user.id, details: { stage, partyId, leadId: lead.id, value } });
        }
        await tx.lead.update({ where: { id: lead.id }, data: { status: "CONVERTED", convertedAt: new Date(), partyId, nextFollowUpAt: null } });
        await tx.crmActivity.create({
          data: {
            type: "NOTE",
            subject: deal ? `Converted to deal ${deal.number}` : "Converted to customer",
            notes: createdParty ? `New customer ${createdParty.code} created` : null,
            leadId: lead.id, dealId: deal?.id ?? null, partyId, contactId, userId: user.id,
          },
        });
        await audit(user.email, "CONVERT", "Lead", lead.id, tx, {
          userId: user.id,
          details: { from: lead.status, partyId, createdParty: createdParty?.code ?? null, upgradedSupplier, dealId: deal?.id ?? null, deal: deal?.number ?? null },
        });
        return { dealId: deal?.id ?? null, dealNumber: deal?.number ?? null, partyId, partyCode: createdParty?.code ?? null, contactId, upgradedSupplier };
      });
      return ok(result);
    }
    case "deals/stage": {
      const d = parseBody(dealStageAction, body);
      const deal = await prisma.deal.findUnique({
        where: { id },
        select: { stage: true, number: true, ownerId: true, createdById: true, name: true, partyId: true, leadId: true, contactId: true, competitor: true, quotationId: true },
      });
      if (!deal) return bad("Deal not found", 404);
      if (!crmCanEdit(user, deal)) return denyEdit("deal");
      if (deal.stage === d.stage) return ok({ id });
      // A deal raised before its lead was converted belongs to the lead's customer; it is adopted on this move
      // (same rule as the deal form), so such a deal can still be won.
      const partyId = await dealCustomerId(deal);
      const adopted = partyId !== deal.partyId;
      await assertDealStageChange(deal, d.stage, partyId);
      checkClosingFields(d.stage, d.lostReason, d.competitor);
      await prisma.$transaction(async (tx) => {
        // Stage claim: a concurrent stage move in between loses instead of being overwritten.
        const claimed = await tx.deal.updateMany({
          where: { id, stage: deal.stage, ...(adopted ? { partyId: null } : {}) },
          data: {
            stage: d.stage, probability: probabilityFor(d.stage, undefined),
            closedAt: isClosedStage(d.stage) ? new Date() : null,
            lostReason: isLostStage(d.stage) ? d.lostReason || null : null,
            competitor: d.stage === "LOST_TO_COMPETITION" ? d.competitor || null : isLostStage(d.stage) ? deal.competitor : null,
            ...(adopted ? { partyId } : {}),
          },
        });
        if (claimed.count !== 1) throw new HttpError(DEAL_CHANGED, 409);
        await tx.crmActivity.create({ data: { type: "NOTE", subject: `Stage: ${dealStageLabel(deal.stage)} → ${dealStageLabel(d.stage)}`, notes: d.lostReason || null, dealId: id, partyId, userId: user.id } });
        await audit(user.email, `STAGE:${d.stage}`, "Deal", id, tx, {
          userId: user.id,
          details: {
            from: deal.stage, to: d.stage, ...(d.lostReason ? { lostReason: d.lostReason } : {}), ...(d.competitor ? { competitor: d.competitor } : {}),
            ...(adopted ? { partyId } : {}),
          },
        });
      });
      if (deal.ownerId && deal.ownerId !== user.id && isClosedStage(d.stage)) {
        await notifyUsers([deal.ownerId], { type: "INFO", title: `Deal ${deal.number} marked ${dealStageLabel(d.stage)}`, body: deal.name, link: `/crm/deals/${id}` });
      }
      return ok({ id });
    }
    case "crm-tasks/status": {
      const d = parseBody(taskStatusAction, body);
      const task = await prisma.crmTask.findUnique({ where: { id } });
      if (!task) return bad("Task not found", 404);
      if (!crmCanEdit(user, { assignedToId: task.assignedToId, createdById: task.createdById })) return denyEdit("task");
      if (task.status === d.status) return ok({ id });
      await prisma.$transaction(async (tx) => {
        const updated = await tx.crmTask.update({ where: { id }, data: { status: d.status, completedAt: d.status === "COMPLETED" ? new Date() : null } });
        // Done / deferred / re-opened: the lead's next follow-up follows.
        await followUpAfterTaskChange(task, updated, tx);
        if (d.status === "COMPLETED" && (task.leadId || task.dealId || task.contactId || task.partyId)) {
          await tx.crmActivity.create({
            data: { type: "NOTE", subject: `Task completed: ${task.subject}`, leadId: task.leadId, dealId: task.dealId, contactId: task.contactId, partyId: task.partyId, userId: user.id },
          });
        }
        await audit(user.email, `STATUS:${d.status}`, "CrmTask", id, tx, { userId: user.id, details: { from: task.status, to: d.status } });
      });
      if (task.createdById && task.createdById !== user.id && d.status === "COMPLETED") {
        await notifyUsers([task.createdById], { type: "INFO", title: `Task completed: ${task.subject}`, link: `/crm/tasks/${id}` });
      }
      return ok({ id });
    }
    default:
      return null;
  }
}

/* ───────── delete (routed from ext/crm.ts) ───────── */

export async function deleteCrmTask(id: number, user: SessionUser): Promise<Response> {
  const task = await prisma.crmTask.findUnique({ where: { id }, select: { id: true, createdById: true, subject: true, leadId: true, status: true, dueDate: true } });
  if (!task) return bad("Task not found", 404);
  if (!isCrmManager(user.role) && task.createdById !== user.id) return bad("Only the task's creator or a manager can delete it", 403);
  await prisma.$transaction(async (tx) => {
    await tx.crmTask.delete({ where: { id } });
    // A deleted open task is no longer a follow-up of its lead.
    await followUpAfterTaskChange(task, null, tx);
    await audit(user.email, "DELETE", "CrmTask", id, tx, { userId: user.id, details: { subject: task.subject, status: task.status, dueDate: task.dueDate, leadId: task.leadId } });
  });
  return ok({ id });
}

export async function deleteCrmActivity(id: number, user: SessionUser): Promise<Response> {
  const act = await prisma.crmActivity.findUnique({ where: { id }, select: { id: true, userId: true, type: true, subject: true, leadId: true, dealId: true } });
  if (!act) return bad("Activity not found", 404);
  if (!isCrmManager(user.role) && act.userId !== user.id) return bad("Only the person who logged the activity or a manager can delete it", 403);
  if (act.type === "NOTE" && !act.userId && !isCrmManager(user.role)) return bad("System history entries can only be removed by a manager", 403);
  await prisma.$transaction(async (tx) => {
    await tx.crmActivity.delete({ where: { id } });
    // Re-derive the lead's follow-up against its open tasks (an activity keeps no date of its own).
    if (act.leadId) await recomputeLeadFollowUp(act.leadId, tx);
    await audit(user.email, "DELETE", "CrmActivity", id, tx, { userId: user.id, details: { type: act.type, subject: act.subject, leadId: act.leadId, dealId: act.dealId } });
  });
  return ok({ id });
}

/**
 * Quotation → sales order conversion closes the linked open deals as WON (called inside that
 * transaction). A deal still without a customer takes the quotation's customer, so a won deal always
 * has one; from here on the deal is final (dealFinalSalesOrder).
 */
export async function markDealsWonForQuotation(quotationId: number, db: DbClient, userId?: number): Promise<void> {
  const deals = await db.deal.findMany({ where: { quotationId, stage: { in: OPEN_DEAL_STAGES } }, select: { id: true, stage: true, partyId: true } });
  if (!deals.length) return;
  const quotation = await db.quotation.findUnique({ where: { id: quotationId }, select: { partyId: true, number: true } });
  // The acting user, when that row exists (a stale session id must not fail the conversion on a foreign key).
  const actor = userId ? await db.user.findUnique({ where: { id: userId }, select: { id: true, email: true } }) : null;
  for (const deal of deals) {
    const partyId = deal.partyId ?? quotation?.partyId ?? null;
    await db.deal.update({
      where: { id: deal.id },
      data: { stage: "WON", probability: 100, closedAt: new Date(), lostReason: null, competitor: null, ...(deal.partyId ? {} : { partyId }) },
    });
    await db.crmActivity.create({ data: { type: "NOTE", subject: `Stage: ${dealStageLabel(deal.stage)} → Won (quotation converted to sales order)`, dealId: deal.id, partyId, userId: actor?.id ?? null } });
    // Same audit trail as a manual stage move, so "who won this deal" is answerable from the audit log.
    await audit(actor?.email ?? "system", "STAGE:WON", "Deal", deal.id, db, {
      userId: actor?.id ?? null,
      details: { from: deal.stage, to: "WON", quotationId, quotation: quotation?.number ?? null, ...(deal.partyId ? {} : { partyId }) },
    });
  }
}
