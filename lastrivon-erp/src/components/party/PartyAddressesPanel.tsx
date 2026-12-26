"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { MapPin, Plus, Star } from "lucide-react";
import { Button, Field, Input, Select } from "@/components/ui";
import { STATE_OPTIONS, stateLabel } from "@/lib/partyMaster";

/**
 * Round 6: the party's ship-to (consignee) addresses — add, edit, make default, deactivate and
 * reactivate through /api/party-addresses. Sales orders, invoices and dispatch challans pick one of
 * the active addresses; the default one is preselected.
 */

export type PartyAddressRow = {
  id: number;
  label: string;
  contactName: string | null;
  phone: string | null;
  gstin: string | null;
  addressLine: string;
  city: string | null;
  pincode: string | null;
  stateCode: number | null;
  isDefault: boolean;
  isActive: boolean;
};

type Draft = {
  label: string; addressLine: string; city: string; pincode: string; stateCode: string; gstin: string;
  contactName: string; phone: string; isDefault: boolean;
};

const EMPTY: Draft = { label: "", addressLine: "", city: "", pincode: "", stateCode: "", gstin: "", contactName: "", phone: "", isDefault: false };

function draftOf(a: PartyAddressRow): Draft {
  return {
    label: a.label, addressLine: a.addressLine, city: a.city ?? "", pincode: a.pincode ?? "", stateCode: a.stateCode ? String(a.stateCode) : "",
    gstin: a.gstin ?? "", contactName: a.contactName ?? "", phone: a.phone ?? "", isDefault: a.isDefault,
  };
}

