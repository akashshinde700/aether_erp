/**
 * `?partyId=` / `?dealId=` / `?itemId=` prefill for the new-document pages that Party 360, a CRM
 * deal or an item page link to. Pure rules (unit tested in tests/integration-prefill.test.ts) plus
 * small Prisma loaders that take the client as an argument.
 *
 * Server-side only: page server components call these; client components never import this file.
 */
import { posInt } from "@/lib/api";
import type { DbClient } from "@/lib/db";
import { CLOSED_DEAL_STAGES, DEAL_STAGES, crmCanEdit, dealStageLabel } from "@/lib/crm";

/** A search-param value as Next.js passes it to a page. */
export type SearchParam = string | string[] | null | undefined;

/** First value of a search param (`?a=1&a=2` → "1"). */
export function firstParam(v: SearchParam): string | undefined {
  const s = Array.isArray(v) ? v[0] : v;
  return s ?? undefined;
}

/** Record id from a search param: a positive safe integer (posInt), else null. */
export function paramId(v: SearchParam): number | null {
  const s = firstParam(v);
  return s === undefined ? null : posInt(s);
}

/* ───────── party ───────── */

export type PrefillRole = "customer" | "supplier" | "any";

/** Party types a form accepts as its counterparty: sales documents take customers, purchase documents suppliers. */
export const PREFILL_PARTY_TYPES: Readonly<Record<PrefillRole, readonly string[]>> = {
  customer: ["CUSTOMER", "BOTH"],
  supplier: ["SUPPLIER", "BOTH"],
  any: ["CUSTOMER", "SUPPLIER", "BOTH"],
};

export type PrefillPartyFields = { id: number; type: string; isActive: boolean };

/** A party may be preselected only when it exists, is active and has a type the form accepts. */
export function partyFitsPrefill(party: PrefillPartyFields | null | undefined, role: PrefillRole): boolean {
  return !!party && party.isActive && PREFILL_PARTY_TYPES[role].includes(party.type);
}

/**
 * The party to preselect for `?partyId=`, looked up in the parties the form already offers (so a
 * preselected id is always one of its options). null when the id is invalid, unknown, inactive or
 * of a type the form does not accept — the form then opens as it does without the parameter.
 */
export function pickPrefillParty<P extends PrefillPartyFields>(raw: SearchParam, parties: readonly P[], role: PrefillRole): P | null {
  const id = paramId(raw);
  if (id === null) return null;
  const party = parties.find((p) => p.id === id);
  return party && partyFitsPrefill(party, role) ? party : null;
}

export type PrefillParty = { id: number; code: string; name: string; type: string; isActive: boolean; city: string | null };

/** DB lookup for forms whose option lists carry no party type / status (e.g. the CRM pickers). */
export async function loadPrefillParty(db: DbClient, raw: SearchParam, role: PrefillRole): Promise<PrefillParty | null> {
  const id = paramId(raw);
  if (id === null) return null;
  const party = await db.party.findUnique({
    where: { id },
    select: { id: true, code: true, name: true, type: true, isActive: true, city: true },
  });
  return party && partyFitsPrefill(party, role) ? party : null;
}

export type PartyPickerOption = { value: string; label: string; sub?: string };

/**
 * Keep a linked party selectable in a picker that lists customers only (e.g. a task for a supplier
 * opened from its Party 360 page): appended when missing, so the form shows what it will save.
 */
export function withPartyOption<O extends PartyPickerOption>(
  options: readonly O[],
  party: { id: number; name: string; code: string; type: string; isActive?: boolean; city?: string | null } | null | undefined,
): (O | PartyPickerOption)[] {
  if (!party || options.some((o) => o.value === String(party.id))) return [...options];
  const sub = [
    party.code, party.type === "CUSTOMER" ? null : party.type.toLowerCase(), party.isActive === false ? "inactive" : null, party.city,
  ].filter(Boolean).join(" · ");
  return [...options, { value: String(party.id), label: party.name, sub: sub || undefined }];
}

/**
 * PaymentAllocForm starts on the customer of the first open invoice: list the prefilled customer's
 * invoices first (the order is otherwise kept) so the receipt opens on that customer.
 */
export function invoicesForPartyFirst<I extends { partyId: number }>(invoices: readonly I[], partyId: number | null | undefined): I[] {
  if (!partyId) return [...invoices];
  return [...invoices.filter((i) => i.partyId === partyId), ...invoices.filter((i) => i.partyId !== partyId)];
}

