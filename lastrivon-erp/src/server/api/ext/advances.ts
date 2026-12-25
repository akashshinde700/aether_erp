import type { AdvanceStatus } from "@prisma/client";
import { bad, ok, posInt } from "@/lib/api";
import { ADVANCE_STATUS_LABELS, money2, parseDirection } from "@/lib/advances";
import type { ApiExtension } from "./types";
import {
  adjustTargets, advanceAction, advanceSummary, assertAdvanceAccess, createAdvance, listAdvances, loadAdvance,
  partyAdvanceContext, updateAdvance,
} from "../advances";

const RESOURCE = "advances";
const ACTIONS = new Set(["adjust", "refund", "cancel", "reverse-adjustment"]);
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;

function statusParam(v: string | null): AdvanceStatus | null {
  const s = (v ?? "").trim().toUpperCase();
  return s && s in ADVANCE_STATUS_LABELS ? (s as AdvanceStatus) : null;
}

/**
 * Party advances received and paid: adjust against invoices / vendor bills, refunds, journals
 * (module "advances"; pages /advances). Models PartyAdvance, AdvanceAdjustment, AdvanceRefund.
 *
 *   GET  /advances                       list (?direction=RECEIVED|PAID, ?status=, ?partyId=, ?q=, ?open=1)
 *   GET  /advances/summary               party-wise unadjusted balances (?direction=)
 *   GET  /advances/party-context         new-form context (?direction=&partyId=): open advances, open documents, orders to tag
 *   GET  /advances/:id                   one advance with adjustments, refunds, journals, TDS and history
 *   GET  /advances/:id/targets           the party's open invoices / vendor bills to adjust against
 *   POST /advances                       receive from a customer / pay a supplier (Payment + journal)
 *   POST /advances/:id/adjust            { date, allocations: [{ invoiceId | vendorBillId, amount }], notes }
 *   POST /advances/:id/reverse-adjustment { adjustmentId, reason }
 *   POST /advances/:id/refund            { date, amount, mode, reference, notes }
 *   POST /advances/:id/cancel            { reason } — only while nothing is adjusted or refunded
 *   PUT  /advances/:id                   reference, notes, sales order / purchase order / proforma tag
 */
export const advancesExt: ApiExtension = {
  name: "advances",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return undefined;
    if (method === "GET") {
      if (!b) return read;
      if ((b === "summary" || b === "party-context") && !c) return read;
      if (posInt(b) && (!c || c === "targets") && !d) return read;
      return undefined;
    }
    if (method === "POST") {
      if (!b) return write;
      if (posInt(b) && c && ACTIONS.has(c) && !d) return write;
      return undefined;
    }
    if (method === "PUT" && posInt(b) && !c) return write;
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE) return null;
    assertAdvanceAccess(user, "read");
    const sp = req.nextUrl.searchParams;
    if (!b) {
      const rows = await listAdvances({
        direction: parseDirection(sp.get("direction") ?? sp.get("tab")),
        status: statusParam(sp.get("status")),
        partyId: posInt(sp.get("partyId")),
        q: sp.get("q")?.slice(0, 100) ?? null,
        openOnly: sp.get("open") === "1" || sp.get("open") === "true",
      });
      const live = rows.filter((r) => r.status !== "CANCELLED");
      return ok({
        rows,
        totals: {
          count: rows.length,
          amount: money2(live.reduce((s, r) => s + r.amount, 0)),
          adjusted: money2(live.reduce((s, r) => s + r.adjustedAmount, 0)),
          refunded: money2(live.reduce((s, r) => s + r.refundedAmount, 0)),
          balance: money2(live.reduce((s, r) => s + r.balance, 0)),
        },
      });
    }
    if (b === "summary" && !c) return ok({ parties: await advanceSummary(parseDirection(sp.get("direction"))) });
    if (b === "party-context" && !c) {
      const direction = parseDirection(sp.get("direction"));
      const partyId = posInt(sp.get("partyId"));
      if (!direction) return bad("Choose the direction (RECEIVED or PAID)", 422);
      if (!partyId) return bad("Choose the party", 422);
      const context = await partyAdvanceContext(direction, partyId);
      return context ? ok(context) : bad("Party not found", 404);
    }
    const id = posInt(b);
    if (!id) return null;
    if (!c) {
      const advance = await loadAdvance(id);
      return advance ? ok(advance) : bad("Advance not found", 404);
    }
    if (c === "targets") {
      const targets = await adjustTargets(id);
      return targets ? ok(targets) : bad("Advance not found", 404);
    }
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return createAdvance(body, user);
    const id = posInt(b);
    if (id && c && ACTIONS.has(c) && !d) return advanceAction(id, c, body, user);
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE) return null;
    const id = posInt(b);
    if (id && !c) return updateAdvance(id, body, user);
    return null;
  },
};
