"use client";

import { useState } from "react";
import type { BomExplosionNode, BomLeafRequirement } from "@/lib/bom";
import { fmtQty } from "@/lib/format";
import { Button, Field, Input, LinkButton } from "./ui";

export type BomExplosionData = {
  tree: BomExplosionNode;
  leaves: BomLeafRequirement[];
};

/** Interactive recursive BOM view; the same server explosion feeds production planning. */
export function BomExplosion({ bomId, initialData, canPlan = true }: {
  bomId: number;
  initialData: BomExplosionData;
  /** Offer "Plan production" (false for BOMs that are not approved for use, or without production access). */
  canPlan?: boolean;
}) {
  const [quantity, setQuantity] = useState("1");
  const [data, setData] = useState(initialData);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const planQuantity = Number(quantity) > 0 ? quantity : "1";

  async function explode(event: React.FormEvent) {
    event.preventDefault();
    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      setError("Enter a quantity greater than zero.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/boms/${bomId}/explosion?qty=${encodeURIComponent(qty)}`);
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "BOM explosion failed");
      setData(body as BomExplosionData);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "BOM explosion failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200 print:hidden">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Recursive BOM explosion</h2>
          <p className="mt-1 text-xs text-slate-500">Assemblies stay visible in the tree; only leaf materials become production consumption lines. Quantities include each line&apos;s scrap allowance and are in the item&apos;s stock unit.</p>
        </div>
        {canPlan && <LinkButton href={`/production/new?bomId=${bomId}&qty=${encodeURIComponent(planQuantity)}`} label="Plan production" variant="secondary" />}
      </div>
      <form onSubmit={explode} className="mt-4 flex flex-wrap items-end gap-3 rounded-lg bg-slate-50 p-3">
        <Field label="Finished quantity" className="w-44">
          <Input type="number" min="0.001" step="any" value={quantity} onChange={(event) => setQuantity(event.target.value)} required />
        </Field>
        <Button type="submit" disabled={busy}>{busy ? "Exploding…" : "Explode quantity"}</Button>
        <span className="pb-2 text-xs text-slate-500">{data.leaves.length} leaf requirement lines</span>
      </form>
      {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}

      <div className={`mt-5 grid gap-5 xl:grid-cols-2 ${busy ? "opacity-60" : ""}`}>
        <div className="min-w-0 rounded-lg ring-1 ring-slate-200">
          <h3 className="border-b border-slate-100 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-slate-500">Assembly tree</h3>
          <ul className="p-4 text-sm">
            <BomTreeNode node={data.tree} root />
          </ul>
        </div>
        <div className="min-w-0 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <h3 className="border-b border-slate-100 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-slate-500">Leaf materials to consume</h3>
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-500">
              <tr><th className="px-3 py-2">Item</th><th className="px-3 py-2 text-right">Net</th><th className="px-3 py-2 text-right">Scrap</th><th className="px-3 py-2 text-right">Required</th><th className="px-3 py-2">BOM path</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.leaves.map((leaf, index) => (
                <tr key={`${leaf.bomItemId}-${leaf.bomPath}-${index}`} className="align-top">
                  <td className="px-3 py-2"><div className="font-semibold text-slate-800">{leaf.itemCode}</div><div className="text-slate-500">{leaf.itemName}</div></td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-slate-600">{fmtQty(leaf.qtyNet ?? leaf.qtyPlanned)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-slate-500">{leaf.scrapPct ? `${fmtQty(leaf.scrapPct)}%` : "—"}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right font-semibold tabular-nums text-indigo-700">{fmtQty(leaf.qtyPlanned)}{leaf.uom ? <span className="ml-1 text-[10px] font-normal text-slate-400">{leaf.uom}</span> : null}</td>
                  <td className="max-w-72 px-3 py-2 text-[11px] leading-5 text-slate-500">{leaf.bomPath}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function BomTreeNode({ node, root = false }: { node: BomExplosionNode; root?: boolean }) {
  const assembly = node.bomId > 0;
  return (
    <li className={root ? "" : "ml-3 border-l border-slate-200 pl-3"}>
      <div className="flex flex-wrap items-center gap-2 rounded-md px-2 py-2 hover:bg-slate-50">
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${assembly ? "bg-indigo-50 text-indigo-700" : "bg-emerald-50 text-emerald-700"}`}>
          {assembly ? "ASSEMBLY" : "LEAF"}
        </span>
        <span className="font-semibold text-slate-800">{node.itemCode}</span>
        <span className="text-slate-500">{node.itemName}</span>
        <span className="ml-auto whitespace-nowrap text-xs tabular-nums text-slate-600">
          {fmtQty(node.requiredQty)}{node.uom ? ` ${node.uom}` : ""} required · {fmtQty(node.qtyPerUnit)}/parent{node.scrapPct ? ` · incl. ${fmtQty(node.scrapPct)}% scrap` : ""}
        </span>
      </div>
      <div className="px-2 pb-1 text-[10px] text-slate-400">{assembly ? node.code : "Purchased / direct material"}</div>
      {!!node.children.length && (
        <ul className="mt-1 space-y-1">
          {node.children.map((child, index) => <BomTreeNode key={`${child.bomId}-${child.itemId}-${child.path}-${index}`} node={child} />)}
        </ul>
      )}
    </li>
  );
}
