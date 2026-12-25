import type { QuoteFormLine, QuoteFormValues, QuoteLineValues } from "./QuoteForm";
import { addDays, dayKey } from "@/lib/rfq";

/** Server-side builders for the QuoteForm props (plain data, no client code). */

type RfqLineLike = {
  id: number;
  description: string;
  specs: string | null;
  qty: unknown;
  uom: string | null;
  item: { code: string; gstRate: unknown } | null;
};

export function quoteFormLines(lines: RfqLineLike[]): QuoteFormLine[] {
  return lines.map((l, i) => ({
    rfqLineId: l.id,
    lineNo: i + 1,
    label: l.item ? `${l.item.code} · ${l.description}` : l.description,
    specs: l.specs,
    qty: Number(l.qty),
    uom: l.uom,
    defaultGst: l.item ? Number(l.item.gstRate) : 18,
  }));
}

const blankLine = (): QuoteLineValues => ({ rate: "", discountPct: "", gstRate: "", qty: "", make: "", leadTimeDays: "", moq: "", remarks: "" });

export function blankQuoteValues(lines: QuoteFormLine[], today: string): QuoteFormValues {
  return {
    quoteRef: "",
    quoteDate: today,
    validUntil: addDays(today, 30),
    deliveryDays: "",
    freight: "",
    otherCharges: "",
    paymentTerms: "",
    deliveryTerms: "",
    warranty: "",
    notes: "",
    lines: Object.fromEntries(lines.map((l) => [l.rfqLineId, { ...blankLine(), gstRate: String(l.defaultGst) }])),
  };
}

type QuoteLike = {
  quoteRef: string | null;
  quoteDate: Date;
  validUntil: Date | null;
  deliveryDays: number | null;
  freight: unknown;
  otherCharges: unknown;
  paymentTerms: string | null;
  deliveryTerms: string | null;
  warranty: string | null;
  notes: string | null;
  lines: {
    rfqLineId: number;
    qty: unknown;
    rate: unknown;
    discountPct: unknown;
    gstRate: unknown;
    make: string | null;
    leadTimeDays: number | null;
    moq: unknown;
    remarks: string | null;
  }[];
};

const s = (v: unknown) => (v === null || v === undefined ? "" : String(Number(v)));

export function quoteValuesOf(q: QuoteLike, lines: QuoteFormLine[]): QuoteFormValues {
  return {
    quoteRef: q.quoteRef ?? "",
    quoteDate: dayKey(q.quoteDate) ?? "",
    validUntil: dayKey(q.validUntil) ?? "",
    deliveryDays: q.deliveryDays === null ? "" : String(q.deliveryDays),
    freight: Number(q.freight) ? s(q.freight) : "",
    otherCharges: Number(q.otherCharges) ? s(q.otherCharges) : "",
    paymentTerms: q.paymentTerms ?? "",
    deliveryTerms: q.deliveryTerms ?? "",
    warranty: q.warranty ?? "",
    notes: q.notes ?? "",
    lines: Object.fromEntries(lines.map((l) => {
      const ql = q.lines.find((x) => x.rfqLineId === l.rfqLineId);
      return [l.rfqLineId, ql ? {
        rate: s(ql.rate),
        discountPct: Number(ql.discountPct) ? s(ql.discountPct) : "",
        gstRate: s(ql.gstRate),
        qty: s(ql.qty),
        make: ql.make ?? "",
        leadTimeDays: ql.leadTimeDays === null ? "" : String(ql.leadTimeDays),
        moq: s(ql.moq),
        remarks: ql.remarks ?? "",
      } : { ...blankLine(), gstRate: String(l.defaultGst) }];
    })),
  };
}
