/**
 * Request for quotation (RFQ) rules and supplier-quote maths, shared by the API
 * (src/server/api/rfqs.ts), the pages and the tests. Pure and client-safe: no database
 * or server-only imports.
 *
 * Landed cost of a quoted line:
 *   net rate      = rate × (1 − discount %)
 *   line value    = quoted qty (or the RFQ qty) × net rate
 *   allocated     = (freight + other charges) × line value ÷ quote value   (by qty when every rate is 0)
 *   landed unit   = net rate + allocated ÷ qty
 * GST is shown separately (input credit) on the landed amount: freight billed with the goods
 * is part of a composite supply and carries the GST rate of the goods.
 */

export type RfqStatusName = "DRAFT" | "SENT" | "QUOTED" | "AWARDED" | "CLOSED" | "CANCELLED";
export type RfqSupplierStatusName = "INVITED" | "RESPONDED" | "DECLINED" | "AWARDED";
export type QuoteStatusName = "RECEIVED" | "AWARDED" | "PARTIALLY_AWARDED" | "REJECTED";

export const RFQ_STATUS_LABELS: Record<RfqStatusName, string> = {
  DRAFT: "Draft",
  SENT: "Sent — awaiting quotes",
  QUOTED: "Quotes received",
  AWARDED: "Awarded",
  CLOSED: "Closed",
  CANCELLED: "Cancelled",
};

export const RFQ_SUPPLIER_STATUS_LABELS: Record<RfqSupplierStatusName, string> = {
  INVITED: "Invited",
  RESPONDED: "Quoted",
  DECLINED: "Declined",
  AWARDED: "Awarded",
};

export const QUOTE_STATUS_LABELS: Record<QuoteStatusName, string> = {
  RECEIVED: "Received",
  AWARDED: "Awarded",
  PARTIALLY_AWARDED: "Partly awarded",
  REJECTED: "Rejected",
};

export const RFQ_STEPS: { key: RfqStatusName; label: string }[] = [
  { key: "DRAFT", label: "Draft" },
  { key: "SENT", label: "Sent" },
  { key: "QUOTED", label: "Quoted" },
  { key: "AWARDED", label: "Awarded" },
  { key: "CLOSED", label: "Closed" },
];

/** Statuses that block a second RFQ for the same requisition. */
export const RFQ_ACTIVE_STATUSES: RfqStatusName[] = ["DRAFT", "SENT", "QUOTED", "AWARDED"];
/** Statuses in which supplier quotes can be recorded, revised or withdrawn. */
export const RFQ_OPEN_STATUSES: RfqStatusName[] = ["SENT", "QUOTED"];

/** Which RFQ statuses allow which action (the server answers 409 outside these). */
export const RFQ_ACTIONS = {
  edit: ["DRAFT", "SENT", "QUOTED"],
  editLines: ["DRAFT"],
  send: ["DRAFT", "SENT", "QUOTED"],
  suppliers: ["DRAFT", "SENT", "QUOTED"],
  decline: ["SENT", "QUOTED"],
  quote: ["SENT", "QUOTED"],
  linkItem: ["DRAFT", "SENT", "QUOTED"],
  award: ["QUOTED"],
  createPos: ["AWARDED"],
  close: ["AWARDED"],
  cancel: ["DRAFT", "SENT", "QUOTED", "AWARDED"],
  delete: ["DRAFT"],
} as const satisfies Record<string, readonly RfqStatusName[]>;
export type RfqActionName = keyof typeof RFQ_ACTIONS;

export function rfqAllows(status: string, action: RfqActionName): boolean {
  return (RFQ_ACTIONS[action] as readonly string[]).includes(status);
}

export function rfqStatusLabel(status: string): string {
  return RFQ_STATUS_LABELS[status as RfqStatusName] ?? status;
}

const RFQ_STATUS_PHRASES: Record<RfqStatusName, string> = {
  DRAFT: "a draft",
  SENT: "sent",
  QUOTED: "quoted",
  AWARDED: "awarded",
  CLOSED: "closed",
  CANCELLED: "cancelled",
};

