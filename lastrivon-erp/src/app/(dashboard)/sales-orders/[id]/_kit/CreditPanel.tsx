import { ShieldAlert, ShieldCheck } from "lucide-react";
import { fmtDateTime, fmtMoney } from "@/lib/format";

/** The parts of lib/creditExposure CreditCheck the panel shows (client-safe copy of the shape). */
export type CreditView = {
  limit: number | null;
  unlimited: boolean;
  receivable: number;
  openOrderValue: number;
  exposure: number;
  orderTotal: number;
  projected: number;
  available: number | null;
  over: boolean;
  excess: number;
};

export type CreditOverrideView = { reason: string | null; byName: string | null; at: Date | string | null };

/**
 * Round 3 · C4: a customer's credit position against the document (server-safe).
 * `pending` = the gate still runs (a draft order's confirm, a quotation's convert): an over-limit
 * position then explains the override; otherwise the panel is informational.
 */
export function CreditPanel({ credit, docLabel, pending, canOverride, override }: {
  credit: CreditView;
  /** "This order", "This quotation", "Still to invoice on this order". */
  docLabel: string;
  pending: boolean;
  canOverride: boolean;
  override?: CreditOverrideView | null;
}) {
  if (credit.unlimited) {
    return (
      <section className="rounded-xl bg-white p-4 text-sm shadow-sm ring-1 ring-slate-200" aria-label="Credit status" data-testid="credit-panel">
        <div className="flex items-center gap-2 font-semibold text-slate-800">
          <ShieldCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" /> Credit
        </div>
        <p className="mt-1 text-slate-500">No credit limit is set for this customer, so the order is not checked against one.</p>
        {override?.at && <OverrideNote override={override} />}
      </section>
    );
  }
  const limit = credit.limit ?? 0;
  const pct = limit > 0 ? Math.min(100, Math.round((credit.projected / limit) * 100)) : 0;
  const usedPct = limit > 0 ? Math.min(100, Math.round((credit.exposure / limit) * 100)) : 0;
  const tone = credit.over ? "bg-rose-500" : pct >= 85 ? "bg-amber-500" : "bg-emerald-500";
  return (
    <section className={`rounded-xl bg-white p-4 text-sm shadow-sm ring-1 ${credit.over && pending ? "ring-rose-300" : "ring-slate-200"}`}
      aria-label="Credit status" data-testid="credit-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-semibold text-slate-800">
          {credit.over ? <ShieldAlert className="h-4 w-4 text-rose-600" aria-hidden="true" /> : <ShieldCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" />}
          Credit
        </div>
        <div className={`text-xs font-semibold ${credit.over ? "text-rose-700" : "text-emerald-700"}`}>
          {credit.over ? `${fmtMoney(credit.excess)} over the limit` : `Within the limit${credit.available !== null ? ` · ${fmtMoney(Math.max(0, credit.available - credit.orderTotal))} headroom after this` : ""}`}
        </div>
      </div>
      <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-100" aria-hidden="true">
        <div className="flex h-2">
          <div className="h-2 bg-slate-400" style={{ width: `${usedPct}%` }} />
          <div className={`h-2 ${tone}`} style={{ width: `${Math.max(0, pct - usedPct)}%` }} />
        </div>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-3">
        <Row k="Credit limit" v={fmtMoney(limit)} />
        <Row k="Outstanding (ledger)" v={fmtMoney(credit.receivable)} />
        <Row k="Other open orders" v={fmtMoney(credit.openOrderValue)} />
        <Row k={docLabel} v={fmtMoney(credit.orderTotal)} />
        <Row k="Projected exposure" v={fmtMoney(credit.projected)} strong />
        <Row k="Available before this" v={credit.available === null ? "-" : fmtMoney(credit.available)} />
      </dl>
      {pending && credit.over && (
        <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200">
          Going ahead needs a credit override reason{canOverride
            ? " — you hold the Credit override right; you will be asked for the reason."
            : ". Collect payment first, or ask a user with the Credit override right (a manager or the sales head) to go ahead."}
        </p>
      )}
      {override?.at && <OverrideNote override={override} />}
    </section>
  );
}

function Row({ k, v, strong }: { k: string; v: string; strong?: boolean }) {
  return (
    <div>
      <dt className="text-slate-400">{k}</dt>
      <dd className={`tabular-nums ${strong ? "font-semibold text-slate-900" : "text-slate-700"}`}>{v}</dd>
    </div>
  );
}

function OverrideNote({ override }: { override: CreditOverrideView }) {
  return (
    <p className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-inset ring-amber-200" data-testid="credit-override-note">
      Credit limit overridden{override.byName ? ` by ${override.byName}` : ""}{override.at ? ` on ${fmtDateTime(override.at)}` : ""}
      {override.reason ? <>: <span className="font-medium">{override.reason}</span></> : null}
    </p>
  );
}
