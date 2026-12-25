"use client";

import Link from "next/link";
import { useState } from "react";
import { ClipboardList, Factory, PackageSearch, ShoppingCart } from "lucide-react";
import type { BomPlan } from "@/lib/bom";
import { fmtMoney, fmtQty } from "@/lib/format";
import { Button, Input, cn } from "../ui";

/**
 * "Plan production": quantity to produce → per component required (with scrap), taken from
 * free stock, still to make / buy (after open POs and requisitions), with one-click
 * requisition for the shortages. Sub-assemblies are exploded only for what is not in stock.
 */
export function BomPlanner({
  bomId, finishedItemId, initialPlan, initialError, canRequisition, canProduction, canJobcard, blockedReason = null,
}: {
  bomId: number;
  finishedItemId: number;
  initialPlan: BomPlan | null;
  initialError?: string;
  canRequisition: boolean;
  canProduction: boolean;
  canJobcard: boolean;
  /** Why production batches and work orders can't be planned from this BOM (not approved, superseded). */
  blockedReason?: string | null;
}) {
  const [qty, setQty] = useState(String(initialPlan?.qty ?? 1));
  const [plan, setPlan] = useState<BomPlan | null>(initialPlan);
  const [error, setError] = useState(initialError ?? "");
  const [busy, setBusy] = useState(false);

  async function recalc(e?: React.FormEvent) {
    e?.preventDefault();
    const q = Number(qty);
    if (!Number.isFinite(q) || q <= 0) { setError("Enter a quantity greater than zero."); return; }
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/boms/${bomId}/plan?qty=${encodeURIComponent(q)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Planning failed");
      setPlan(data as BomPlan);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Planning failed");
    } finally {
      setBusy(false);
    }
  }

  const planQty = plan?.qty ?? (Number(qty) || 1);
  const reqHref = plan && plan.buy.length
    ? `/requisitions/new?lines=${encodeURIComponent(plan.buy.map((b) => `${b.itemId}:${b.qty}`).join(","))}&bomId=${bomId}&qty=${encodeURIComponent(planQty)}`
    : null;
  const stock = plan?.stockIncluded ?? false;

  return (
    <section className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200 print:hidden">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900"><PackageSearch className="h-4 w-4 text-indigo-600" /> Plan production</h2>
          <p className="mt-1 text-xs text-slate-500">
            {stock
              ? "Each level is netted against free stock (on hand − reserved), then open POs and requisitions. Sub-assemblies are exploded only for what is not in stock."
              : "Gross requirements only — stock figures are hidden for your role."}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {reqHref && canRequisition && (
            <Link href={reqHref} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700">
              <ShoppingCart className="h-3.5 w-3.5" /> {stock ? "Create requisition for shortages" : "Create requisition for requirements"} ({plan?.buy.length})
            </Link>
          )}
          {canProduction && !blockedReason && (
            <Link href={`/production/new?bomId=${bomId}&qty=${encodeURIComponent(planQty)}`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Factory className="h-3.5 w-3.5" /> Plan production batch
            </Link>
          )}
          {canJobcard && !blockedReason && (
            <Link href={`/jobcards/new?itemId=${finishedItemId}&bomId=${bomId}&qty=${encodeURIComponent(planQty)}`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <ClipboardList className="h-3.5 w-3.5" /> New jobcard
            </Link>
          )}
        </div>
      </div>

      <form onSubmit={recalc} className="mt-4 flex flex-wrap items-end gap-3 rounded-lg bg-slate-50 p-3">
        <label className="block w-44">
          <span className="mb-1 block text-xs font-medium text-slate-600">Quantity to produce</span>
          <Input type="number" min="0.001" step="any" value={qty} onChange={(e) => setQty(e.target.value)} required />
        </label>
        <Button type="submit" disabled={busy}>{busy ? "Planning…" : "Plan"}</Button>
        {plan && (
          <div className="flex flex-wrap gap-2 pb-1 text-xs">
            <Chip label="Lines" value={String(plan.totals.lines)} />
            {stock && <Chip label="Short" value={String(plan.totals.shortLines)} tone={plan.totals.shortLines ? "rose" : "emerald"} />}
            {stock && <Chip label="Items to buy" value={String(plan.totals.buyItems)} tone={plan.totals.buyItems ? "amber" : "emerald"} />}
            {stock && <Chip label="Est. purchase" value={fmtMoney(plan.totals.estPurchaseCost)} />}
            <Chip label={`Material cost for ${fmtQty(plan.qty)}`} value={fmtMoney(plan.totals.materialCost)} tone="indigo" />
          </div>
        )}
      </form>
      {blockedReason && (canProduction || canJobcard) && (
        <p className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200" data-testid="bom-planner-blocked">{blockedReason}</p>
      )}
      {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}

      {plan && (
        <div className={cn("mt-4 overflow-x-auto rounded-lg ring-1 ring-slate-200", busy && "opacity-60")}>
          <table className="w-full min-w-[960px] border-collapse text-xs">
            <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-3 py-2">Component</th>
                <th className="px-3 py-2">Action</th>
                <th className="px-3 py-2 text-right">Required</th>
                {stock && <th className="px-3 py-2 text-right">From stock</th>}
                {stock && <th className="px-3 py-2 text-right">To make / buy</th>}
                {stock && <th className="px-3 py-2 text-right">On order</th>}
                {stock && <th className="px-3 py-2 text-right">Requested</th>}
                {stock && <th className="px-3 py-2 text-right">To buy</th>}
                <th className="px-3 py-2">Vendor</th>
                {stock && <th className="px-3 py-2 text-right">Est. cost</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {plan.rows.map((r, i) => (
                <tr key={`${r.bomItemId}-${r.path}-${i}`} className={cn(r.action === "BUY" && r.toBuy > 0 && stock ? "bg-rose-50/50" : "")}>
                  <td className="px-3 py-2" style={{ paddingLeft: `${0.75 + (r.level - 1) * 1.25}rem` }}>
                    <div className="font-semibold text-slate-800">{r.level > 1 ? "↳ " : ""}{r.itemCode}</div>
                    <div className="text-slate-500">{r.itemName}{r.scrapPct ? ` · scrap ${fmtQty(r.scrapPct)}%` : ""}</div>
                  </td>
                  <td className="px-3 py-2">
                    {r.action === "MAKE"
                      ? <Link href={`/boms/${r.subBomId}`} className="rounded bg-indigo-50 px-1.5 py-0.5 font-semibold text-indigo-700 hover:underline">MAKE · {r.subBomCode}</Link>
                      : <span className="rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-600">BUY</span>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right font-semibold tabular-nums text-slate-800">{fmtQty(r.gross)} <span className="font-normal text-slate-400">{r.uom ?? ""}</span></td>
                  {stock && <td className="px-3 py-2 text-right tabular-nums text-emerald-700">{fmtQty(r.fromStock)}</td>}
                  {stock && <td className={cn("px-3 py-2 text-right tabular-nums", r.net > 0 ? "font-semibold text-amber-700" : "text-slate-400")}>{fmtQty(r.net)}</td>}
                  {stock && <td className="px-3 py-2 text-right tabular-nums text-slate-600">{r.action === "BUY" ? fmtQty(r.onOrder) : "—"}</td>}
                  {stock && <td className="px-3 py-2 text-right tabular-nums text-slate-600">{r.action === "BUY" ? fmtQty(r.requested) : "—"}</td>}
                  {stock && <td className={cn("px-3 py-2 text-right tabular-nums", r.toBuy > 0 ? "font-semibold text-rose-600" : "text-slate-400")}>{r.action === "BUY" ? fmtQty(r.toBuy) : "—"}</td>}
                  <td className="px-3 py-2 text-slate-600">{r.vendorName ?? (r.action === "BUY" ? <span className="text-slate-400">—</span> : "")}</td>
                  {stock && <td className="px-3 py-2 text-right tabular-nums text-slate-700">{r.action === "BUY" && r.toBuy > 0 ? fmtMoney(r.estCost) : ""}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {plan && stock && plan.make.length > 0 && (
        <p className="mt-3 text-xs text-slate-600">
          <span className="font-semibold">Sub-assemblies to make first: </span>
          {plan.make.map((m, i) => (
            <span key={`${m.itemId}-${i}`}>{i ? ", " : ""}<Link href={`/boms/${m.bomId}`} className="text-indigo-700 hover:underline">{m.itemCode}</Link> × {fmtQty(m.qty)}{m.uom ? ` ${m.uom}` : ""}</span>
          ))}
        </p>
      )}
    </section>
  );
}

function Chip({ label, value, tone }: { label: string; value: string; tone?: "rose" | "emerald" | "amber" | "indigo" }) {
  const cls = tone === "rose" ? "bg-rose-50 text-rose-700 ring-rose-200" : tone === "emerald" ? "bg-emerald-50 text-emerald-700 ring-emerald-200" : tone === "amber" ? "bg-amber-50 text-amber-700 ring-amber-200" : tone === "indigo" ? "bg-indigo-50 text-indigo-700 ring-indigo-200" : "bg-white text-slate-700 ring-slate-200";
  return <span className={cn("rounded-full px-2.5 py-1 ring-1", cls)}><span className="opacity-70">{label}:</span> <span className="font-semibold">{value}</span></span>;
}