/** Status as it reads in a sentence: "RFQ-26-00001 is a draft", "… is cancelled". */
export function rfqStatusPhrase(status: string): string {
  return RFQ_STATUS_PHRASES[status as RfqStatusName] ?? status.toLowerCase();
}

/** RFQ status after the number of recorded quotes changed (SENT ⇄ QUOTED). */
export function rfqStatusAfterQuotes(status: RfqStatusName, quoteCount: number): RfqStatusName {
  if (status === "SENT" && quoteCount > 0) return "QUOTED";
  if (status === "QUOTED" && quoteCount === 0) return "SENT";
  return status;
}

/** Quote status once the award is decided: every quoted line won, some, or none. */
export function quoteStatusAfterAward(quotedLines: number, awardedLines: number): QuoteStatusName {
  if (awardedLines <= 0) return "REJECTED";
  return awardedLines >= quotedLines ? "AWARDED" : "PARTIALLY_AWARDED";
}

/** Rejection reasons written by the award start with this; anything else is a manual rejection. */
export const NOT_SELECTED_PREFIX = "Not selected";
export const MIN_REASON_LENGTH = 5;

export function isManuallyRejected(q: { status: string; rejectionReason: string | null }): boolean {
  return q.status === "REJECTED" && !(q.rejectionReason ?? "").startsWith(NOT_SELECTED_PREFIX);
}

/* ───────── numbers & dates ───────── */

export const r2 = (x: number) => Math.round(x * 100) / 100;
export const r3 = (x: number) => Math.round(x * 1000) / 1000;
export const r4 = (x: number) => Math.round(x * 10000) / 10000;