/* ───────── item ("Quote this item") ───────── */

export type PrefillItemFields = { id: number; name: string; isActive: boolean; saleRate: number | null };
export type PrefilledItemLine = { itemId: number; description: string; qty: string; rate: number };

/** `?itemId=`: one line with the active item, its name and sale rate; the quantity is left to the user. */
export function prefillItemLine(raw: SearchParam, items: readonly PrefillItemFields[]): PrefilledItemLine | null {
  const id = paramId(raw);
  if (id === null) return null;
  const item = items.find((i) => i.id === id);
  if (!item || !item.isActive) return null;
  return { itemId: item.id, description: item.name, qty: "", rate: Number(item.saleRate ?? 0) || 0 };
}

/* ───────── deal → quotation ───────── */

export type PrefillDeal = {
  id: number; number: string; name: string; stage: string;
  partyId: number | null; ownerId: number | null; createdById: number | null; quotationId: number | null;
  party: { id: number; name: string; type: string; isActive: boolean } | null;
  quotation: { id: number; number: string } | null;
};

export async function loadPrefillDeal(db: DbClient, raw: SearchParam): Promise<PrefillDeal | null> {
  const id = paramId(raw);
  if (id === null) return null;
  return db.deal.findUnique({
    where: { id },
    select: {
      id: true, number: true, name: true, stage: true, partyId: true, ownerId: true, createdById: true, quotationId: true,
      party: { select: { id: true, name: true, type: true, isActive: true } },
      quotation: { select: { id: true, number: true } },
    },
  });
}

export type DealQuotationPlan = {
  /** Customer the quotation form preselects: the deal's customer when it can be quoted. */
  partyId: number | null;
  /** After the quotation is saved, link it to the deal (PUT /api/deals/:id { quotationId }) and open the deal. */
  link: boolean;
  /** Linking moves the deal to "Proposal" (it is at an earlier open stage). */
  movesToProposal: boolean;
  /** Why the customer is not preselected or the quotation will not be linked, and what the link replaces. */
  notes: string[];
};

const stageAt = (stage: string) => DEAL_STAGES.findIndex((s) => s.key === stage);

type DealLinkFields = Pick<PrefillDeal, "stage" | "partyId" | "ownerId" | "createdById"> & { party: { name: string; type: string } | null };

const supplierDealNote = (name: string) => `${name} is a supplier, not a customer, so it cannot be quoted and the quotation will not be linked to the deal.`;

/**
 * Why a quotation cannot be linked to this deal (null = it can). The deal must be open (a won or
 * lost deal keeps its quotation), the viewer must be allowed to change it (same rule as
 * PUT /api/deals/:id), and that API accepts only a quotation of the deal's own customer — so a deal
 * whose party is a supplier never gets one, and `quotationPartyId` (once the quotation exists) must
 * be the deal's customer.
 */
export function dealLinkBlocker(
  deal: DealLinkFields,
  viewer: { id: number; role: string },
  opts: { canWriteCrm: boolean; quotationPartyId?: number | null },
): string | null {
  if ((CLOSED_DEAL_STAGES as readonly string[]).includes(deal.stage)) {
    return `The deal is ${dealStageLabel(deal.stage).toLowerCase()}, so the quotation will not be linked to it.`;
  }
  if (!opts.canWriteCrm) return "Your role cannot change CRM deals, so the quotation will not be linked to the deal.";
  if (!crmCanEdit(viewer, deal)) return "Only the deal's owner, its creator or a manager can change the deal, so the quotation will not be linked to it.";
  if (deal.party?.type === "SUPPLIER") return supplierDealNote(deal.party.name);
  if (opts.quotationPartyId != null && deal.partyId != null && opts.quotationPartyId !== deal.partyId) {
    return `The quotation is for a different customer than the deal${deal.party ? ` (${deal.party.name})` : ""} — a deal can only be linked to a quotation of its own customer.`;
  }
  return null;
}

/**
 * What /quotations/new does with `?dealId=`. The deal's customer wins over `?partyId=` (the deal API
 * only links a quotation of the deal's own customer); a deal without a customer keeps the
 * `?partyId=` prefill. Whether the saved quotation is linked follows dealLinkBlocker.
 */
