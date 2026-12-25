"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Pencil, Plus, RefreshCcw, Search, Star, Tags, Trash2 } from "lucide-react";
import { Button, Input, Textarea, cn } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { callApi, ConfirmButton, ErrorNote, Modal } from "./dialogs";

export type VendorPriceRow = {
  id: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  partyId: number;
  partyCode: string;
  partyName: string;
  vendorItemCode: string | null;
  lastRate: number | null;
  lastSource: string | null;
  lastRefNo: string | null;
  lastQuotedAt: string | null;
  leadTimeDays: number | null;
  moq: number | null;
  preferred: boolean;
  isActive: boolean;
  validUntil: string | null;
  notes: string | null;
};

type Draft = {
  id: number | null;
  itemId: string;
  partyId: string;
  vendorItemCode: string;
  lastRate: string;
  leadTimeDays: string;
  moq: string;
  validUntil: string;
  isPreferred: boolean;
  isActive: boolean;
  notes: string;
};

const SOURCE_LABEL: Record<string, string> = { QUOTE: "Quote", PO: "Purchase order", GRN: "Receipt", MANUAL: "Manual" };
const money = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function draftErrors(d: Draft): Record<string, string> {
  const e: Record<string, string> = {};
  if (!d.itemId) e.itemId = "Choose the item";
  if (!d.partyId) e.partyId = "Choose the vendor";
  if (d.lastRate.trim() && (!Number.isFinite(Number(d.lastRate)) || Number(d.lastRate) < 0)) e.lastRate = "Cannot be negative";
  if (d.leadTimeDays.trim() && !/^\d+$/.test(d.leadTimeDays.trim())) e.leadTimeDays = "Whole days";
  if (d.moq.trim() && (!Number.isFinite(Number(d.moq)) || Number(d.moq) <= 0)) e.moq = "More than zero";
  if (d.isPreferred && !d.isActive) e.isPreferred = "An inactive vendor cannot be preferred";
  return e;
}

