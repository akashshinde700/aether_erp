import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { bad, ok, posInt } from "@/lib/api";
import { normalizeEmail, normalizePhone } from "@/lib/crm";
import { deleteCrmActivity, deleteCrmTask, findDuplicateLeads } from "@/server/api/crm";
import type { ApiExtension } from "./types";

/**
 * Extra CRM endpoints beyond the core handlers in server/api/crm.ts:
 *  GET    /crm-duplicates?phone=&altPhone=&email=&excludeId=  → open leads, customers and contacts with the same phone / email
 *  DELETE /crm-tasks/:id                                       → creator or manager
 *  DELETE /crm-activities/:id                                  → author or manager
 */
export const crmExt: ApiExtension = {
  name: "crm",

  permission(method, segments) {
    const [a, b, c] = segments;
    if (method === "GET" && a === "crm-duplicates" && !b) return { kind: "module", module: "crm", action: "read" };
    if (method === "DELETE" && (a === "crm-tasks" || a === "crm-activities") && b && !c) return { kind: "module", module: "crm", action: "write" };
    return undefined;
  },

  async get(req: NextRequest, segments) {
    const [a, b] = segments;
    if (a !== "crm-duplicates" || b) return null;
    const sp = req.nextUrl.searchParams;
    const phone = sp.get("phone") ?? "";
    const altPhone = sp.get("altPhone") ?? "";
    const email = sp.get("email") ?? "";
    const excludeId = posInt(sp.get("excludeId")) ?? undefined;
    return ok(await crmMatches({ phone, altPhone, email }, excludeId));
  },

  async del(_req, segments, user) {
    const [a, b, c] = segments;
    if (!b || c) return null;
    if (a !== "crm-tasks" && a !== "crm-activities") return null;
    const id = posInt(b);
    if (!id) return bad("Invalid record id");
    return a === "crm-tasks" ? deleteCrmTask(id, user) : deleteCrmActivity(id, user);
  },
};

type Match = { id: number; name: string; sub: string | null; matchedOn: "phone" | "email" };

/** Everything CRM-side that already knows this phone / email: open leads, customers, contacts. */
export async function crmMatches(input: { phone?: string; altPhone?: string; email?: string }, excludeLeadId?: number) {
  const phones = new Set([input.phone, input.altPhone].map((p) => normalizePhone(p)).filter(Boolean));
  const email = normalizeEmail(input.email);
  if (!phones.size && !email) return { leads: [], parties: [], contacts: [] };
  const hit = (emails: (string | null)[], nums: (string | null)[]): Match["matchedOn"] | null => {
    if (email && emails.some((e) => normalizeEmail(e) === email)) return "email";
    if (nums.some((n) => { const v = normalizePhone(n); return !!v && phones.has(v); })) return "phone";
    return null;
  };
  const [leads, parties, contacts] = await Promise.all([
    findDuplicateLeads(input, excludeLeadId),
    prisma.party.findMany({
      where: { OR: [{ phone: { not: null } }, { mobile: { not: null } }, { altPhone: { not: null } }, { email: { not: null } }] },
      select: { id: true, code: true, name: true, type: true, phone: true, mobile: true, altPhone: true, email: true },
    }),
    prisma.contact.findMany({
      where: { OR: [{ phone: { not: null } }, { altPhone: { not: null } }, { email: { not: null } }] },
      select: { id: true, name: true, phone: true, altPhone: true, email: true, party: { select: { name: true } } },
    }),
  ]);
  const partyMatches: Match[] = [];
  for (const p of parties) {
    const on = hit([p.email], [p.phone, p.mobile, p.altPhone]);
    if (on) partyMatches.push({ id: p.id, name: p.name, sub: `${p.code} · ${p.type.toLowerCase()}`, matchedOn: on });
  }
  const contactMatches: Match[] = [];
  for (const c of contacts) {
    const on = hit([c.email], [c.phone, c.altPhone]);
    if (on) contactMatches.push({ id: c.id, name: c.name, sub: c.party?.name ?? null, matchedOn: on });
  }
  return { leads: leads.slice(0, 5), parties: partyMatches.slice(0, 5), contacts: contactMatches.slice(0, 5) };
}
