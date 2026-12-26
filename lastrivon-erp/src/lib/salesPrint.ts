/**
 * Round 6 · sales documents: the figures a printed quotation, order acknowledgement or tax invoice
 * shows, from the stored document (pure; no database).
 *
 * Per line: gross (qty × rate), line discount (discountPct), the share of the header discount
 * (pro-rated like lib/tax.ts), the taxable value, GST at the line rate and the line amount. Freight
 * and packing are charge rows taxed at their own rates. The HSN-wise summary groups the taxable
 * value and the CGST / SGST or IGST by HSN and rate. Stored values win: a line whose stored amount
 * already carries its discount is not discounted twice, and a document whose stored GST is nil
 * (an export under LUT, an exempt supply) prints no GST on its lines.
 */

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const num = (v: unknown): number => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};

export type PrintLineInput = {
  description?: string | null;
  qty: unknown;
  rate: unknown;
  amount: unknown;
  gstRate: unknown;
  discountPct?: unknown;
  hsnCode?: string | null;
  uom?: string | null;
  item?: { code?: string | null; name?: string | null; hsnCode?: string | null; uom?: { code?: string | null } | null } | null;
};

export type PrintDocInput = {
  lines: PrintLineInput[];
  discount?: unknown;
  freight?: unknown;
  freightGstRate?: unknown;
  packing?: unknown;
  packingGstRate?: unknown;
  cgst?: unknown;
  sgst?: unknown;
  igst?: unknown;
  roundOff?: unknown;
  total?: unknown;
  /** Intra-state supply (CGST + SGST). Derived from the stored taxes when they show it. */
  intraState: boolean;
};

export type PrintLine = {
  no: number;
  code: string;
  description: string;
  hsn: string;
  uom: string;
  qty: number;
  rate: number;
  discPct: number;
  gross: number;
  lineDiscount: number;
  headerDiscount: number;
  taxable: number;
  gstRate: number;
  gst: number;
  amount: number;
};

export type PrintCharge = { key: "freight" | "packing"; label: string; taxable: number; gstRate: number; gst: number; amount: number };

export type HsnSummaryRow = { hsn: string; gstRate: number; taxable: number; cgst: number; sgst: number; igst: number; tax: number };

export type SalesPrint = {
  lines: PrintLine[];
  charges: PrintCharge[];
  hsn: HsnSummaryRow[];
  intraState: boolean;
  taxed: boolean;
  totals: {
    gross: number;
    lineDiscount: number;
    /** Σ line value after line discounts, before the header discount. */
    afterLineDiscount: number;
    headerDiscount: number;
    charges: number;
    taxable: number;
    cgst: number;
    sgst: number;
    igst: number;
    tax: number;
    roundOff: number;
    total: number;
  };
  anyLineDiscount: boolean;
};

/** Whether the stored taxes say intra-state (CGST/SGST) or inter-state (IGST); `fallback` otherwise. */
export function intraStateOf(doc: { cgst?: unknown; sgst?: unknown; igst?: unknown }, fallback: boolean): boolean {
  if (num(doc.igst) > 0.005) return false;
  if (num(doc.cgst) + num(doc.sgst) > 0.005) return true;
  return fallback;
}

/** A line's value after its own discount: the stored amount, unless it is still the undiscounted gross. */
export function lineNetValue(l: PrintLineInput): { gross: number; net: number; discPct: number } {
  const qty = num(l.qty);
  const rate = num(l.rate);
  const gross = r2(qty * rate);
  const discPct = Math.min(100, Math.max(0, num(l.discountPct)));
  const stored = r2(num(l.amount));
  const discounted = r2(gross * (1 - discPct / 100));
  // Stored amount wins; when it equals the undiscounted gross although a discount is set, apply it.
  const net = discPct > 0 && Math.abs(stored - gross) < 0.01 && Math.abs(gross - discounted) >= 0.01 ? discounted : stored || discounted;
  return { gross, net, discPct };
}