export function PartyAddressesPanel({ partyId, addresses, canWrite }: { partyId: number; addresses: PartyAddressRow[]; canWrite: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = useState<{ id: number | null; draft: Draft } | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [showInactive, setShowInactive] = useState(false);

  const active = addresses.filter((a) => a.isActive);
  const inactive = addresses.filter((a) => !a.isActive);
  const shown = showInactive ? addresses : active;

  async function send(key: string, url: string, method: "POST" | "PATCH" | "DELETE", body?: unknown): Promise<boolean> {
    setBusy(key);
    setError("");
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Request failed");
      router.refresh();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
      return false;
    } finally {
      setBusy("");
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const d = editing.draft;
    const payload = {
      label: d.label, addressLine: d.addressLine, city: d.city, pincode: d.pincode, stateCode: d.stateCode, gstin: d.gstin,
      contactName: d.contactName, phone: d.phone, isDefault: d.isDefault,
    };
    const done = editing.id
      ? await send("save", `/api/party-addresses/${editing.id}`, "PATCH", payload)
      : await send("save", "/api/party-addresses", "POST", { partyId, ...payload });
    if (done) setEditing(null);
  }

  const set = (k: keyof Draft, v: string | boolean) => setEditing((s) => (s ? { ...s, draft: { ...s.draft, [k]: v } } : s));

  return (
    <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200 lg:col-span-3" aria-label="Addresses" data-testid="party-addresses">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-2.5">
        <MapPin className="h-4 w-4 text-indigo-500" aria-hidden="true" />
        <h3 className="text-sm font-semibold text-slate-800">Ship-to addresses</h3>
        <span className="text-xs text-slate-500">{active.length} active{inactive.length ? ` · ${inactive.length} inactive` : ""}</span>
        <div className="ml-auto flex items-center gap-2">
          {inactive.length > 0 && (
            <label className="flex items-center gap-1 text-xs text-slate-600">
              <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
              Show inactive
            </label>
          )}
          {canWrite && (
            <Button size="sm" variant="secondary" onClick={() => { setError(""); setEditing({ id: null, draft: { ...EMPTY, isDefault: active.length === 0 } }); }}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add address
            </Button>
          )}
        </div>
      </div>

      {error && !editing && <p className="mx-4 mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}

      {shown.length === 0 ? (
        <p className="px-4 py-4 text-sm text-slate-400">
          No ship-to addresses yet{canWrite ? " — add the plants, sites or warehouses this customer takes delivery at." : "."}
        </p>
      ) : (
        <ul className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 xl:grid-cols-3">
          {shown.map((a) => (
            <li key={a.id} className={`rounded-lg p-3 text-sm ring-1 ${a.isActive ? "ring-slate-200" : "bg-slate-50 ring-slate-100 text-slate-500"}`}>
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-800">{a.label}</span>
                {a.isDefault && (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-indigo-50 px-1.5 text-[10px] font-semibold text-indigo-700">
                    <Star className="h-3 w-3" aria-hidden="true" /> Default
                  </span>
                )}
                {!a.isActive && <span className="rounded-full bg-slate-200 px-1.5 text-[10px] font-semibold text-slate-600">Inactive</span>}
              </div>
              <div className="mt-1 whitespace-pre-line text-slate-700">{a.addressLine}</div>
              <div className="text-slate-600">{[a.city, a.pincode].filter(Boolean).join(" ")}{a.stateCode ? ` · ${stateLabel(a.stateCode)}` : ""}</div>
              {a.gstin && <div className="font-mono text-xs text-slate-500">GSTIN {a.gstin}</div>}
              {(a.contactName || a.phone) && <div className="text-xs text-slate-500">{[a.contactName, a.phone].filter(Boolean).join(" · ")}</div>}
              {canWrite && (
                <div className="mt-2 flex flex-wrap gap-2 text-xs">
                  {a.isActive && (
                    <button type="button" className="font-medium text-indigo-700 hover:underline" onClick={() => { setError(""); setEditing({ id: a.id, draft: draftOf(a) }); }}>
                      Edit
                    </button>
                  )}
                  {a.isActive && !a.isDefault && (
                    <button type="button" className="font-medium text-indigo-700 hover:underline disabled:opacity-50" disabled={busy === `d${a.id}`}
                      onClick={() => send(`d${a.id}`, `/api/party-addresses/${a.id}`, "PATCH", { isDefault: true })}>
                      Make default
                    </button>
                  )}
                  {a.isActive ? (
                    <button type="button" className="font-medium text-rose-700 hover:underline disabled:opacity-50" disabled={busy === `x${a.id}`}
                      onClick={() => { if (window.confirm(`Deactivate ${a.label}? Documents that already use it keep it.`)) void send(`x${a.id}`, `/api/party-addresses/${a.id}`, "DELETE"); }}>
                      Deactivate
                    </button>
                  ) : (
                    <button type="button" className="font-medium text-emerald-700 hover:underline disabled:opacity-50" disabled={busy === `r${a.id}`}
                      onClick={() => send(`r${a.id}`, `/api/party-addresses/${a.id}`, "PATCH", { isActive: true })}>
                      Reactivate
                    </button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={(e) => e.target === e.currentTarget && setEditing(null)}>
          <form onSubmit={save} className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-2xl" aria-label={editing.id ? "Edit address" : "Add address"}>
            <h3 className="mb-4 text-base font-semibold text-slate-900">{editing.id ? "Edit address" : "Add ship-to address"}</h3>
            {error && <p className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Label *" className="sm:col-span-2" hint="e.g. Plant 2, Pune warehouse, Site office">
                <Input value={editing.draft.label} required maxLength={60} onChange={(e) => set("label", e.target.value)} />
              </Field>
              <Field label="Address *" className="sm:col-span-2">
                <Input value={editing.draft.addressLine} required maxLength={300} onChange={(e) => set("addressLine", e.target.value)} />
              </Field>
              <Field label="City">
                <Input value={editing.draft.city} maxLength={60} onChange={(e) => set("city", e.target.value)} />
              </Field>
              <Field label="Pincode">
                <Input value={editing.draft.pincode} inputMode="numeric" maxLength={6} onChange={(e) => set("pincode", e.target.value)} />
              </Field>
              <Field label="GSTIN" hint="Optional; sets the state">
                <Input value={editing.draft.gstin} maxLength={15} onChange={(e) => set("gstin", e.target.value.toUpperCase())} />
              </Field>
              <Field label="State">
                <Select value={editing.draft.stateCode} onChange={(e) => set("stateCode", e.target.value)}>
                  <option value="">— From GSTIN / not set —</option>
                  {STATE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              </Field>
              <Field label="Contact person">
                <Input value={editing.draft.contactName} maxLength={100} onChange={(e) => set("contactName", e.target.value)} />
              </Field>
              <Field label="Phone">
                <Input value={editing.draft.phone} maxLength={30} onChange={(e) => set("phone", e.target.value)} />
              </Field>
              <label className="flex items-center gap-2 text-sm text-slate-700 sm:col-span-2">
                <input type="checkbox" checked={editing.draft.isDefault} onChange={(e) => set("isDefault", e.target.checked)} />
                Default ship-to address for this party
              </label>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
              <Button type="submit" disabled={busy === "save"}>{busy === "save" ? "Saving…" : "Save address"}</Button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
