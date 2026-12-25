"use client";
import { todayISO } from "@/lib/format";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

export type SuggestionRow = {
  itemId: number;
  code: string;
  name: string;
  uom: string;
  /** On hand in every warehouse. */
  stock: number;
  held: number;
  reserved: number;
  /** Available to promise: nettable stock − held − reserved. */
  available: number;
  /** Unreserved shortage of open material requirements with no indent yet. */
  mrShort: number;
  mrNumbers: string[];
  /** available − mrShort: the number the suggestion is based on. */
  projected: number;
  minStock: number;
  suggestedQty: number;
  lastRate: number | null;
  vendorId: number | null;
  vendorName: string | null;
  lastPoNo: string | null;
};

const qty = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 3 });
const money = (n: number | null) =>
  n == null ? "—" : `₹ ${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function SuggestionsTable({ rows, canWrite }: { rows: SuggestionRow[]; canWrite: boolean }) {
  const router = useRouter();
  const [checked, setChecked] = useState<Record<number, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [createdPos, setCreatedPos] = useState<{ id: number; label: string }[]>([]);

  const selected = rows.filter((r) => checked[r.itemId]);
  const byVendor = useMemo(() => {
    const m = new Map<string, { vendorId: number | null; vendorName: string; lines: typeof rows }>();
    for (const r of selected) {
      const key = String(r.vendorId ?? "none");
      const g = m.get(key) ?? { vendorId: r.vendorId, vendorName: r.vendorName ?? "(no purchase history — pick a vendor on the PO)", lines: [] as typeof rows };
      g.lines.push(r);
      m.set(key, g);
    }
    return [...m.values()];
  }, [selected]);

  async function createPos() {
    setBusy(true); setError(""); setDone(""); setCreatedPos([]);
    const createable = byVendor.filter((g) => g.vendorId);
    const skipped = byVendor.filter((g) => !g.vendorId);
    if (!createable.length) {
      setError("Pick items with a purchase history first — items without a last vendor need one set on the PO");
      setBusy(false);
      return;
    }
    const created: { id: number; label: string }[] = [];
    const createdItemIds: number[] = [];
    let failure: { vendor: string; message: string } | null = null;
    // POs are created one vendor at a time; a later failure must not hide the POs already created.
    for (const g of createable) {
      try {
        const res = await fetch("/api/purchase-orders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            partyId: g.vendorId,
            date: todayISO(),
            notes: "Auto-created from purchase suggestions",
            lines: g.lines.map((r) => ({ itemId: r.itemId, description: r.name, qty: r.suggestedQty, rate: r.lastRate ?? 0 })),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        created.push({ id: Number(data.id), label: `${g.vendorName} · ${g.lines.length} line(s)` });
        createdItemIds.push(...g.lines.map((l) => l.itemId));
      } catch (e) {
        failure = { vendor: g.vendorName, message: e instanceof Error ? e.message : "Request failed" };
        break;
      }
    }
    // Un-tick only what became a PO, so the failed vendor's lines stay selected for a retry.
    setChecked((state) => {
      const next = { ...state };
      for (const id of createdItemIds) delete next[id];
      return next;
    });
    setCreatedPos(created);
    const skippedNote = skipped.length ? ` Skipped (no last vendor): ${skipped.flatMap((s) => s.lines.map((l) => l.code)).join(", ")}.` : "";
    if (failure) {
      setError(`Created ${created.length} PO${created.length === 1 ? "" : "s"}, failed on vendor ${failure.vendor}: ${failure.message}. Its lines are still selected — fix and retry.`);
    }
    if (created.length) {
      setDone(`Draft PO${created.length > 1 ? "s" : ""} created — open to review and submit.${failure ? "" : skippedNote}`);
      router.refresh();
    }
    setBusy(false);
  }

  return (
    <div className="space-y-4">
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {done && (
        <div className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700 ring-1 ring-emerald-200">
          <p>{done}</p>
          {createdPos.length > 0 && (
            <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
              {createdPos.map((po) => (
                <li key={po.id}>
                  <Link href={`/purchase-orders/${po.id}`} className="font-medium underline underline-offset-2 hover:text-emerald-900">
                    {po.label} →
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              {canWrite && <th className="px-3 py-2 text-left w-8" />}
              <th className="px-3 py-2 text-left">Item</th>
              <th className="px-3 py-2 text-right">Stock</th>
              <th className="px-3 py-2 text-right">Reserved</th>
              <th className="px-3 py-2 text-right">Available</th>
              <th className="px-3 py-2 text-right">MR short</th>
              <th className="px-3 py-2 text-right">Projected</th>
              <th className="px-3 py-2 text-right">Min</th>
              <th className="px-3 py-2 text-right">Suggested qty</th>
              <th className="px-3 py-2 text-right">Last rate</th>
              <th className="px-3 py-2 text-left">Last vendor</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r) => (
              <tr key={r.itemId} className={`hover:bg-indigo-50/30 ${checked[r.itemId] ? "bg-indigo-50/40" : ""}`}>
                {canWrite && (
                  <td className="px-3 py-2">
                    <input type="checkbox" checked={!!checked[r.itemId]} onChange={(e) => setChecked((s) => ({ ...s, [r.itemId]: e.target.checked }))} className="h-4 w-4 rounded" />
                  </td>
                )}
                <td className="px-3 py-2 text-sm">
                  <a href={`/items/${r.itemId}`} className="font-medium text-indigo-700 hover:underline">{r.code}</a>
                  <span className="block text-xs text-slate-500">{r.name}</span>
                </td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{qty(r.stock)} {r.uom}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums text-slate-500">
                  {r.reserved > 0 ? qty(r.reserved) : "—"}
                  {r.held > 0 && <span className="block text-[11px] text-amber-600">{qty(r.held)} held</span>}
                </td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{qty(r.available)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums text-slate-500">
                  {r.mrShort > 0 ? qty(r.mrShort) : "—"}
                  {r.mrNumbers.length > 0 && <span className="block text-[11px] text-slate-400">{r.mrNumbers.join(", ")}</span>}
                </td>
                <td className="px-3 py-2 text-right text-sm tabular-nums text-rose-600 font-medium">{qty(r.projected)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums text-slate-500">{qty(r.minStock)}</td>
                <td className="px-3 py-2 text-right text-sm font-semibold tabular-nums text-indigo-700">{qty(r.suggestedQty)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{money(r.lastRate)}</td>
                <td className="px-3 py-2 text-sm text-slate-600">{r.vendorName ?? "—"}{r.lastPoNo && <span className="block text-xs text-slate-400">{r.lastPoNo}</span>}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={canWrite ? 11 : 10} className="px-3 py-8 text-center text-sm text-slate-400">Nothing to reorder — every stocked item is projected above its minimum level.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {canWrite && rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <button
            disabled={busy || selected.length === 0} onClick={createPos}
            className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-40">
            {busy ? "Creating…" : `Create draft PO${byVendor.length > 1 ? `s (${byVendor.length})` : ""} for ${selected.length} item(s)`}
          </button>
          {selected.length > 0 && (
            <span className="text-xs text-slate-500">
              {byVendor.map((g) => `${g.vendorName} — ${g.lines.map((l) => l.code).join(", ")}`).join(" · ")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