export function inr(n: number): string {
  return `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "YYYY-MM-DD" of a Date / ISO string (date-only values are stored at UTC midnight). */
export function dayKey(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const dt = typeof d === "string" ? new Date(d) : d;
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
}

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + Math.round(days));
  return d.toISOString().slice(0, 10);
}

/** A quote is expired once its validity date is before `asOf` (YYYY-MM-DD). */
export function isExpired(validUntil: string | null | undefined, asOf: string): boolean {
  return Boolean(validUntil) && String(validUntil).slice(0, 10) < asOf;
}

/* ───────── landed cost ───────── */

export function netRate(rate: number, discountPct: number): number {
  const d = Math.min(100, Math.max(0, discountPct || 0));
  return r4((rate || 0) * (1 - d / 100));
}

/**
 * Split `total` over positive weights in proportion, in paise; the rounding remainder goes to the
 * last line. A share never exceeds what is left, so no line gets a negative allocation when many
 * small shares round up (₹0.15 over nine equal lines is 0.02 × 7, 0.01 and 0 — never −0.01).
 */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + (w > 0 ? w : 0), 0);
  if (!(total > 0) || !(sum > 0)) return weights.map(() => 0);
  let last = -1;
  weights.forEach((w, i) => { if (w > 0) last = i; });
  let used = 0;
  return weights.map((w, i) => {
    if (!(w > 0)) return 0;
    if (i === last) return Math.max(0, r2(total - used));
    const share = Math.max(0, Math.min(r2((total * w) / sum), r2(total - used)));
    used = r2(used + share);
    return share;
  });
}

export type PriceLineInput = { key: number; qty: number; rate: number; discountPct: number; gstRate: number };
export type PricedLine = {
  key: number;
  qty: number;
  netRate: number;
  /** qty × net rate, before freight and GST. */
  amount: number;
  /** Share of freight + other charges. */
  allocated: number;
  landedAmount: number;
  landedUnit: number;
  gstRate: number;
  gstAmount: number;
};
export type PricedQuote = {
  lines: PricedLine[];
  subtotal: number;
  /** Freight + other charges. */
  charges: number;
  /** subtotal + charges, before GST — the figure suppliers are compared on. */
  landedTotal: number;
  /** GST on the landed amounts (input credit). */
  taxAmount: number;
  totalInclGst: number;
};

export function priceQuote(lines: PriceLineInput[], freight: number, otherCharges: number): PricedQuote {
  const base = lines.map((l) => {
    const qty = l.qty > 0 ? l.qty : 0;
    const nr = netRate(l.rate, l.discountPct);
    return { key: l.key, qty, netRate: nr, amount: r2(qty * nr), gstRate: l.gstRate > 0 ? l.gstRate : 0 };
  });
  const subtotal = r2(base.reduce((s, l) => s + l.amount, 0));
  const charges = r2(Math.max(0, freight || 0) + Math.max(0, otherCharges || 0));
  const shares = allocate(charges, subtotal > 0 ? base.map((l) => l.amount) : base.map((l) => l.qty));
  const priced = base.map((l, i) => {
    const allocated = shares[i] ?? 0;
    const landedAmount = r2(l.amount + allocated);
    return {
      ...l,
      allocated,
      landedAmount,
      landedUnit: l.qty > 0 ? r4(l.netRate + allocated / l.qty) : l.netRate,
      gstAmount: r2((landedAmount * l.gstRate) / 100),
    };
  });
  const landedTotal = r2(subtotal + charges);
  const taxAmount = r2(priced.reduce((s, l) => s + l.gstAmount, 0));
  return { lines: priced, subtotal, charges, landedTotal, taxAmount, totalInclGst: r2(landedTotal + taxAmount) };
}

/* ───────── comparison ───────── */

export type CompareLine = {
  id: number;
  sequence: number;
  itemId: number | null;
  itemCode: string | null;
  description: string;
  qty: number;
  uom: string | null;
  requiredBy: string | null;
  /** The line came from the source requisition (leaving it out of the award needs a note). */
  fromRequisition?: boolean;
};

export type CompareQuoteLine = {
  rfqLineId: number;
  qty: number | null;
  rate: number;
  discountPct: number;
  gstRate: number;
  leadTimeDays: number | null;
  moq: number | null;
  make: string | null;
  remarks: string | null;
  awarded: boolean;
  awardedQty: number | null;
  awardReason: string | null;
};

export type CompareQuote = {
  id: number;
  number: string;
  partyId: number;
  partyName: string;
  status: QuoteStatusName;
  rejectionReason: string | null;
  quoteDate: string;
  validUntil: string | null;
  deliveryDays: number | null;
  freight: number;
  otherCharges: number;
  lines: CompareQuoteLine[];
};

export type Offer = {
  quoteId: number;
  partyId: number;
  rfqLineId: number;
  qty: number;
  rate: number;
  discountPct: number;
  netRate: number;
  gstRate: number;
  allocated: number;
  landedUnit: number;
  landedAmount: number;
  gstAmount: number;
  /** landed unit × RFQ qty — like-for-like across suppliers. */
  lineTotal: number;
  leadTimeDays: number | null;
  moq: number | null;
  /** The supplier's minimum order is above the quantity asked for. */
  moqAboveQty: boolean;
  make: string | null;
  remarks: string | null;
  /** Counted in the ranking: quote not expired and not rejected by hand. */
  rankable: boolean;
  rank: number | null;
  tag: "L1" | "L2" | null;
  awarded: boolean;
  awardedQty: number | null;
  awardReason: string | null;
};

export type CompareRow = {
  line: CompareLine;
  lineNo: number;
  /** Aligned with `Comparison.quotes`; null where that supplier did not quote the line. */
  offers: (Offer | null)[];
  l1QuoteIds: number[];
  /** L1 with the shortest lead time (then the earlier quote). */
  suggestedQuoteId: number | null;
  bestLandedUnit: number | null;
};

export type QuoteSummary = {
  quoteId: number;
  number: string;
  partyId: number;
  partyName: string;
  status: QuoteStatusName;
  rejectionReason: string | null;
  expired: boolean;
  rejected: boolean;
  rankable: boolean;
  validUntil: string | null;
  deliveryDays: number | null;
  /** deliveryDays, else the longest line lead time. */
  leadDays: number | null;
  quotedLines: number;
  coversAll: boolean;
  l1Lines: number;
  subtotal: number;
  charges: number;
  landedTotal: number;
  taxAmount: number;
  totalInclGst: number;
};

export type Comparison = {
  asOf: string;
  rows: CompareRow[];
  quotes: QuoteSummary[];
  /** Lowest landed total among valid quotes that cover every line. */
  lowestQuoteId: number | null;
  /** Shortest delivery among valid quotes. */
  fastestQuoteId: number | null;
  suggested: { rfqLineId: number; quoteId: number }[];
  /** Landed value of the suggested (all-L1) award. */
  suggestedTotal: number;
};

const RANK_EPSILON = 0.00005;

export function compareQuotes(lines: CompareLine[], quotes: CompareQuote[], asOf: string): Comparison {
  const sortedLines = [...lines].sort((a, b) => a.sequence - b.sequence || a.id - b.id);
  const lineById = new Map(sortedLines.map((l) => [l.id, l]));

  // Price each quote over the lines it covers.
  const priced = quotes.map((q) => {
    const covered = q.lines.filter((l) => lineById.has(l.rfqLineId));
    const p = priceQuote(
      covered.map((l) => ({ key: l.rfqLineId, qty: l.qty ?? lineById.get(l.rfqLineId)!.qty, rate: l.rate, discountPct: l.discountPct, gstRate: l.gstRate })),
      q.freight, q.otherCharges,
    );
    const expired = isExpired(q.validUntil, asOf);
    const rejected = isManuallyRejected(q);
    return { q, covered, p, expired, rejected, rankable: !expired && !rejected };
  });

  const rows: CompareRow[] = sortedLines.map((line, idx) => {
    const offers: (Offer | null)[] = priced.map(({ q, covered, p, rankable }) => {
      const ql = covered.find((l) => l.rfqLineId === line.id);
      const pl = p.lines.find((l) => l.key === line.id);
      if (!ql || !pl) return null;
      const lead = ql.leadTimeDays ?? q.deliveryDays ?? null;
      return {
        quoteId: q.id,
        partyId: q.partyId,
        rfqLineId: line.id,
        qty: pl.qty,
        rate: ql.rate,
        discountPct: ql.discountPct,
        netRate: pl.netRate,
        gstRate: pl.gstRate,
        allocated: pl.allocated,
        landedUnit: pl.landedUnit,
        landedAmount: pl.landedAmount,
        gstAmount: pl.gstAmount,
        lineTotal: r2(pl.landedUnit * line.qty),
        leadTimeDays: lead,
        moq: ql.moq,
        moqAboveQty: ql.moq !== null && ql.moq > line.qty,
        make: ql.make,
        remarks: ql.remarks,
        rankable,
        rank: null,
        tag: null,
        awarded: ql.awarded,
        awardedQty: ql.awardedQty,
        awardReason: ql.awardReason,
      };
    });

    // Dense rank by landed unit cost among valid offers: equal prices share a rank.
    const ranked = offers.filter((o): o is Offer => Boolean(o && o.rankable))
      .sort((a, b) => a.landedUnit - b.landedUnit || a.quoteId - b.quoteId);
    let rank = 0;
    let prev: number | null = null;
    for (const o of ranked) {
      if (prev === null || o.landedUnit - prev > RANK_EPSILON) rank += 1;
      prev = o.landedUnit;
      o.rank = rank;
      o.tag = rank === 1 ? "L1" : rank === 2 ? "L2" : null;
    }
    const l1 = ranked.filter((o) => o.rank === 1);
    const pick = [...l1].sort((a, b) => (a.leadTimeDays ?? Infinity) - (b.leadTimeDays ?? Infinity) || a.quoteId - b.quoteId)[0];
    return {
      line,
      lineNo: idx + 1,
      offers,
      l1QuoteIds: l1.map((o) => o.quoteId),
      suggestedQuoteId: pick?.quoteId ?? null,
      bestLandedUnit: pick?.landedUnit ?? null,
    };
  });

  const summaries: QuoteSummary[] = priced.map(({ q, covered, p, expired, rejected, rankable }) => {
    const leads = covered.map((l) => l.leadTimeDays).filter((d): d is number => d !== null);
    return {
      quoteId: q.id,
      number: q.number,
      partyId: q.partyId,
      partyName: q.partyName,
      status: q.status,
      rejectionReason: q.rejectionReason,
      expired,
      rejected,
      rankable,
      validUntil: q.validUntil,
      deliveryDays: q.deliveryDays,
      leadDays: q.deliveryDays ?? (leads.length ? Math.max(...leads) : null),
      quotedLines: covered.length,
      coversAll: sortedLines.length > 0 && sortedLines.every((l) => covered.some((c) => c.rfqLineId === l.id)),
      l1Lines: rows.filter((r) => r.l1QuoteIds.includes(q.id)).length,
      subtotal: p.subtotal,
      charges: p.charges,
      landedTotal: p.landedTotal,
      taxAmount: p.taxAmount,
      totalInclGst: p.totalInclGst,
    };
  });

  const valid = summaries.filter((s) => s.rankable);
  const lowest = valid.filter((s) => s.coversAll).sort((a, b) => a.landedTotal - b.landedTotal || a.quoteId - b.quoteId)[0];
  const fastest = valid.filter((s) => s.leadDays !== null)
    .sort((a, b) => (a.leadDays as number) - (b.leadDays as number) || a.landedTotal - b.landedTotal || a.quoteId - b.quoteId)[0];
  const suggested = rows.filter((r) => r.suggestedQuoteId !== null).map((r) => ({ rfqLineId: r.line.id, quoteId: r.suggestedQuoteId as number }));
  const suggestedTotal = r2(rows.reduce((s, r) => {
    const o = r.offers.find((x) => x && x.quoteId === r.suggestedQuoteId);
    return s + (o ? o.lineTotal : 0);
  }, 0));

  return {
    asOf,
    rows,
    quotes: summaries,
    lowestQuoteId: lowest?.quoteId ?? null,
    fastestQuoteId: fastest?.quoteId ?? null,
    suggested,
    suggestedTotal,
  };
}

/* ───────── award ───────── */

export type AwardPickInput = { rfqLineId: number; quoteId: number; qty?: number | null; reason?: string | null };
export type AwardPick = {
  rfqLineId: number;
  lineNo: number;
  quoteId: number;
  partyId: number;
  qty: number;
  reason: string | null;
  isL1: boolean;
  offer: Offer;
  line: CompareLine;
};
export type AwardCheck =
  | { ok: true; picks: AwardPick[] }
  | { ok: false; status: 409 | 422; error: string };

function lineLabel(row: CompareRow): string {
  return `Line ${row.lineNo} (${row.line.itemCode ? `${row.line.itemCode} · ` : ""}${row.line.description})`;
}

/**
 * Validate a line-wise award against the comparison: each line once, to a supplier that quoted it
 * on a valid quote, linked to an item, at or above the supplier's MOQ, and with a reason whenever
 * the chosen supplier is not L1. Lines may be left out (not awarded).
 */
export function checkAwardPicks(cmp: Comparison, picks: AwardPickInput[]): AwardCheck {
  if (!picks.length) return { ok: false, status: 422, error: "Choose a supplier for at least one line" };
  const seen = new Set<number>();
  const out: AwardPick[] = [];
  for (const p of picks) {
    const row = cmp.rows.find((r) => r.line.id === p.rfqLineId);
    if (!row) return { ok: false, status: 422, error: "A chosen line is not on this RFQ" };
    if (seen.has(p.rfqLineId)) return { ok: false, status: 422, error: `${lineLabel(row)} is chosen twice — award each line to one supplier` };
    seen.add(p.rfqLineId);
    const qi = cmp.quotes.findIndex((q) => q.quoteId === p.quoteId);
    const quote = cmp.quotes[qi];
    if (!quote) return { ok: false, status: 422, error: `${lineLabel(row)}: the chosen quote is not on this RFQ` };
    const offer = row.offers[qi];
    if (!offer) return { ok: false, status: 422, error: `${lineLabel(row)}: ${quote.partyName} did not quote this line` };
    if (quote.rejected) {
      return { ok: false, status: 409, error: `Quote ${quote.number} from ${quote.partyName} was rejected — reinstate it before awarding` };
    }
    if (quote.expired) {
      return { ok: false, status: 409, error: `Quote ${quote.number} from ${quote.partyName} expired on ${quote.validUntil} — ask the supplier to revalidate` };
    }
    if (!row.line.itemId) {
      return { ok: false, status: 422, error: `${lineLabel(row)} is not linked to an item — link it to the item master before awarding` };
    }
    const qty = p.qty === null || p.qty === undefined ? offer.qty : r3(Number(p.qty));
    if (!(qty > 0) || !Number.isFinite(qty)) return { ok: false, status: 422, error: `${lineLabel(row)}: the quantity to order must be more than zero` };
    // The comparison was made for the RFQ quantity: ordering far more needs a fresh RFQ.
    const maxQty = r3(Math.max(row.line.qty, offer.qty, offer.moq ?? 0));
    if (qty > maxQty) {
      return {
        ok: false,
        status: 422,
        error: `${lineLabel(row)}: ${qty} is more than can be ordered against this RFQ (at most ${maxQty} — the larger of the RFQ quantity, the quoted quantity and the minimum order). Raise a new RFQ for a bigger quantity.`,
      };
    }
    if (offer.moq !== null && qty < offer.moq) {
      return { ok: false, status: 422, error: `${lineLabel(row)}: ${qty} is below ${quote.partyName}'s minimum order of ${offer.moq}` };
    }
    const isL1 = offer.rank === 1;
    const reason = (p.reason ?? "").trim() || null;
    if (!isL1 && (reason?.length ?? 0) < MIN_REASON_LENGTH) {
      const l1Offer = row.offers.find((o) => o && o.rank === 1);
      const l1Quote = l1Offer ? cmp.quotes.find((q) => q.quoteId === l1Offer.quoteId) : null;
      return {
        ok: false,
        status: 422,
        error: `${lineLabel(row)}: ${quote.partyName} is not L1 — ${l1Quote && l1Offer ? `L1 is ${l1Quote.partyName} at ${inr(l1Offer.landedUnit)} per unit against ${inr(offer.landedUnit)}` : "it is not the lowest landed cost"}. Give the reason for this choice (at least ${MIN_REASON_LENGTH} characters).`,
      };
    }
    if (reason && reason.length > 500) return { ok: false, status: 422, error: `${lineLabel(row)}: the reason must be at most 500 characters` };
    out.push({ rfqLineId: row.line.id, lineNo: row.lineNo, quoteId: quote.quoteId, partyId: quote.partyId, qty, reason, isL1, offer, line: row.line });
  }
  out.sort((a, b) => a.lineNo - b.lineNo);
  return { ok: true, picks: out };
}