/** Vendor price list (ItemVendor): last price, lead time, MOQ and the preferred vendor per item. */
export function VendorPriceList({ rows, items, suppliers, canWrite, today, initialQuery = "" }: {
  rows: VendorPriceRow[];
  items: { id: number; code: string; name: string; uom: string | null }[];
  suppliers: { id: number; code: string; name: string }[];
  canWrite: boolean;
  today: string;
  initialQuery?: string;
}) {
  const router = useRouter();
  const [q, setQ] = useState(initialQuery);
  const [vendor, setVendor] = useState("");
  const [preferredOnly, setPreferredOnly] = useState(false);
  const [showInactive, setShowInactive] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const lowestByItem = useMemo(() => {
    const m = new Map<number, number>();
    for (const r of rows) {
      if (!r.isActive || r.lastRate === null) continue;
      const cur = m.get(r.itemId);
      if (cur === undefined || r.lastRate < cur) m.set(r.itemId, r.lastRate);
    }
    return m;
  }, [rows]);

  const pricedCount = useMemo(() => {
    const m = new Map<number, number>();
    for (const r of rows) if (r.isActive && r.lastRate !== null) m.set(r.itemId, (m.get(r.itemId) ?? 0) + 1);
    return m;
  }, [rows]);

  const shown = rows.filter((r) => {
    if (!showInactive && !r.isActive) return false;
    if (preferredOnly && !r.preferred) return false;
    if (vendor && String(r.partyId) !== vendor) return false;
    if (q.trim()) {
      const hay = `${r.itemCode} ${r.itemName} ${r.partyName} ${r.partyCode} ${r.vendorItemCode ?? ""} ${r.lastRefNo ?? ""}`.toLowerCase();
      return q.toLowerCase().split(/\s+/).filter(Boolean).every((t) => hay.includes(t));
    }
    return true;
  });
  const itemsCovered = new Set(shown.map((r) => r.itemId)).size;

  const open = (r?: VendorPriceRow) => {
    setTried(false);
    setError("");
    setDraft(r ? {
      id: r.id,
      itemId: String(r.itemId),
      partyId: String(r.partyId),
      vendorItemCode: r.vendorItemCode ?? "",
      lastRate: r.lastRate === null ? "" : String(r.lastRate),
      leadTimeDays: r.leadTimeDays === null ? "" : String(r.leadTimeDays),
      moq: r.moq === null ? "" : String(r.moq),
      validUntil: r.validUntil ?? "",
      isPreferred: r.preferred,
      isActive: r.isActive,
      notes: r.notes ?? "",
    } : { id: null, itemId: "", partyId: "", vendorItemCode: "", lastRate: "", leadTimeDays: "", moq: "", validUntil: "", isPreferred: false, isActive: true, notes: "" });
  };
  const errs = draft ? draftErrors(draft) : {};

  async function save() {
    if (!draft) return;
    setTried(true);
    if (Object.keys(errs).length) return;
    setBusy(true);
    setError("");
    const body = {
      itemId: Number(draft.itemId),
      partyId: Number(draft.partyId),
      vendorItemCode: draft.vendorItemCode,
      lastRate: draft.lastRate,
      leadTimeDays: draft.leadTimeDays,
      moq: draft.moq,
      validUntil: draft.validUntil,
      isPreferred: draft.isPreferred,
      isActive: draft.isActive,
      notes: draft.notes,
    };
    const res = draft.id ? await callApi(`/api/item-vendors/${draft.id}`, "PUT", body) : await callApi("/api/item-vendors", "POST", body);
    setBusy(false);
    if (!res.ok) { setError(res.data?.error || "Could not save"); return; }
    setDraft(null);
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2 rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
        <label className="relative block w-full sm:w-72">
          <span className="sr-only">Search the price list</span>
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search item, vendor, code…" className="pl-8" />
        </label>
        <div className="w-full sm:w-64">
          <SearchSelect value={vendor} onChange={(v) => setVendor(v)} placeholder="All vendors" label="Vendor"
            options={suppliers.map((s) => ({ value: s.id, label: s.name, sub: s.code }))} />
        </div>
        <label className="flex items-center gap-1.5 text-sm text-slate-600">
          <input type="checkbox" checked={preferredOnly} onChange={(e) => setPreferredOnly(e.target.checked)} className="h-4 w-4 rounded border-slate-300" /> Preferred only
        </label>
        <label className="flex items-center gap-1.5 text-sm text-slate-600">
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} className="h-4 w-4 rounded border-slate-300" /> Show inactive
        </label>
        <div className="ml-auto text-xs text-slate-500">{shown.length} price{shown.length === 1 ? "" : "s"} · {itemsCovered} item{itemsCovered === 1 ? "" : "s"}</div>
        {canWrite && <Button onClick={() => open()}><Plus className="h-4 w-4" />Add price</Button>}
      </div>

      {rows.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <Tags className="mx-auto h-8 w-8 text-slate-300" />
          <p className="mt-2 text-sm font-medium text-slate-700">The vendor price list is empty</p>
          <p className="mt-1 text-sm text-slate-500">Prices are added automatically when supplier quotes are recorded on an RFQ — or add one by hand.</p>
          {canWrite && <div className="mt-4 flex justify-center"><Button onClick={() => open()}><Plus className="h-4 w-4" />Add price</Button></div>}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <table className="w-full min-w-[860px] border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2">Item</th>
                <th className="px-3 py-2">Vendor</th>
                <th className="px-3 py-2 text-right">Last rate</th>
                <th className="px-3 py-2">Source</th>
                <th className="px-3 py-2 text-right">Lead time</th>
                <th className="px-3 py-2 text-right">MOQ</th>
                <th className="px-3 py-2">Valid until</th>
                <th className="px-3 py-2">Preferred</th>
                {canWrite && <th className="px-3 py-2 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shown.length === 0 && <tr><td colSpan={canWrite ? 9 : 8} className="px-3 py-8 text-center text-sm text-slate-400">No prices match the filters.</td></tr>}
              {shown.map((r) => {
                const lowest = r.lastRate !== null && r.isActive && lowestByItem.get(r.itemId) === r.lastRate;
                const expired = Boolean(r.validUntil && r.validUntil < today);
                return (
                  <tr key={r.id} className={cn("align-top", !r.isActive && "text-slate-400")}>
                    <td className="px-3 py-2">
                      <Link href={`/items/${r.itemId}`} className="font-medium text-slate-800 hover:text-indigo-700">{r.itemCode}</Link>
                      <div className="text-xs text-slate-500">{r.itemName}</div>
                    </td>
                    <td className="px-3 py-2">
                      <Link href={`/parties/${r.partyId}`} className="font-medium text-slate-800 hover:text-indigo-700">{r.partyName}</Link>
                      <div className="text-xs text-slate-500">{[r.partyCode, r.vendorItemCode ? `their code ${r.vendorItemCode}` : null].filter(Boolean).join(" · ")}</div>
                      {!r.isActive && <span className="text-[11px] font-semibold uppercase">inactive</span>}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {r.lastRate !== null ? <span className={cn(lowest && "font-semibold text-emerald-700")}>{money(r.lastRate)}</span> : "—"}
                      {r.lastRate !== null && r.uom && <span className="text-xs text-slate-400"> /{r.uom}</span>}
                      {lowest && (pricedCount.get(r.itemId) ?? 0) > 1 && <div className="text-[10px] font-semibold uppercase text-emerald-700">lowest</div>}
                    </td>
                    <td className="px-3 py-2 text-xs text-slate-600">
                      {r.lastSource ? SOURCE_LABEL[r.lastSource] ?? r.lastSource : "—"}{r.lastRefNo ? ` · ${r.lastRefNo}` : ""}
                      {r.lastQuotedAt && <div className="text-slate-400">{r.lastQuotedAt}</div>}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{r.leadTimeDays !== null ? `${r.leadTimeDays} d` : "—"}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{r.moq ?? "—"}</td>
                    <td className="px-3 py-2 text-xs">{r.validUntil ? <span className={expired ? "font-semibold text-rose-700" : "text-slate-600"}>{r.validUntil}{expired ? " · expired" : ""}</span> : "—"}</td>
                    <td className="px-3 py-2">{r.preferred ? <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-600"><Star className="h-3.5 w-3.5 fill-amber-400" />Preferred</span> : <span className="text-xs text-slate-300">—</span>}</td>
                    {canWrite && (
                      <td className="px-3 py-2">
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="ghost" onClick={() => open(r)}><Pencil className="h-3.5 w-3.5" />Edit</Button>
                          {r.preferred ? (
                            <Button size="sm" variant="ghost" disabled title="Make another vendor preferred (or untick preferred) before deleting"><Trash2 className="h-3.5 w-3.5" />Delete</Button>
                          ) : (
                            <ConfirmButton size="sm" variant="ghost" danger label="Delete" icon={<Trash2 className="h-3.5 w-3.5" />} method="DELETE"
                              endpoint={`/api/item-vendors/${r.id}`} confirmLabel="Delete" message={<p>Remove {r.partyName} from the price list of {r.itemCode}?</p>} />
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={Boolean(draft)} title={draft?.id ? "Edit vendor price" : "Add vendor price"} onClose={() => { if (!busy) setDraft(null); }}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setDraft(null)} disabled={busy}>Cancel</Button>
            <Button onClick={save} disabled={busy}>{busy && <RefreshCcw className="h-3.5 w-3.5 animate-spin" />}Save</Button>
          </>
        )}>
        {draft && (
          <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <div className="sm:col-span-2">
              <span className="mb-1 block text-xs font-medium text-slate-600">Item</span>
              <SearchSelect value={draft.itemId} disabled={Boolean(draft.id)} onChange={(v) => setDraft({ ...draft, itemId: v })} label="Item" placeholder="Choose the item"
                options={items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}`, sub: i.uom ?? undefined }))} />
              {tried && errs.itemId && <span className="text-[11px] text-rose-600">{errs.itemId}</span>}
            </div>
            <div className="sm:col-span-2">
              <span className="mb-1 block text-xs font-medium text-slate-600">Vendor</span>
              <SearchSelect value={draft.partyId} disabled={Boolean(draft.id)} onChange={(v) => setDraft({ ...draft, partyId: v })} label="Vendor" placeholder="Choose the vendor"
                options={suppliers.map((s) => ({ value: s.id, label: s.name, sub: s.code }))} />
              {tried && errs.partyId && <span className="text-[11px] text-rose-600">{errs.partyId}</span>}
            </div>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">Rate (₹ per unit, excl. GST)</span>
              <Input type="number" inputMode="decimal" min={0} step="any" value={draft.lastRate} onChange={(e) => setDraft({ ...draft, lastRate: e.target.value })} />
              {tried && errs.lastRate && <span className="text-[11px] text-rose-600">{errs.lastRate}</span>}
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">Vendor&apos;s item code</span>
              <Input value={draft.vendorItemCode} maxLength={60} onChange={(e) => setDraft({ ...draft, vendorItemCode: e.target.value })} />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">Lead time (days)</span>
              <Input type="number" inputMode="numeric" min={0} step={1} value={draft.leadTimeDays} onChange={(e) => setDraft({ ...draft, leadTimeDays: e.target.value })} />
              {tried && errs.leadTimeDays && <span className="text-[11px] text-rose-600">{errs.leadTimeDays}</span>}
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">Minimum order qty</span>
              <Input type="number" inputMode="decimal" min={0} step="any" value={draft.moq} onChange={(e) => setDraft({ ...draft, moq: e.target.value })} />
              {tried && errs.moq && <span className="text-[11px] text-rose-600">{errs.moq}</span>}
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">Price valid until</span>
              <Input type="date" value={draft.validUntil} onChange={(e) => setDraft({ ...draft, validUntil: e.target.value })} />
            </label>
            <div className="flex flex-col justify-end gap-2">
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" checked={draft.isPreferred} onChange={(e) => setDraft({ ...draft, isPreferred: e.target.checked })} className="h-4 w-4 rounded border-slate-300" />
                Preferred vendor for this item
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" checked={draft.isActive} onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })} className="h-4 w-4 rounded border-slate-300" />
                Active
              </label>
              {tried && errs.isPreferred && <span className="text-[11px] text-rose-600">{errs.isPreferred}</span>}
            </div>
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-xs font-medium text-slate-600">Notes</span>
              <Textarea rows={2} maxLength={500} value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} />
            </label>
            <p className="text-[11px] text-slate-500 sm:col-span-2">Only one vendor per item is preferred — ticking it here makes it the item master&apos;s preferred vendor. Changing the rate by hand records it as a manual price dated today.</p>
            {error && <div className="sm:col-span-2"><ErrorNote>{error}</ErrorNote></div>}
            <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
          </form>
        )}
      </Modal>
    </div>
  );
}
