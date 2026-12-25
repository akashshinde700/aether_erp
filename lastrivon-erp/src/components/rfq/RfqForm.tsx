"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Info, Lightbulb, Plus, RefreshCcw, Trash2, UserPlus, X } from "lucide-react";
import { Button, Card, Field, Input, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { callApi, ErrorNote } from "./dialogs";

export type RfqItemOption = {
  id: number;
  code: string;
  name: string;
  uom: string | null;
  gstRate: number;
  purchaseRate: number | null;
  preferredVendorId: number | null;
  spec: string;
};
export type RfqSupplierOption = { id: number; code: string; name: string; email: string | null; city: string | null; stateCode: number | null };
export type RfqFormLine = {
  key: string;
  itemId: number | null;
  description: string;
  qty: string;
  uom: string;
  requiredBy: string;
  specs: string;
  requisitionLineId: number | null;
  /** Requisition quantity (upper limit) for lines from a requisition. */
  maxQty: number | null;
};
export type RfqFormValues = {
  date: string;
  dueDate: string;
  terms: string;
  notes: string;
  requisitionId: number | null;
  lines: RfqFormLine[];
  suppliers: { partyId: number; contactEmail: string }[];
};

let seq = 0;
export function blankRfqLine(): RfqFormLine {
  seq += 1;
  return { key: `n${Date.now()}-${seq}`, itemId: null, description: "", qty: "", uom: "", requiredBy: "", specs: "", requisitionLineId: null, maxQty: null };
}

type Errors = Record<string, string>;

function validate(v: RfqFormValues, today: string, headerOnly: boolean, originalDue: string): Errors {
  const e: Errors = {};
  if (!headerOnly) {
    if (!v.date) e.date = "Enter the RFQ date";
    else if (v.date > today) e.date = "The RFQ date cannot be in the future";
  }
  if (v.dueDate) {
    if (v.date && v.dueDate < v.date) e.dueDate = "Cannot be before the RFQ date";
    else if (v.dueDate < today && v.dueDate !== originalDue) e.dueDate = "This date has passed";
  } else if (headerOnly) {
    e.dueDate = "A sent RFQ needs a due date";
  }
  if (headerOnly) return e;
  const used = v.lines.filter((l) => l.itemId || l.description.trim() || l.qty.trim());
  if (!used.length) e.lines = "Add at least one line";
  const seen = new Map<number, number>();
  v.lines.forEach((l, i) => {
    if (!(l.itemId || l.description.trim() || l.qty.trim())) return;
    if (!l.itemId && !l.description.trim()) e[`line.${l.key}.description`] = "Choose an item or describe it";
    const q = Number(l.qty);
    if (!l.qty.trim() || !Number.isFinite(q) || q <= 0) e[`line.${l.key}.qty`] = "More than zero";
    else if (l.maxQty !== null && q > l.maxQty + 1e-9) e[`line.${l.key}.qty`] = `Requisition has ${l.maxQty}`;
    if (l.requiredBy && v.date && l.requiredBy < v.date) e[`line.${l.key}.requiredBy`] = "Before the RFQ date";
    if (l.itemId) {
      const prev = seen.get(l.itemId);
      if (prev !== undefined) e[`line.${l.key}.item`] = `Same item as line ${prev + 1}`;
      else seen.set(l.itemId, i);
    }
  });
  v.suppliers.forEach((s) => {
    if (s.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.contactEmail)) e[`supplier.${s.partyId}`] = "Not a valid email";
  });
  return e;
}

/**
 * Create / edit an RFQ. `headerOnly` (sent RFQs) edits only the due date, terms and notes —
 * lines and suppliers are locked once the RFQ went out.
 */