/** One purchase order per awarded supplier, in RFQ line order of the first line each one won. */
export function groupBySupplier<T extends { partyId: number; quoteId: number; lineNo: number }>(picks: T[]): { partyId: number; quoteId: number; picks: T[] }[] {
  const groups = new Map<number, { partyId: number; quoteId: number; picks: T[] }>();
  for (const p of [...picks].sort((a, b) => a.lineNo - b.lineNo)) {
    const g = groups.get(p.partyId);
    if (g) g.picks.push(p);
    else groups.set(p.partyId, { partyId: p.partyId, quoteId: p.quoteId, picks: [p] });
  }
  return [...groups.values()];
}

/**
 * Landed value (before GST) of an award and of the same lines and quantities bought from L1, and
 * the premium paid over L1. Each line is valued at the quantity being ordered: the pick's qty, else
 * the quoted qty (else the RFQ qty) — the same quantity the purchase order is raised for.
 */
export function awardPremium(
  cmp: Comparison,
  picks: { rfqLineId: number; quoteId: number; qty?: number | null }[],
): { chosen: number; l1: number; premium: number } {
  let chosen = 0;
  let l1 = 0;
  for (const p of picks) {
    const row = cmp.rows.find((r) => r.line.id === p.rfqLineId);
    if (!row) continue;
    const o = row.offers.find((x) => x && x.quoteId === p.quoteId);
    if (!o) continue;
    const qty = p.qty !== null && p.qty !== undefined && Number(p.qty) > 0 ? r3(Number(p.qty)) : o.qty;
    chosen += r2(o.landedUnit * qty);
    const best = row.offers.find((x) => x && x.quoteId === row.suggestedQuoteId) ?? o;
    l1 += r2(best.landedUnit * qty);
  }
  return { chosen: r2(chosen), l1: r2(l1), premium: r2(chosen - l1) };
}

