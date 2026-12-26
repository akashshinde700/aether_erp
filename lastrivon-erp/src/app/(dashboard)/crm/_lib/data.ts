import { prisma } from "@/lib/db";
import { businessDay, todayISO } from "@/lib/format";
import { OPEN_DEAL_STAGES, OPEN_LEAD_STATUSES, STALE_LEAD_DAYS, leadStatusLabel } from "@/lib/crm";
import { STATE_OPTIONS } from "@/lib/partyMaster";
import type { ComboOption } from "@/components/crm/Combo";

/** Server-side helpers shared by the CRM pages (option lists, date windows, query params). */

const DAY = 86_400_000;

/**
 * Date windows in the business calendar. Date-only fields (due / follow-up / close dates)
 * are stored at UTC midnight of their IST day, so "today" is businessDay().
 */
export function dayBounds(now: Date = new Date()) {
  const today = businessDay(now);
  return {
    today,
    tomorrow: new Date(today.getTime() + DAY),
    /** exclusive end of "the next 7 days" (today + 7 days inclusive) */
    in7: new Date(today.getTime() + 8 * DAY),
    weekEnd: new Date(today.getTime() + 7 * DAY),
    staleBefore: new Date(now.getTime() - STALE_LEAD_DAYS * DAY),
  };
}

/** The instant `days` ago (for "changed in the last N days" filters). */
export function instantDaysAgo(days: number): Date {
  return new Date(Date.now() - days * DAY);
}

/** YYYY-MM-DD (IST) `days` from today, e.g. a form's default due date. */
export function isoDaysFromToday(days: number): string {
  return todayISO(new Date(Date.now() + days * DAY));
}

/** First value of each query param as a plain record. */
export function spRecord(sp: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sp)) {
    const s = Array.isArray(v) ? v[0] : v;
    if (s) out[k] = s;
  }
  return out;
}

export function posIntOrNull(v: string | undefined): number | null {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Internal users who can own CRM records (CRM roles only). */
export async function crmUserOptions(): Promise<ComboOption[]> {
  const users = await prisma.user.findMany({
    where: { isActive: true, role: { in: ["ADMIN", "MANAGER", "STAFF"] } },
    select: { id: true, name: true, role: true },
    orderBy: { name: "asc" },
  });
  return users.map((u) => ({ value: String(u.id), label: u.name, sub: u.role.toLowerCase() }));
}

/** Active SUPPLIER-only parties (the convert dialog offers them when the user may make a supplier a customer too). */
export async function supplierOptions(): Promise<ComboOption[]> {
  const parties = await prisma.party.findMany({
    where: { type: "SUPPLIER", isActive: true },
    select: { id: true, code: true, name: true, city: true },
    orderBy: { name: "asc" },
  });
  return parties.map((p) => ({ value: String(p.id), label: p.name, sub: [p.code, p.city, "supplier"].filter(Boolean).join(" · ") }));
}

/**
 * The customer a new deal may be prefilled with (crm/deals/new ?partyId= or the lead's customer):
 * it must exist, be active and be a CUSTOMER / BOTH party. Anything else is ignored and explained;
 * an unusable link falls back to the lead's own customer when that one is usable.
 */
export async function resolveDealPrefillParty(
  partyParam: number | null,
  leadPartyId: number | null,
  db: Pick<typeof prisma, "party"> = prisma,
): Promise<{ partyId: number | null; notice: string | null }> {
  const wanted = partyParam ?? leadPartyId;
  if (!wanted) return { partyId: null, notice: null };
  const from = partyParam ? "The customer in the link" : "The lead's customer";
  const p = await db.party.findUnique({ where: { id: wanted }, select: { id: true, code: true, name: true, type: true, isActive: true } });
  const problem = !p ? `${from} (#${wanted}) was not found`
    : p.type === "SUPPLIER" ? `${p.name} (${p.code}) is a supplier, not a customer`
      : !p.isActive ? `${p.name} (${p.code}) is inactive` : null;
  if (p && !problem) return { partyId: p.id, notice: null };
  if (partyParam && leadPartyId && leadPartyId !== partyParam) {
    const lead = await resolveDealPrefillParty(null, leadPartyId, db);
    if (lead.partyId) return { partyId: lead.partyId, notice: `${problem}, so the lead's customer is preselected instead.` };
  }
  return { partyId: null, notice: p ? `${problem}, so it is not preselected.` : `${problem}, so no customer is preselected.` };
}

export async function customerOptions(): Promise<ComboOption[]> {
  const parties = await prisma.party.findMany({
    where: { type: { in: ["CUSTOMER", "BOTH"] }, isActive: true },
    select: { id: true, code: true, name: true, city: true },
    orderBy: { name: "asc" },
  });
  return parties.map((p) => ({ value: String(p.id), label: p.name, sub: [p.code, p.city].filter(Boolean).join(" · ") }));
}

/** Open leads (plus any ids that must stay selectable, e.g. the current link on an edit form). */
export async function leadOptions(includeIds: (number | null | undefined)[] = []): Promise<ComboOption[]> {
  const ids = includeIds.filter((x): x is number => !!x);
  const leads = await prisma.lead.findMany({
    where: { OR: [{ status: { in: OPEN_LEAD_STATUSES } }, ...(ids.length ? [{ id: { in: ids } }] : [])] },
    select: { id: true, number: true, name: true, company: true, status: true, partyId: true },
    orderBy: { createdAt: "desc" },
    take: 1000,
  });
  return leads.map((l) => ({ value: String(l.id), label: l.company ? `${l.name} — ${l.company}` : l.name, sub: `Lead ${l.number ?? `#${l.id}`} · ${leadStatusLabel(l.status)}` }));
}

export async function dealOptions(includeIds: (number | null | undefined)[] = []): Promise<ComboOption[]> {
  const ids = includeIds.filter((x): x is number => !!x);
  const deals = await prisma.deal.findMany({
    where: { OR: [{ stage: { in: OPEN_DEAL_STAGES } }, ...(ids.length ? [{ id: { in: ids } }] : [])] },
    select: { id: true, number: true, name: true, partyId: true, party: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
    take: 1000,
  });
  return deals.map((d) => ({ value: String(d.id), label: `${d.number} · ${d.name}`, sub: d.party?.name ?? undefined, group: d.partyId ? String(d.partyId) : undefined }));
}

/** Contacts with `group` = their customer id, for pickers filtered by the chosen customer. */
export async function contactOptions(): Promise<ComboOption[]> {
  const contacts = await prisma.contact.findMany({
    select: { id: true, name: true, designation: true, company: true, partyId: true, party: { select: { name: true } } },
    orderBy: { name: "asc" },
    take: 3000,
  });
  return contacts.map((c) => ({
    value: String(c.id),
    label: c.name,
    sub: [c.designation, c.party?.name ?? c.company].filter(Boolean).join(" · ") || undefined,
    group: c.partyId ? String(c.partyId) : undefined,
  }));
}

export const STATE_COMBO: ComboOption[] = STATE_OPTIONS.map((s) => ({ value: String(s.value), label: s.label }));

/** "2026-12-24" for a stored date-only value (UTC midnight), "" for none. */
export function dateInput(d: Date | null | undefined): string {
  return d ? d.toISOString().slice(0, 10) : "";
}

/** wa.me link for an Indian mobile number (null when it isn't a 10-digit mobile). */
export function whatsappHref(phone: string | null | undefined, text?: string): string | null {
  const digits = String(phone ?? "").replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "").replace(/^0(?=\d{10}$)/, "");
  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return `https://wa.me/91${digits}${text ? `?text=${encodeURIComponent(text)}` : ""}`;
}