export function buildSalesPrint(doc: PrintDocInput): SalesPrint {
  const storedTax = r2(num(doc.cgst) + num(doc.sgst) + num(doc.igst));
  const intraState = intraStateOf(doc, doc.intraState);
  const prepared = doc.lines.map((l) => ({ l, ...lineNetValue(l) }));
  const afterLineDiscount = r2(prepared.reduce((s, p) => s + p.net, 0));
  const headerDiscount = r2(Math.min(Math.max(num(doc.discount), 0), Math.max(afterLineDiscount, 0)));
  const lastPositive = prepared.reduce((idx, p, i) => (p.net > 0 ? i : idx), -1);
  let remaining = headerDiscount;

  const charges: PrintCharge[] = [];
  for (const [key, label, amount, rate] of [
    ["freight", "Freight charges", doc.freight, doc.freightGstRate],
    ["packing", "Packing & forwarding", doc.packing, doc.packingGstRate],
  ] as const) {
    const taxable = r2(num(amount));
    if (taxable <= 0) continue;
    charges.push({ key, label, taxable, gstRate: num(rate), gst: 0, amount: 0 });
  }

  // GST printed on lines only when the document carries GST (a nil-tax document prints none).
  const computedTax = prepared.reduce((s, p) => s + (p.net * num(p.l.gstRate)) / 100, 0)
    + charges.reduce((s, c) => s + (c.taxable * c.gstRate) / 100, 0);
  const taxed = storedTax > 0.005 || (doc.cgst === undefined && doc.sgst === undefined && doc.igst === undefined && computedTax > 0);

  const lines: PrintLine[] = prepared.map((p, i) => {
    let share = 0;
    if (headerDiscount > 0 && afterLineDiscount > 0 && p.net > 0) {
      share = i === lastPositive ? r2(remaining) : r2((p.net / afterLineDiscount) * headerDiscount);
      remaining = r2(remaining - share);
    }
    const taxable = r2(Math.max(0, p.net - share));
    const gstRate = taxed ? num(p.l.gstRate) : 0;
    const gst = r2((taxable * gstRate) / 100);
    const hsn = (p.l.hsnCode || p.l.item?.hsnCode || "").trim();
    const uom = (p.l.uom || p.l.item?.uom?.code || "").trim();
    return {
      no: i + 1,
      code: p.l.item?.code ?? "",
      description: (p.l.description || p.l.item?.name || "").trim() || "-",
      hsn,
      uom,
      qty: num(p.l.qty),
      rate: num(p.l.rate),
      discPct: p.discPct,
      gross: p.gross,
      lineDiscount: r2(Math.max(0, p.gross - p.net)),
      headerDiscount: share,
      taxable,
      gstRate,
      gst,
      amount: r2(taxable + gst),
    };
  });
  for (const c of charges) {
    if (!taxed) c.gstRate = 0;
    c.gst = r2((c.taxable * c.gstRate) / 100);
    c.amount = r2(c.taxable + c.gst);
  }

  const groups = new Map<string, HsnSummaryRow>();
  const add = (hsn: string, rate: number, taxable: number) => {
    const key = `${hsn}|${rate}`;
    const row = groups.get(key) ?? { hsn, gstRate: rate, taxable: 0, cgst: 0, sgst: 0, igst: 0, tax: 0 };
    row.taxable = r2(row.taxable + taxable);
    groups.set(key, row);
  };
  for (const l of lines) add(l.hsn || "-", l.gstRate, l.taxable);
  for (const c of charges) add(c.label, c.gstRate, c.taxable);
  const hsn = [...groups.values()].map((g) => {
    const tax = r2((g.taxable * g.gstRate) / 100);
    const half = r2(tax / 2);
    return intraState
      ? { ...g, cgst: half, sgst: r2(tax - half), igst: 0, tax }
      : { ...g, cgst: 0, sgst: 0, igst: tax, tax };
  });

  const chargesTotal = r2(charges.reduce((s, c) => s + c.taxable, 0));
  const taxable = r2(lines.reduce((s, l) => s + l.taxable, 0) + chargesTotal);
  // Stored taxes are the document's own; computed ones only for a document without stored taxes.
  const hasStored = doc.cgst !== undefined || doc.sgst !== undefined || doc.igst !== undefined;
  const cgst = hasStored ? r2(num(doc.cgst)) : r2(hsn.reduce((s, h) => s + h.cgst, 0));
  const sgst = hasStored ? r2(num(doc.sgst)) : r2(hsn.reduce((s, h) => s + h.sgst, 0));
  const igst = hasStored ? r2(num(doc.igst)) : r2(hsn.reduce((s, h) => s + h.igst, 0));
  const tax = r2(cgst + sgst + igst);
  const roundOff = r2(num(doc.roundOff));
  const total = doc.total !== undefined && doc.total !== null ? r2(num(doc.total)) : r2(taxable + tax + roundOff);
  const gross = r2(lines.reduce((s, l) => s + l.gross, 0));
  return {
    lines,
    charges,
    hsn,
    intraState,
    taxed,
    anyLineDiscount: lines.some((l) => l.discPct > 0),
    totals: {
      gross,
      lineDiscount: r2(lines.reduce((s, l) => s + l.lineDiscount, 0)),
      afterLineDiscount,
      headerDiscount,
      charges: chargesTotal,
      taxable,
      cgst,
      sgst,
      igst,
      tax,
      roundOff,
      total,
    },
  };
}