/**
 * A price-list row is the preferred vendor of its item when the item master names that vendor;
 * the row's own flag only counts while the master names none (the master is the source of truth —
 * MRP reads Item.preferredVendorId first).
 */
export function isPreferredVendor(row: { partyId: number; isPreferred: boolean }, itemPreferredVendorId: number | null | undefined): boolean {
  return itemPreferredVendorId ? itemPreferredVendorId === row.partyId : row.isPreferred;
}

/** Requisition lines left out of an award (their demand is not ordered by this RFQ). */
export function unawardedRequisitionLines(cmp: Comparison, picks: { rfqLineId: number }[]): CompareRow[] {
  const picked = new Set(picks.map((p) => p.rfqLineId));
  return cmp.rows.filter((r) => r.line.fromRequisition && !picked.has(r.line.id));
}

export type PoLineInput = {
  lineNo: number;
  itemId: number;
  description: string;
  make: string | null;
  qty: number;
  rate: number;
  discountPct: number;
  gstRate: number;
  leadTimeDays: number | null;
  requiredBy: string | null;
  reason: string | null;
};
export type PoBodyInput = {
  rfqNumber: string;
  requisitionNumber?: string | null;
  quote: {
    number: string;
    quoteRef: string | null;
    partyId: number;
    deliveryDays: number | null;
    freight: number;
    otherCharges: number;
    paymentTerms: string | null;
    deliveryTerms: string | null;
    warranty: string | null;
  };
  lines: PoLineInput[];
  /** Business day the PO is raised (YYYY-MM-DD). */
  today: string;
};
export type PoBody = {
  partyId: number;
  date: string;
  expectedDate: string | null;
  notes: string;
  lines: { itemId: number; description: string; qty: number; rate: number; gstRate: number }[];
};