export function planDealQuotation(
  deal: PrefillDeal,
  viewer: { id: number; role: string },
  opts: { canWriteCrm: boolean; fallbackPartyId?: number | null },
): DealQuotationPlan {
  const notes: string[] = [];
  let partyId: number | null = null;
  if (!deal.party) partyId = opts.fallbackPartyId ?? null;
  else if (partyFitsPrefill(deal.party, "customer")) partyId = deal.party.id;
  else notes.push(deal.party.type === "SUPPLIER" ? supplierDealNote(deal.party.name) : `The deal's customer ${deal.party.name} is inactive — reactivate it to quote.`);
  const blocker = dealLinkBlocker(deal, viewer, { canWriteCrm: opts.canWriteCrm });
  if (blocker && !notes.includes(blocker)) notes.push(blocker);
  const link = blocker === null;
  if (link && deal.quotation) notes.push(`It replaces ${deal.quotation.number} as the deal's quotation.`);
  return { partyId, link, movesToProposal: link && stageAt(deal.stage) < stageAt("PROPOSAL"), notes };
}

/** How long after saving a quotation its "link to the deal" step still runs on its own. */
export const DEAL_LINK_WINDOW_MS = 15 * 60_000;

/**
 * Quotations have no createdAt / createdBy: the CREATE audit row tells who saved it and when.
 * The deal-link step runs on its own only right after this user saved the quotation, so an old or
 * shared link-step URL (history, bookmarks, page sweeps) never re-links anything.
 */
export async function createdRecentlyBy(
  db: DbClient, entity: string, entityId: number, userEmail: string,
  windowMs: number = DEAL_LINK_WINDOW_MS, now: number = Date.now(),
): Promise<boolean> {
  const row = await db.auditLog.findFirst({
    where: { entity, entityId, action: "CREATE", userEmail },
    orderBy: { id: "desc" },
    select: { createdAt: true },
  });
  if (!row) return false;
  const age = now - row.createdAt.getTime();
  return age >= -60_000 && age <= windowMs;
}

export type DealLinkStep =
  | { kind: "notFound" }
  | { kind: "redirect"; to: string }
  | {
    kind: "link" | "blocked";
    dealId: number; dealLabel: string; quotation: { id: number; number: string };
    /** Why the link is not attempted (kind "blocked"); null when the step sends the PUT. */
    reason: string | null;
  };

/**
 * /quotations/new/deal/<dealId>/<quotationId>, the step after saving a quotation for a deal.
 * An already linked quotation opens the deal; a stale or shared URL, a missing deal or no CRM
 * access just opens the quotation. Otherwise the rules are checked again at link time (the deal
 * may have been won or reassigned while the form was open, or another customer chosen in it): a
 * "blocked" step explains why without calling the API, a "link" step sends PUT /api/deals/:id.
 */
export async function resolveDealLinkStep(
  db: DbClient,
  viewer: { id: number; role: string; email: string },
  raw: { dealId: SearchParam; quotationId: SearchParam },
  opts: { canReadCrm: boolean; canWriteCrm: boolean; now?: number },
): Promise<DealLinkStep> {
  const dealId = paramId(raw.dealId);
  const quotationId = paramId(raw.quotationId);
  if (!dealId || !quotationId) return { kind: "notFound" };
  const quotation = await db.quotation.findUnique({ where: { id: quotationId }, select: { id: true, number: true, partyId: true } });
  if (!quotation) return { kind: "notFound" };
  const openQuotation: DealLinkStep = { kind: "redirect", to: `/quotations/${quotation.id}` };
  if (!opts.canReadCrm) return openQuotation;
  const deal = await loadPrefillDeal(db, String(dealId));
  if (!deal) return openQuotation;
  if (deal.quotationId === quotation.id) return { kind: "redirect", to: `/crm/deals/${deal.id}` };
  if (!(await createdRecentlyBy(db, "Quotation", quotation.id, viewer.email, DEAL_LINK_WINDOW_MS, opts.now))) return openQuotation;
  const reason = dealLinkBlocker(deal, viewer, { canWriteCrm: opts.canWriteCrm, quotationPartyId: quotation.partyId });
  return {
    kind: reason ? "blocked" : "link",
    dealId: deal.id, dealLabel: `${deal.number} — ${deal.name}`, quotation: { id: quotation.id, number: quotation.number },
    reason,
  };
}