/** GST supply types (SalesInvoice.supplyType) as printed. */
export const SUPPLY_TYPE_LABELS: Record<string, string> = {
  B2B: "B2B — registered buyer",
  B2C: "B2C — unregistered buyer",
  SEZWP: "Supply to SEZ with payment of tax",
  SEZWOP: "Supply to SEZ without payment of tax (LUT)",
  EXPWP: "Export with payment of tax",
  EXPWOP: "Export without payment of tax (LUT)",
  DEXP: "Deemed export",
};

/** Zero-rated supplies made under a Letter of Undertaking (no IGST charged). */
export function isLutSupply(supplyType: string | null | undefined): boolean {
  return supplyType === "EXPWOP" || supplyType === "SEZWOP";
}

/** The terms a document prints: its own, else the company default, split into lines. */
export function termsLines(own: string | null | undefined, companyDefault: string | null | undefined): string[] {
  const text = (own?.trim() || companyDefault?.trim() || "");
  return text ? text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
}

/** Address block lines of a ship-to address (or the party's own ship-to / billing fields). */
export function consigneeLines(
  party: {
    name: string; addressLine?: string | null; addressLine2?: string | null; city?: string | null; pincode?: string | null; gstin?: string | null;
    stateCode?: number | null; shipSameAsBilling?: boolean | null; shipName?: string | null; shipAddressLine?: string | null;
    shipAddressLine2?: string | null; shipCity?: string | null; shipPincode?: string | null; shipGstin?: string | null; shipStateCode?: number | null;
  },
  address?: { label: string; contactName?: string | null; phone?: string | null; gstin?: string | null; addressLine: string; city?: string | null; pincode?: string | null; stateCode?: number | null } | null,
): { name: string; lines: string[]; gstin: string | null; stateCode: number | null; contact: string | null; source: "ADDRESS" | "PARTY_SHIP" | "BILLING" } {
  if (address) {
    return {
      name: party.name,
      lines: [address.label, address.addressLine, [address.city, address.pincode].filter(Boolean).join(" ")].filter(Boolean),
      gstin: address.gstin ?? party.gstin ?? null,
      stateCode: address.stateCode ?? party.stateCode ?? null,
      contact: [address.contactName, address.phone].filter(Boolean).join(" · ") || null,
      source: "ADDRESS",
    };
  }
  if (party.shipSameAsBilling === false && (party.shipAddressLine || party.shipPincode)) {
    return {
      name: party.shipName || party.name,
      lines: [party.shipAddressLine, party.shipAddressLine2, [party.shipCity, party.shipPincode].filter(Boolean).join(" ")].filter((s): s is string => Boolean(s)),
      gstin: party.shipGstin ?? party.gstin ?? null,
      stateCode: party.shipStateCode ?? party.stateCode ?? null,
      contact: null,
      source: "PARTY_SHIP",
    };
  }
  return {
    name: party.name,
    lines: [party.addressLine, party.addressLine2, [party.city, party.pincode].filter(Boolean).join(" ")].filter((s): s is string => Boolean(s)),
    gstin: party.gstin ?? null,
    stateCode: party.stateCode ?? null,
    contact: null,
    source: "BILLING",
  };
}

/** Share links of a document: mailto (party email) and wa.me (party mobile digits). */
export function shareLinks(opts: {
  docLabel: string; number: string; partyName: string; email?: string | null; phone?: string | null; printUrl: string; companyName?: string | null; amount?: string | null;
}, whatsappDigits: (raw: string | null | undefined) => string | null): { mailto: string | null; whatsapp: string | null } {
  const subject = `${opts.docLabel} ${opts.number}${opts.companyName ? ` from ${opts.companyName}` : ""}`;
  const body = [
    `Dear ${opts.partyName},`,
    "",
    `Please find our ${opts.docLabel.toLowerCase()} ${opts.number}${opts.amount ? ` for ${opts.amount}` : ""} at the link below:`,
    opts.printUrl,
    "",
    "Regards,",
    opts.companyName ?? "",
  ].join("\n").trim();
  const email = opts.email?.trim() ?? "";
  const wa = whatsappDigits(opts.phone);
  return {
    mailto: /^[^\s@?&#]+@[^\s@?&#]+\.[^\s@?&#]{2,}$/.test(email) ? `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}` : null,
    whatsapp: wa ? `https://wa.me/${wa}?text=${encodeURIComponent(`${subject}: ${opts.printUrl}`)}` : null,
  };
}