/**
 * Body for createDoc("purchase-orders"): the awarded lines at the quoted net rate
 * (rate × (1 − discount)), expected on today + the longest lead time (else the earliest
 * required-by date), with the RFQ / quote references and the commercial terms in the notes.
 * Notes start "Against requisition REQ-… — " when the RFQ came from a requisition, so the
 * requisition page finds the PO.
 */
export function buildPoBody(input: PoBodyInput): PoBody {
  const { quote } = input;
  const leads = input.lines.map((l) => l.leadTimeDays ?? quote.deliveryDays).filter((d): d is number => d !== null && d !== undefined);
  const requiredBy = input.lines.map((l) => l.requiredBy).filter((d): d is string => Boolean(d)).sort();
  const expectedDate = leads.length ? addDays(input.today, Math.max(...leads)) : requiredBy[0] ?? null;

  const ref = `quote ${quote.number}${quote.quoteRef ? ` (supplier ref ${quote.quoteRef})` : ""}`;
  const parts: string[] = [
    input.requisitionNumber
      ? `Against requisition ${input.requisitionNumber} — RFQ ${input.rfqNumber}, ${ref}.`
      : `Against RFQ ${input.rfqNumber} — ${ref}.`,
  ];
  const charges: string[] = [];
  if (quote.freight > 0) charges.push(`freight ${inr(quote.freight)}`);
  if (quote.otherCharges > 0) charges.push(`other charges ${inr(quote.otherCharges)}`);
  if (charges.length) parts.push(`Plus ${charges.join(" and ")} as quoted (excl. GST).`);
  const clean = (s: string) => s.trim().replace(/[.\s]+$/, "");
  if (quote.paymentTerms) parts.push(`Payment: ${clean(quote.paymentTerms)}.`);
  if (quote.deliveryTerms) parts.push(`Delivery: ${clean(quote.deliveryTerms)}.`);
  if (quote.warranty) parts.push(`Warranty: ${clean(quote.warranty)}.`);
  const reasons = input.lines.filter((l) => l.reason).map((l) => `line ${l.lineNo} — ${clean(l.reason as string)}`);
  if (reasons.length) parts.push(`Award note: ${reasons.join("; ")}.`);
  let notes = parts.join(" ");
  if (notes.length > 1500) notes = `${notes.slice(0, 1497)}...`;

  return {
    partyId: quote.partyId,
    date: input.today,
    expectedDate,
    notes,
    lines: input.lines.map((l) => ({
      itemId: l.itemId,
      description: l.make ? `${l.description} — make: ${l.make}` : l.description,
      qty: r3(l.qty),
      rate: r2(netRate(l.rate, l.discountPct)),
      gstRate: l.gstRate,
    })),
  };
}