export function RfqForm({
  mode, rfqId, version, headerOnly = false, initial, items, suppliers, suggestions = [], requisitionLabel, today, cancelHref,
}: {
  mode: "create" | "edit";
  rfqId?: number;
  version?: string;
  headerOnly?: boolean;
  initial: RfqFormValues;
  items: RfqItemOption[];
  suppliers: RfqSupplierOption[];
  suggestions?: { partyId: number; reasons: string[] }[];
  requisitionLabel?: string | null;
  today: string;
  cancelHref: string;
}) {
  const router = useRouter();
  const [v, setV] = useState<RfqFormValues>(initial);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState("");
  const errors = useMemo(() => validate(v, today, headerOnly, mode === "edit" ? initial.dueDate : ""), [v, today, headerOnly, mode, initial.dueDate]);
  const show = (key: string) => (submitted ? errors[key] : undefined);

  const itemOptions: SearchSelectOption[] = useMemo(
    () => items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}`, sub: i.uom ?? undefined, keywords: i.spec })),
    [items],
  );
  const supplierById = useMemo(() => new Map(suppliers.map((s) => [s.id, s])), [suppliers]);
  const chosen = new Set(v.suppliers.map((s) => s.partyId));
  const supplierOptions: SearchSelectOption[] = suppliers
    .filter((s) => !chosen.has(s.id))
    .map((s) => ({ value: s.id, label: s.name, sub: [s.code, s.city].filter(Boolean).join(" · "), keywords: s.email ?? undefined }));
  const openSuggestions = suggestions.filter((s) => !chosen.has(s.partyId) && supplierById.has(s.partyId));

  const setLine = (key: string, patch: Partial<RfqFormLine>) =>
    setV((p) => ({ ...p, lines: p.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)) }));
  const pickItem = (key: string, raw: string) => {
    const item = items.find((i) => String(i.id) === raw) ?? null;
    setV((p) => ({
      ...p,
      lines: p.lines.map((l) => {
        if (l.key !== key) return l;
        const prevItem = items.find((i) => i.id === l.itemId);
        const autoDesc = !l.description.trim() || (prevItem && l.description === prevItem.name);
        const autoSpec = !l.specs.trim() || (prevItem && l.specs === prevItem.spec);
        return {
          ...l,
          itemId: item?.id ?? null,
          description: item && autoDesc ? item.name : l.description,
          uom: item ? item.uom ?? l.uom : l.uom,
          specs: item && autoSpec ? item.spec : l.specs,
        };
      }),
    }));
  };
  const addSupplier = (partyId: number) => {
    const s = supplierById.get(partyId);
    if (!s || chosen.has(partyId)) return;
    setV((p) => ({ ...p, suppliers: [...p.suppliers, { partyId, contactEmail: s.email ?? "" }] }));
  };

  async function submit() {
    setSubmitted(true);
    setServerError("");
    if (Object.keys(errors).length) return;
    setBusy(true);
    const body = headerOnly
      ? { dueDate: v.dueDate, terms: v.terms, notes: v.notes, version }
      : {
        date: v.date,
        dueDate: v.dueDate,
        terms: v.terms,
        notes: v.notes,
        requisitionId: v.requisitionId,
        version,
        lines: v.lines
          .filter((l) => l.itemId || l.description.trim() || l.qty.trim())
          .map((l) => ({
            itemId: l.itemId,
            description: l.description.trim(),
            qty: l.qty,
            uom: l.uom.trim(),
            requiredBy: l.requiredBy,
            specs: l.specs.trim(),
            requisitionLineId: l.requisitionLineId,
          })),
        suppliers: v.suppliers.map((s) => ({ partyId: s.partyId, contactEmail: s.contactEmail.trim() })),
      };
    const res = mode === "create" ? await callApi("/api/rfqs", "POST", body) : await callApi(`/api/rfqs/${rfqId}`, "PUT", body);
    setBusy(false);
    if (!res.ok) {
      setServerError(res.data?.error || "Could not save the RFQ");
      return;
    }
    const id = mode === "create" ? res.data.id : rfqId;
    router.push(`/rfqs/${id}`);
    router.refresh();
  }

  const lineCount = v.lines.filter((l) => l.itemId || l.description.trim()).length;

  return (
    <form className="space-y-4" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {requisitionLabel && (
        <div className="flex items-start gap-2 rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-800 ring-1 ring-indigo-200">
          <Info className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{requisitionLabel}</span>
        </div>
      )}

      <Card title="RFQ details">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {!headerOnly && (
            <Field label="RFQ date">
              <Input type="date" value={v.date} max={today} onChange={(e) => setV({ ...v, date: e.target.value })} aria-invalid={Boolean(show("date"))} required />
              {show("date") && <span className="mt-1 block text-[11px] text-rose-600">{show("date")}</span>}
            </Field>
          )}
          <Field label="Quotes due by" hint={headerOnly ? undefined : "Needed before sending"}>
            <Input type="date" value={v.dueDate} min={today} onChange={(e) => setV({ ...v, dueDate: e.target.value })} aria-invalid={Boolean(show("dueDate"))} />
            {show("dueDate") && <span className="mt-1 block text-[11px] text-rose-600">{show("dueDate")}</span>}
          </Field>
          <Field label="Terms for suppliers" className="sm:col-span-2 lg:col-span-2">
            <Textarea value={v.terms} rows={4} onChange={(e) => setV({ ...v, terms: e.target.value })} maxLength={2000} />
          </Field>
          <Field label="Internal notes" className="sm:col-span-2 lg:col-span-4" hint="Not printed on the RFQ letter">
            <Input value={v.notes} onChange={(e) => setV({ ...v, notes: e.target.value })} maxLength={2000} />
          </Field>
        </div>
      </Card>

      {!headerOnly && (
        <Card title={`Items to quote (${lineCount})`}
          actions={<Button size="sm" variant="secondary" onClick={() => setV((p) => ({ ...p, lines: [...p.lines, blankRfqLine()] }))}><Plus className="h-3.5 w-3.5" /> Add line</Button>}>
          {submitted && errors.lines && <div className="mb-3"><ErrorNote>{errors.lines}</ErrorNote></div>}
          <div className="space-y-3">
            {v.lines.map((l, i) => {
              const fromReq = Boolean(l.requisitionLineId);
              return (
                <div key={l.key} className="rounded-lg p-3 ring-1 ring-slate-200">
                  <div className="mb-2 flex items-center justify-between text-xs font-semibold text-slate-500">
                    <span>Line {i + 1}{fromReq ? " · from requisition" : ""}</span>
                    <button type="button" className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30"
                      aria-label={`Remove line ${i + 1}`} disabled={v.lines.length <= 1}
                      onClick={() => setV((p) => ({ ...p, lines: p.lines.filter((x) => x.key !== l.key) }))}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-6 lg:grid-cols-12">
                    <div className="sm:col-span-6 lg:col-span-4">
                      <span className="mb-1 block text-xs font-medium text-slate-600">Item</span>
                      <SearchSelect value={l.itemId ?? ""} options={itemOptions} onChange={(val) => pickItem(l.key, val)}
                        placeholder="Free-text line (no item)" label={`Line ${i + 1} item`} disabled={fromReq} />
                      {show(`line.${l.key}.item`) && <span className="mt-1 block text-[11px] text-rose-600">{show(`line.${l.key}.item`)}</span>}
                    </div>
                    <label className="block sm:col-span-6 lg:col-span-4">
                      <span className="mb-1 block text-xs font-medium text-slate-600">Description</span>
                      <Input value={l.description} maxLength={300} onChange={(e) => setLine(l.key, { description: e.target.value })} aria-invalid={Boolean(show(`line.${l.key}.description`))} />
                      {show(`line.${l.key}.description`) && <span className="mt-1 block text-[11px] text-rose-600">{show(`line.${l.key}.description`)}</span>}
                    </label>
                    <label className="block sm:col-span-2 lg:col-span-1">
                      <span className="mb-1 block text-xs font-medium text-slate-600">Qty</span>
                      <Input type="number" inputMode="decimal" min={0} step="any" value={l.qty} onChange={(e) => setLine(l.key, { qty: e.target.value })}
                        aria-invalid={Boolean(show(`line.${l.key}.qty`))} />
                      {show(`line.${l.key}.qty`)
                        ? <span className="mt-1 block text-[11px] text-rose-600">{show(`line.${l.key}.qty`)}</span>
                        : l.maxQty !== null ? <span className="mt-1 block text-[11px] text-slate-400">max {l.maxQty}</span> : null}
                    </label>
                    <label className="block sm:col-span-1 lg:col-span-1">
                      <span className="mb-1 block text-xs font-medium text-slate-600">UOM</span>
                      <Input value={l.uom} maxLength={20} onChange={(e) => setLine(l.key, { uom: e.target.value })} />
                    </label>
                    <label className="block sm:col-span-3 lg:col-span-2">
                      <span className="mb-1 block text-xs font-medium text-slate-600">Required by</span>
                      <Input type="date" value={l.requiredBy} onChange={(e) => setLine(l.key, { requiredBy: e.target.value })} aria-invalid={Boolean(show(`line.${l.key}.requiredBy`))} />
                      {show(`line.${l.key}.requiredBy`) && <span className="mt-1 block text-[11px] text-rose-600">{show(`line.${l.key}.requiredBy`)}</span>}
                    </label>
                    <label className="block sm:col-span-6 lg:col-span-12">
                      <span className="mb-1 block text-xs font-medium text-slate-600">Specification / remarks for suppliers</span>
                      <Input value={l.specs} maxLength={1000} placeholder="Grade, size, drawing, make, test certificate…" onChange={(e) => setLine(l.key, { specs: e.target.value })} />
                    </label>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {!headerOnly && (
        <Card title={`Suppliers to invite (${v.suppliers.length})`}>
          {openSuggestions.length > 0 && (
            <div className="mb-3 rounded-lg bg-amber-50 p-3 ring-1 ring-amber-200">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-amber-800"><Lightbulb className="h-3.5 w-3.5" /> Suggested suppliers</span>
                <Button size="sm" variant="secondary" onClick={() => openSuggestions.forEach((s) => addSupplier(s.partyId))}>Add all</Button>
              </div>
              <ul className="space-y-1.5">
                {openSuggestions.map((s) => (
                  <li key={s.partyId} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span><b className="text-slate-800">{supplierById.get(s.partyId)?.name}</b> <span className="text-xs text-slate-500">— {s.reasons.join("; ")}</span></span>
                    <Button size="sm" variant="ghost" onClick={() => addSupplier(s.partyId)}><UserPlus className="h-3.5 w-3.5" /> Add</Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="mb-3 max-w-md">
            <span className="mb-1 block text-xs font-medium text-slate-600">Add a supplier</span>
            <SearchSelect value="" options={supplierOptions} allowEmpty placeholder="Search suppliers…" label="Supplier"
              onChange={(val) => { const id = Number(val); if (id) addSupplier(id); }} emptyText="No more active suppliers" />
          </div>
          {v.suppliers.length === 0 ? (
            <p className="rounded-lg bg-slate-50 px-3 py-4 text-center text-sm text-slate-500">No suppliers yet — add at least one before sending. Only active suppliers can be invited.</p>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
              {v.suppliers.map((s) => {
                const sup = supplierById.get(s.partyId);
                return (
                  <li key={s.partyId} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    <div className="min-w-[12rem] flex-1">
                      <div className="text-sm font-medium text-slate-800">{sup?.name ?? `Supplier #${s.partyId}`}</div>
                      <div className="text-[11px] text-slate-500">{[sup?.code, sup?.city, sup?.stateCode ? `state ${sup.stateCode}` : null].filter(Boolean).join(" · ")}</div>
                    </div>
                    <div className="w-full sm:w-64">
                      <Input type="email" value={s.contactEmail} placeholder="Contact email" aria-label={`Contact email for ${sup?.name ?? "supplier"}`}
                        onChange={(e) => setV((p) => ({ ...p, suppliers: p.suppliers.map((x) => (x.partyId === s.partyId ? { ...x, contactEmail: e.target.value } : x)) }))} />
                      {show(`supplier.${s.partyId}`) && <span className="mt-1 block text-[11px] text-rose-600">{show(`supplier.${s.partyId}`)}</span>}
                    </div>
                    <button type="button" className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600" aria-label={`Remove ${sup?.name ?? "supplier"}`}
                      onClick={() => setV((p) => ({ ...p, suppliers: p.suppliers.filter((x) => x.partyId !== s.partyId) }))}>
                      <X className="h-4 w-4" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      )}

      <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center justify-end gap-2 rounded-lg bg-white/90 px-1 py-3 backdrop-blur">
        {serverError && <div className="mr-auto max-w-xl"><ErrorNote>{serverError}</ErrorNote></div>}
        {submitted && Object.keys(errors).length > 0 && !serverError && <span className="mr-auto text-xs text-rose-600">Fix the highlighted fields.</span>}
        <Button variant="ghost" onClick={() => router.push(cancelHref)} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy}>
          {busy && <RefreshCcw className="h-3.5 w-3.5 animate-spin" />}
          {mode === "create" ? "Save draft RFQ" : "Save changes"}
        </Button>
      </div>
    </form>
  );
}
