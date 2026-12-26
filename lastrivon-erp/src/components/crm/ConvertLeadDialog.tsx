"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Loader2 } from "lucide-react";
import { DEAL_STAGES, DEAL_TYPES, OPEN_DEAL_STAGES } from "@/lib/crm";
import { GST_REG_TYPES, GST_STATES, checkGstin, requiresGstin } from "@/lib/partyMaster";
import { Button, cn } from "../ui";
import { Combo, type ComboOption } from "./Combo";
import { crmRequest, errorText } from "./request";

const inputCls = "w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500";

/**
 * Lead → customer (+ contact) + deal in one step. Suggests linking an existing customer when
 * one already has the lead's company name, otherwise creates a new customer. When `suppliers` are
 * given (the user may edit parties), a supplier can be linked too, but only with "Also make this
 * supplier a customer" ticked: the party then becomes customer and supplier (BOTH).
 */
export function ConvertLeadDialog({ leadId, leadName, company, value, requirement, customers, suppliers = [], suggestedPartyId }: {
  leadId: number; leadName: string; company: string | null; value: number; requirement: string | null;
  customers: ComboOption[]; suppliers?: ComboOption[]; suggestedPartyId?: number | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"new" | "existing">(suggestedPartyId ? "existing" : "new");
  const [partyId, setPartyId] = useState(suggestedPartyId ? String(suggestedPartyId) : "");
  const [upgradeToBoth, setUpgradeToBoth] = useState(false);
  const pickedSupplier = mode === "existing" && !!partyId && suppliers.some((s) => s.value === partyId);
  const [createContact, setCreateContact] = useState(true);
  const [createDeal, setCreateDeal] = useState(true);
  const [dealName, setDealName] = useState(`${company || leadName} — ${requirement?.slice(0, 60) || "opportunity"}`);
  const [dealValue, setDealValue] = useState(value ? String(value) : "");
  const [stage, setStage] = useState("QUALIFIED");
  const [dealType, setDealType] = useState("");
  const [expectedCloseDate, setExpectedCloseDate] = useState("");
  // Round 6: GST details of a new customer (blank GSTIN → Unregistered).
  const [gstin, setGstin] = useState("");
  const [gstRegType, setGstRegType] = useState("");
  const gstCheck = gstin.trim() ? checkGstin(gstin) : null;
  const effectiveRegType = gstRegType || (gstin.trim() ? "REGULAR" : "UNREGISTERED");
  const gstProblem = mode !== "new" ? null
    : gstCheck && !gstCheck.ok ? gstCheck.error
      : gstin.trim() && !requiresGstin(effectiveRegType) ? "This registration type has no GSTIN — clear the GSTIN or pick Regular, Composition or SEZ"
        : !gstin.trim() && requiresGstin(effectiveRegType) ? "This registration type needs a GSTIN"
          : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (mode === "existing" && !partyId) { setError("Pick the customer to link"); return; }
    if (pickedSupplier && !upgradeToBoth) { setError("This party is a supplier: tick \"Also make this supplier a customer\" to link it"); return; }
    if (createDeal && !dealName.trim()) { setError("Give the deal a name"); return; }
    if (gstProblem) { setError(gstProblem); return; }
    setBusy(true); setError("");
    try {
      const res = await crmRequest<{ dealId: number | null; partyId: number | null }>(`/api/leads/${leadId}/convert`, "POST", {
        createParty: mode === "new", partyId: mode === "existing" ? partyId : undefined, createContact,
        ...(mode === "new" ? { gstin: gstin.trim().toUpperCase() || undefined, gstRegType: gstRegType || undefined } : {}),
        upgradeToBoth: pickedSupplier && upgradeToBoth ? true : undefined,
        createDeal, dealName, value: dealValue, stage, dealType: dealType || undefined, expectedCloseDate: expectedCloseDate || undefined,
      });
      setOpen(false);
      if (res.dealId) router.push(`/crm/deals/${res.dealId}`);
      else if (res.partyId) router.push(`/parties/${res.partyId}`);
      router.refresh();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="success" onClick={() => { setError(""); setOpen(true); }}>
        Convert <ArrowRight className="h-3.5 w-3.5" />
      </Button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal="true" aria-label="Convert lead"
          onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) setOpen(false); }}>
          <form onSubmit={submit} className="max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-slate-900">Convert lead: {leadName}</h3>
            <p className="mt-0.5 text-xs text-slate-500">The lead becomes a customer account with its contact and (optionally) a deal in the pipeline.</p>
            {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}

            <fieldset className="mt-4">
              <legend className="text-xs font-semibold uppercase tracking-wide text-slate-500">Customer</legend>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {(["new", "existing"] as const).map((m) => (
                  <label key={m} className={cn("flex cursor-pointer items-start gap-2 rounded-lg p-3 ring-1",
                    mode === m ? "bg-indigo-50 ring-indigo-300" : "bg-white ring-slate-200 hover:bg-slate-50")}>
                    <input type="radio" name="mode" checked={mode === m} onChange={() => setMode(m)} className="mt-0.5" />
                    <span className="text-sm">
                      <span className="block font-semibold text-slate-800">{m === "new" ? "Create new customer" : "Link existing customer"}</span>
                      <span className="block text-xs text-slate-500">{m === "new" ? (company || leadName) : "Pick from the customer master"}</span>
                    </span>
                  </label>
                ))}
              </div>
              {mode === "existing" && (
                <div className="mt-2">
                  <Combo value={partyId} onChange={(v) => { setPartyId(v); setUpgradeToBoth(false); }} options={[...customers, ...suppliers]} ariaLabel="Customer"
                    placeholder={suppliers.length ? "Search customer (or supplier) by name, code or city…" : "Search customer by name, code or city…"} />
                  {pickedSupplier && (
                    <label className="mt-2 flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200">
                      <input type="checkbox" checked={upgradeToBoth} onChange={(e) => setUpgradeToBoth(e.target.checked)} className="mt-0.5" data-testid="upgrade-to-both" />
                      <span>
                        <span className="block font-medium">Also make this supplier a customer</span>
                        <span className="block text-xs text-amber-800">The party becomes customer and supplier (both); the change is recorded in its history.</span>
                      </span>
                    </label>
                  )}
                </div>
              )}
              {mode === "new" && (
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-slate-600">GSTIN</span>
                    <input value={gstin} onChange={(e) => { setGstin(e.target.value.toUpperCase()); setError(""); }} className={inputCls} maxLength={15}
                      placeholder="Blank = unregistered" autoComplete="off" spellCheck={false} aria-invalid={Boolean(gstCheck && !gstCheck.ok)} />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-slate-600">GST registration</span>
                    <select value={gstRegType} onChange={(e) => { setGstRegType(e.target.value); setError(""); }} className={inputCls}>
                      <option value="">Auto ({gstin.trim() ? "Regular" : "Unregistered"})</option>
                      {GST_REG_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                    </select>
                  </label>
                  <p className="text-xs sm:col-span-2" aria-live="polite">
                    {gstCheck?.ok
                      ? <span className="text-emerald-700">State {String(gstCheck.stateCode).padStart(2, "0")} · {GST_STATES[gstCheck.stateCode]} · PAN {gstCheck.pan}</span>
                      : gstProblem ? <span className="text-rose-700">{gstProblem}</span>
                        : <span className="text-slate-500">State and PAN are read from the GSTIN.</span>}
                  </p>
                </div>
              )}
              <label className="mt-2 flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" checked={createContact} onChange={(e) => setCreateContact(e.target.checked)} disabled={mode === "new"} />
                Add {leadName} as a contact of the customer {mode === "new" && <span className="text-xs text-slate-400">(always for a new customer)</span>}
              </label>
            </fieldset>

            <fieldset className="mt-4">
              <legend className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <input type="checkbox" checked={createDeal} onChange={(e) => setCreateDeal(e.target.checked)} aria-label="Create a deal" /> Create a deal
              </legend>
              {createDeal && (
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                  <label className="block sm:col-span-2">
                    <span className="mb-1 block text-xs font-medium text-slate-600">Deal name *</span>
                    <input value={dealName} onChange={(e) => setDealName(e.target.value)} className={inputCls} maxLength={200} />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-slate-600">Value (₹)</span>
                    <input type="number" min={0} step="any" value={dealValue} onChange={(e) => setDealValue(e.target.value)} className={inputCls} />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-slate-600">Stage</span>
                    <select value={stage} onChange={(e) => setStage(e.target.value)} className={inputCls}>
                      {DEAL_STAGES.filter((s) => (OPEN_DEAL_STAGES as string[]).includes(s.key)).map((s) => <option key={s.key} value={s.key}>{s.label} ({s.probability}%)</option>)}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-slate-600">Expected close</span>
                    <input type="date" value={expectedCloseDate} onChange={(e) => setExpectedCloseDate(e.target.value)} className={inputCls} />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-slate-600">Deal type</span>
                    <select value={dealType} onChange={(e) => setDealType(e.target.value)} className={inputCls}>
                      <option value="">Auto ({mode === "new" ? "New business" : "Existing business"})</option>
                      {DEAL_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                    </select>
                  </label>
                </div>
              )}
            </fieldset>

            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
              <Button type="submit" variant="success" disabled={busy}>
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Convert lead
              </Button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