/** A PO body line that may claim a requisition line (round 3, createDoc("purchase-orders")). */
export type IndentPoLine = PoBody["lines"][number] & { requisitionLineId?: number };

/**
 * Round 3: link the lines of an award PO to the requisition lines they buy. `links[i]` is the
 * requisition line of `body.lines[i]` (null for a free-text or extra line) and `left` what is
 * still unordered on each requisition line (it is used up as lines are linked). A linked line
 * claims at most what is left; an awarded quantity above that (an MOQ, a full pack) goes on a
 * separate line without the link, so the claim stays exact. buildPoBody itself is unchanged.
 */
export function linkIndentLines(body: PoBody, links: readonly (number | null)[], left: Map<number, number>): Omit<PoBody, "lines"> & { lines: IndentPoLine[] } {
  const lines: IndentPoLine[] = [];
  body.lines.forEach((l, i) => {
    const reqLineId = links[i] ?? null;
    if (!reqLineId) {
      lines.push(l);
      return;
    }
    const free = Math.max(0, left.get(reqLineId) ?? 0);
    const linked = r3(Math.min(l.qty, free));
    if (linked > 0) {
      lines.push({ ...l, qty: linked, requisitionLineId: reqLineId });
      left.set(reqLineId, r3(free - linked));
    }
    const extra = r3(l.qty - linked);
    if (extra > 0) lines.push({ ...l, qty: extra, description: linked > 0 ? `${l.description} (above the requisition quantity)` : l.description });
  });
  return { ...body, lines };
}

