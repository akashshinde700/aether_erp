"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { KIND_BY_CODE, WAREHOUSE_KINDS, WAREHOUSE_KIND_LABELS, isNettable, type WarehouseKindKey } from "@/lib/warehouseKindMeta";
import { checkGstin } from "@/lib/partyMaster";

export type WarehouseFormValues = { code: string; name: string; kind: WarehouseKindKey; address: string; gstin: string; inChargeId: string };
export type InChargeOption = { id: number; name: string; role: string };

const KIND_HINT: Record<WarehouseKindKey, string> = {
  STORE: "General store; its stock is available for issue and sale.",
  RAW_MATERIAL: "Receives purchased material; stock is available.",
  FINISHED_GOODS: "Receives production output; stock is available for dispatch.",
  WIP: "Shop floor: material issued to jobs. Not counted as available stock.",
  QC_HOLD: "Stock waiting for a quality decision. Not counted as available stock.",
  REJECTED: "Rejected stock awaiting return or scrap. Not counted as available stock.",
  DISPATCH: "Packed goods staged for dispatch; stock is available.",
};

function gstinError(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  const r = checkGstin(s.toUpperCase(), true);
  return r.ok ? null : r.error;
}

/** New / edit warehouse. Create posts to /api/warehouses; edit puts to /api/warehouses/:id (the code is fixed). */
export function WarehouseForm({
  mode, id, initial, inCharges, lockKind,
}: {
  mode: "create" | "edit"; id?: number; initial: WarehouseFormValues; inCharges: InChargeOption[];
  /** Server-side reason the kind cannot change (e.g. WH-BAY), shown instead of the select. */
  lockKind?: string | null;
}) {
  const router = useRouter();
  const [v, setV] = useState<WarehouseFormValues>(initial);
  const [kindTouched, setKindTouched] = useState(mode === "edit");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const gErr = gstinError(v.gstin);
  const kindChanged = mode === "edit" && v.kind !== initial.kind;
  const nettableFlip = kindChanged && isNettable(v.kind) !== isNettable(initial.kind);
  // Mirrors PUT/POST /warehouses: a well-known code (WH-RM, WH-QC, …) always keeps its own kind over General store.
  const codeKind = KIND_BY_CODE[v.code.trim().toUpperCase()];
  const kindErr = v.kind === "STORE" && codeKind && codeKind !== "STORE"
    ? `${v.code.trim().toUpperCase()} is always treated as ${WAREHOUSE_KIND_LABELS[codeKind]} by its code — pick that kind or another specific kind.`
    : null;

  function set<K extends keyof WarehouseFormValues>(key: K, value: WarehouseFormValues[K]) {
    setNotice("");
    setV((s) => ({ ...s, [key]: value }));
  }

  function setCode(raw: string) {
    const code = raw.toUpperCase();
    // Well-known codes (WH-QC, WH-REJ, …) suggest their kind until the user picks one (typing on past
    // "WH-QC" to "WH-QC2" drops the suggestion again).
    const suggested = KIND_BY_CODE[code.trim()];
    setV((s) => ({ ...s, code, kind: kindTouched ? s.kind : (suggested ?? "STORE") }));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (gErr || kindErr) return;
    if (nettableFlip && !window.confirm(`Change the kind from ${WAREHOUSE_KIND_LABELS[initial.kind]} to ${WAREHOUSE_KIND_LABELS[v.kind]}? This changes whether its stock counts as available.`)) return;
    setBusy(true);
    setError("");
    try {
      const body: Record<string, unknown> = {
        name: v.name.trim(),
        kind: v.kind,
        address: v.address.trim() || null,
        gstin: v.gstin.trim() ? v.gstin.trim().toUpperCase() : null,
        inChargeId: v.inChargeId ? Number(v.inChargeId) : null,
      };
      if (mode === "create") body.code = v.code.trim();
      const res = await fetch(mode === "create" ? "/api/warehouses" : `/api/warehouses/${id}`, {
        method: mode === "create" ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Save failed (${res.status})`);
      if (mode === "create") {
        router.push(`/warehouses/${data.id}`);
        router.refresh();
        return;
      }
      setNotice(data.changed?.length ? "Warehouse saved." : "Nothing changed.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
      {notice && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700 ring-1 ring-emerald-200" role="status">{notice}</p>}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {mode === "create" ? (
          <Field label="Code" hint="Short unique code, e.g. WH-QC. It cannot be changed later.">
            <Input value={v.code} required maxLength={24} placeholder="WH-QC" autoCapitalize="characters" onChange={(e) => setCode(e.target.value)} />
          </Field>
        ) : (
          <div>
            <span className="mb-1 block text-xs font-medium text-slate-600">Warehouse code</span>
            <div className="rounded-md bg-slate-50 px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-inset ring-slate-200">{v.code}</div>
            <span className="mt-1 block text-[11px] text-slate-400">Documents refer to the code, so it is fixed.</span>
          </div>
        )}
        <Field label="Name">
          <Input value={v.name} required maxLength={100} onChange={(e) => set("name", e.target.value)} />
        </Field>
        <Field label="Kind" hint={lockKind ?? KIND_HINT[v.kind]}>
          <Select value={v.kind} disabled={!!lockKind} onChange={(e) => { setKindTouched(true); set("kind", e.target.value as WarehouseKindKey); }}>
            {WAREHOUSE_KINDS.map((k) => <option key={k} value={k}>{WAREHOUSE_KIND_LABELS[k]}</option>)}
          </Select>
          {kindErr && <span className="mt-1 block text-[11px] text-rose-600">{kindErr}</span>}
          {nettableFlip && <span className="mt-1 block text-[11px] text-amber-700">This changes whether its stock counts as available; it is refused while the warehouse holds stock.</span>}
        </Field>
        <Field label="In-charge" hint="The store keeper responsible for this location (optional).">
          <Select value={v.inChargeId} onChange={(e) => set("inChargeId", e.target.value)}>
            <option value="">No in-charge</option>
            {inCharges.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </Select>
        </Field>
        <Field label="Branch GSTIN" hint="Only when this location has its own GST registration.">
          <Input value={v.gstin} maxLength={15} autoCapitalize="characters" onChange={(e) => set("gstin", e.target.value.toUpperCase())} aria-invalid={!!gErr} />
          {gErr && <span className="mt-1 block text-[11px] text-rose-600">{gErr}</span>}
        </Field>
        <Field label="Address" className="sm:col-span-2">
          <Textarea value={v.address} maxLength={300} rows={2} onChange={(e) => set("address", e.target.value)} />
        </Field>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="secondary" onClick={() => router.push(mode === "create" ? "/warehouses" : `/warehouses/${id}`)} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy || !!gErr || !!kindErr}>{busy ? "Saving…" : mode === "create" ? "Create warehouse" : "Save changes"}</Button>
      </div>
    </form>
  );
}
