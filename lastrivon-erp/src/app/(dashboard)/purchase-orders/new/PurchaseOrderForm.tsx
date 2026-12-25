"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2, TriangleAlert } from "lucide-react";
import { Button, Field, Input, PageHeader, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { fmtMoney, todayISO } from "@/lib/format";
import { takeCreatePreset } from "@/lib/createPreset";

export type PoItemOpt = { id: number; code: string; name: string; purchaseRate: number; gstRate: number; uom: string | null };
export type PoPartyOpt = { id: number; name: string; code: string };
export type PoProjectOpt = { id: number; code: string; name: string };
/** Vendor price list per "itemId:partyId": a valid last rate (or null), the MOQ, where the rate came from. */
export type PoVendorTerms = Record<string, { rate: number | null; moq: number | null; ref: string | null }>;

type Line = { itemId: string; description: string; qty: string; rate: string; rateAuto: boolean; requisitionLineId: number | null };

type Preset = {
  partyId?: unknown; vendorId?: unknown; expectedDate?: unknown; notes?: unknown; projectId?: unknown;
  lines?: { itemId?: unknown; qty?: unknown; rate?: unknown; description?: unknown; requisitionLineId?: unknown }[];
};

const blank = (): Line => ({ itemId: "", description: "", qty: "", rate: "", rateAuto: true, requisitionLineId: null });
const key = (itemId: string | number, partyId: string | number) => `${itemId}:${partyId}`;
const posId = (v: unknown) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/**
 * New purchase order (round 3 · B1). The rate defaults to the supplier's valid last rate from the
 * vendor price list (ItemVendor), else the item's purchase rate; a quantity below the supplier's MOQ
 * shows a warning (not blocking). Optional project and receipt tolerance (0–25 %). The markup keeps
 * the DocForm shape the e2e flow drives: "Supplier" / "Expected delivery" / "Notes" fields, the line
 * table (item select, then description, qty and rate inputs) and the "Create" button.
 */
export function PurchaseOrderForm({
  parties, items, projects, vendorTerms, defaultPartyId, back, indentRequired,
}: {
  parties: PoPartyOpt[];
  items: PoItemOpt[];
  projects: PoProjectOpt[];
  vendorTerms: PoVendorTerms;
  defaultPartyId: number | null;
  back: string;
  indentRequired: boolean;
}) {
  const router = useRouter();
  const [partyId, setPartyId] = useState<string>(defaultPartyId ? String(defaultPartyId) : "");
  const [date, setDate] = useState(todayISO());
  const [expectedDate, setExpectedDate] = useState("");
  const [tolerance, setTolerance] = useState("");
  const [projectId, setProjectId] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<Line[]>([blank()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const itemMap = useMemo(() => new Map(items.map((i) => [String(i.id), i])), [items]);
  const partyOptions = useMemo<SearchSelectOption[]>(() => parties.map((p) => ({ value: p.id, label: p.name, sub: p.code })), [parties]);
  const itemOptions = useMemo<SearchSelectOption[]>(() => items.map((i) => ({
    value: i.id,
    label: `${i.code} · ${i.name}`,
    sub: [i.purchaseRate ? fmtMoney(i.purchaseRate) : null, `GST ${i.gstRate}%`].filter(Boolean).join(" · "),
  })), [items]);

  const defaultRate = (itemId: string, party: string): string => {
    const listed = party ? vendorTerms[key(itemId, party)]?.rate ?? null : null;
    const item = itemMap.get(itemId);
    const rate = listed ?? item?.purchaseRate ?? 0;
    return rate ? String(rate) : "0";
  };

  // One-shot hand-off from another screen (setCreatePreset("/purchase-orders/new", …)).
  useEffect(() => {
    const preset = takeCreatePreset<Preset>("/purchase-orders/new");
    if (!preset) return;
    const party = posId(preset.partyId ?? preset.vendorId);
    const partyStr = party && parties.some((p) => p.id === party) ? String(party) : "";
    /* eslint-disable react-hooks/set-state-in-effect -- applying a one-shot preset once on mount */
    if (partyStr) setPartyId(partyStr);
    if (typeof preset.expectedDate === "string") setExpectedDate(preset.expectedDate.slice(0, 10));
    if (typeof preset.notes === "string") setNotes(preset.notes);
    const project = posId(preset.projectId);
    if (project && projects.some((p) => p.id === project)) setProjectId(String(project));
    const pre = (preset.lines ?? []).flatMap((l): Line[] => {
      const itemId = posId(l.itemId);
      if (!itemId || !itemMap.has(String(itemId))) return [];
      const item = itemMap.get(String(itemId))!;
      const rate = Number(l.rate);
      return [{
        itemId: String(itemId),
        description: typeof l.description === "string" ? l.description : item.name,
        qty: Number(l.qty) > 0 ? String(l.qty) : "",
        rate: Number.isFinite(rate) && rate >= 0 && l.rate !== undefined && l.rate !== null && l.rate !== "" ? String(rate) : defaultRate(String(itemId), partyStr),
        rateAuto: !(l.rate !== undefined && l.rate !== null && l.rate !== ""),
        requisitionLineId: posId(l.requisitionLineId),
      }];
    });
    if (pre.length) setLines(pre);
    /* eslint-enable react-hooks/set-state-in-effect */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function changeParty(value: string) {
    setPartyId(value);
    // Rates the user did not type follow the newly chosen supplier's price list.
    setLines((ls) => ls.map((l) => (l.itemId && l.rateAuto ? { ...l, rate: defaultRate(l.itemId, value) } : l)));
  }

  function setLine(i: number, patch: Partial<Line>) {
    setLines((ls) => ls.map((l, idx) => {
      if (idx !== i) return l;
      const next = { ...l, ...patch };
      if (patch.itemId !== undefined && patch.itemId !== l.itemId) {
        const item = itemMap.get(patch.itemId);
        next.rate = patch.itemId ? defaultRate(patch.itemId, partyId) : "";
        next.rateAuto = true;
        next.requisitionLineId = null;
        if (item && !l.description) next.description = item.name;
      }
      if (patch.rate !== undefined) next.rateAuto = false;
      return next;
    }));
  }

  const totals = useMemo(() => {
    let subtotal = 0;
    let gst = 0;
    for (const l of lines) {
      const amount = (Number(l.qty) || 0) * (Number(l.rate) || 0);
      subtotal += amount;
      gst += (amount * (itemMap.get(l.itemId)?.gstRate ?? 0)) / 100;
    }
    const r = (n: number) => Math.round(n * 100) / 100;
    return { subtotal: r(subtotal), gst: r(gst), total: r(subtotal) + r(gst) };
  }, [lines, itemMap]);

  const hint = (l: Line): { text: string; warn: boolean } | null => {
    if (!l.itemId) return null;
    const terms = partyId ? vendorTerms[key(l.itemId, partyId)] : undefined;
    const qty = Number(l.qty) || 0;
    if (terms?.moq && qty > 0 && qty < terms.moq) return { text: `Below this supplier's MOQ of ${terms.moq}`, warn: true };
    if (terms?.rate) return { text: `Last rate ${fmtMoney(terms.rate)}${terms.ref ? ` (${terms.ref})` : ""}${terms.moq ? ` · MOQ ${terms.moq}` : ""}`, warn: false };
    if (terms?.moq) return { text: `MOQ ${terms.moq}`, warn: false };
    return null;
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const payload = {
        partyId,
        date,
        expectedDate,
        notes,
        receiptTolerancePct: tolerance,
        projectId,
        lines: lines
          .filter((l) => l.itemId || l.description.trim() || l.qty || l.rate)
          .map((l) => ({ itemId: l.itemId, description: l.description, qty: l.qty, rate: l.rate, requisitionLineId: l.requisitionLineId })),
      };
      const res = await fetch("/api/purchase-orders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      router.push(data.id ? `/purchase-orders/${data.id}` : "/purchase-orders");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <PageHeader title="New Purchase Order" subtitle="Submit for approval; goods receipt (GRN) brings stock in" actions={
        <>
          <Button variant="secondary" onClick={() => router.push(back)}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Create"}</Button>
        </>
      } />
      {indentRequired && (
        <p className="mb-4 flex flex-wrap items-center gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          <TriangleAlert className="h-4 w-4" />
          Company policy: purchase orders are raised from approved indents.
          <Link href="/requisitions?tab=approved" className="font-medium underline">Open approved requisitions</Link>
        </p>
      )}
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Supplier" hint={parties.length ? undefined : "No active supplier yet — add one under Parties"}>
            <SearchSelect value={partyId} required label="Supplier" placeholder="Select…" options={partyOptions} onChange={(v) => changeParty(v)} />
          </Field>
          <Field label="PO date">
            <Input type="date" value={date} required onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="Expected delivery">
            <Input type="date" value={expectedDate} onChange={(e) => setExpectedDate(e.target.value)} />
          </Field>
          <Field label="Receipt tolerance %" hint="Over-receipt allowed on a GRN (0–25 %)">
            <Input type="number" step="any" min={0} max={25} value={tolerance} placeholder="0" onChange={(e) => setTolerance(e.target.value)} />
          </Field>
          {projects.length > 0 && (
            <Field label="Project" hint="Optional: book this material to a project">
              <Select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">— none —</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
              </Select>
            </Field>
          )}
          <Field label="Notes" className="sm:col-span-2">
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>

        <div className="mt-6 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-2 py-2 text-left font-semibold">Item</th>
                <th className="px-2 py-2 text-left font-semibold">Description</th>
                <th className="px-2 py-2 text-left font-semibold">Qty</th>
                <th className="px-2 py-2 text-left font-semibold">Rate</th>
                <th className="px-2 py-2 text-left font-semibold">Price list</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {lines.map((l, i) => {
                const h = hint(l);
                return (
                  <tr key={i}>
                    <td className="px-2 py-1.5">
                      <SearchSelect value={l.itemId} onChange={(v) => setLine(i, { itemId: v })} className="!py-1 min-w-44"
                        options={itemOptions} placeholder="Select item…" clearable={false} label="Item" aria-label={`Item, line ${i + 1}`} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} className="!py-1 min-w-36" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" step="any" value={l.qty} onChange={(e) => setLine(i, { qty: e.target.value })} className="!py-1 !w-24" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" step="any" value={l.rate} onChange={(e) => setLine(i, { rate: e.target.value })} className="!py-1 !w-24" />
                    </td>
                    <td className="px-2 py-1.5 text-xs">
                      {h ? <span className={h.warn ? "font-medium text-amber-700" : "text-slate-500"}>{h.text}</span> : <span className="text-slate-300">—</span>}
                      {l.requisitionLineId ? <span className="ml-1 rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-700">indent</span> : null}
                    </td>
                    <td className="px-2">
                      <button type="button" aria-label={`Remove line ${i + 1}`} onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, x) => x !== i) : ls))}
                        className="text-slate-400 hover:text-rose-500"><Trash2 className="h-4 w-4" /></button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setLines((ls) => [...ls, blank()])}>
          <Plus className="h-3.5 w-3.5" /> Add line
        </Button>

        <div className="mt-4 ml-auto w-full max-w-xs space-y-1 text-sm">
          <div className="flex justify-between text-slate-600"><span>Subtotal</span><span className="tabular-nums">{fmtMoney(totals.subtotal)}</span></div>
          <div className="flex justify-between text-slate-600"><span>GST (item rates)</span><span className="tabular-nums">{fmtMoney(totals.gst)}</span></div>
          <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
            <span>Total</span><span className="tabular-nums">{fmtMoney(totals.total)}</span>
          </div>
        </div>
      </div>
    </form>
  );
}