/** Stepper data for an RFQ: the normal flow, or a red end marker when cancelled. */
export function rfqStepper(status: string, cancelReason?: string | null): { current: string; terminal: { label: string; note?: string } | null } {
  if (status === "CANCELLED") return { current: "CANCELLED", terminal: { label: "Cancelled", note: cancelReason ?? undefined } };
  return { current: status, terminal: null };
}

/** Audit action → history label. */
export const RFQ_AUDIT_LABELS: Record<string, string> = {
  CREATE: "Created",
  UPDATE: "Edited",
  DELETE: "Deleted",
  SEND: "Sent to suppliers",
  ADD_SUPPLIER: "Supplier added",
  REMOVE_SUPPLIER: "Supplier removed",
  DECLINE: "Supplier declined",
  LINK_ITEM: "Line linked to an item",
  REVISE: "Quote revised",
  WITHDRAW: "Quote withdrawn",
  REJECT: "Quote rejected",
  REINSTATE: "Quote reinstated",
  AWARD: "Awarded",
  NOT_SELECTED: "Quote not selected",
  CREATE_PO: "Purchase order raised",
  PO_FAILED: "Purchase order failed",
  CLOSE: "Closed",
  CANCEL: "Cancelled",
  CONVERT: "Requisition ordered",
};

/** History label for an audit row; a few actions read differently per entity. */
export function rfqHistoryLabel(action: string, entity: string): string {
  if (entity === "SupplierQuote" && action === "CREATE") return "Quote recorded";
  if (entity === "SupplierQuote" && action === "AWARD") return "Quote awarded";
  if (entity === "RfqSupplier" && action === "SEND") return "Sent to supplier";
  return RFQ_AUDIT_LABELS[action] ?? action.replace(/_/g, " ").toLowerCase();
}

/** Standard terms printed on an RFQ letter (editable per RFQ). */
export const DEFAULT_RFQ_TERMS = [
  "Quote the unit rate exclusive of GST and mention the GST rate and HSN code for each item.",
  "Mention freight, packing and any other charges separately; quote delivery to our works.",
  "State the delivery period (days from purchase order), minimum order quantity, payment terms and warranty.",
  "Keep the quotation valid for at least 30 days. Partial quotations are accepted.",
].join("\n");
