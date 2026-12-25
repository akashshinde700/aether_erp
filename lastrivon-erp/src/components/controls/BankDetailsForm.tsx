"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input } from "@/components/ui";
import { fieldError } from "@/lib/partyMaster";

export type BankDraft = { bankName: string; bankAccountNo: string; bankIfsc: string; bankBranch: string; upiId: string };
const KEYS = ["bankName", "bankAccountNo", "bankIfsc", "bankBranch", "upiId"] as const;
type Key = (typeof KEYS)[number];

function check(key: Key, raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (key === "bankName" || key === "bankBranch") return v.length > (key === "bankName" ? 100 : 120) ? "Too long" : null;
  if (key === "upiId" && !v.includes("@")) return "UPI ID must look like name@bank";
  return fieldError(key, v);
}

/**
 * The printed bank block, as invoices show it. Like the invoice print, the block appears only once an
 * account number or a UPI ID is set (a bank name or IFSC alone keeps the generic payment line).
 */
export function BankBlockPreview({ bank, companyName }: { bank: Partial<BankDraft>; companyName: string }) {
  const printable = !!((bank.bankAccountNo ?? "").trim() || (bank.upiId ?? "").trim());
  if (!printable) {
    return <p className="text-xs text-slate-400">No account number or UPI ID yet — invoices print a generic payment line until one of them is filled.</p>;
  }
  return (
    <div className="rounded border border-slate-300 p-3 text-[11px] leading-5 text-slate-700">
      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Bank details for payment</div>
      <div><b>Account name:</b> {companyName}</div>
      {bank.bankName?.trim() && <div><b>Bank:</b> {bank.bankName.trim()}{bank.bankBranch?.trim() ? `, ${bank.bankBranch.trim()}` : ""}</div>}
      {bank.bankAccountNo?.trim() && <div><b>A/c no.:</b> {bank.bankAccountNo.replace(/\s/g, "")}</div>}
      {bank.bankIfsc?.trim() && <div><b>IFSC:</b> {bank.bankIfsc.trim().toUpperCase()}</div>}
      {bank.upiId?.trim() && <div><b>UPI:</b> {bank.upiId.trim()}</div>}
    </div>
  );
}

/** settings/bank (ADMIN): the company bank block printed on invoices. */
export function BankDetailsForm({ initial, companyName }: { initial: BankDraft; companyName: string }) {
  const router = useRouter();
  const [saved, setSaved] = useState<BankDraft>(initial);
  const [v, setV] = useState<BankDraft>(initial);
  const [touched, setTouched] = useState<Partial<Record<Key, boolean>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [lookup, setLookup] = useState<{ status: "idle" | "loading" | "ok" | "error"; message?: string }>({ status: "idle" });

  const errors = Object.fromEntries(KEYS.map((k) => [k, check(k, v[k])])) as Record<Key, string | null>;
  const invalid = KEYS.some((k) => errors[k]);
  const dirty = KEYS.some((k) => v[k].trim() !== saved[k].trim());

  function set(key: Key, value: string) {
    setNotice("");
    setV((s) => ({ ...s, [key]: value }));
  }

  async function lookupIfsc() {
    const code = v.bankIfsc.trim().toUpperCase();
    if (!code || fieldError("bankIfsc", code)) {
      setLookup({ status: "error", message: "Enter a valid 11-character IFSC first" });
      return;
    }
    setLookup({ status: "loading" });
    try {
      const res = await fetch(`/api/lookup/ifsc/${encodeURIComponent(code)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setLookup({ status: "error", message: data.error || "Lookup failed — fill the bank name and branch yourself" }); return; }
      const branch = [data.branch, data.city && data.city !== data.branch ? data.city : ""].filter(Boolean).join(", ");
      setV((s) => ({ ...s, bankIfsc: code, bankName: s.bankName.trim() ? s.bankName : String(data.bank ?? ""), bankBranch: s.bankBranch.trim() ? s.bankBranch : branch }));
      setLookup({ status: "ok", message: `${data.bank}${branch ? `, ${branch}` : ""}` });
    } catch {
      setLookup({ status: "error", message: "Could not reach the bank lookup — fill the bank name and branch yourself" });
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setTouched(Object.fromEntries(KEYS.map((k) => [k, true])));
    if (invalid || !dirty) return;
    setBusy(true);
    setError("");
    try {
      const body = Object.fromEntries(KEYS.filter((k) => v[k].trim() !== saved[k].trim()).map((k) => [k, v[k].trim() === "" ? null : v[k].trim()]));
      const res = await fetch("/api/controls", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Save failed (${res.status})`);
      const next: BankDraft = {
        bankName: data.bankName ?? "", bankAccountNo: data.bankAccountNo ?? "", bankIfsc: data.bankIfsc ?? "", bankBranch: data.bankBranch ?? "", upiId: data.upiId ?? "",
      };
      setSaved(next);
      setV(next);
      setNotice("Bank details saved. New and reprinted invoices show them.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  const show = (k: Key) => (touched[k] || v[k] !== saved[k]) && errors[k];

  return (
    <form onSubmit={save} className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_320px]" noValidate>
      <div className="space-y-4">
        {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
        {notice && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700 ring-1 ring-emerald-200" role="status">{notice}</p>}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="IFSC" hint={lookup.status === "ok" ? `Found: ${lookup.message}` : lookup.status === "error" ? lookup.message : "11 characters, e.g. ABCD0123456"}>
            <div className="flex gap-2">
              <Input value={v.bankIfsc} maxLength={11} autoCapitalize="characters" onChange={(e) => set("bankIfsc", e.target.value.toUpperCase())}
                onBlur={() => setTouched((t) => ({ ...t, bankIfsc: true }))} aria-invalid={!!show("bankIfsc")} />
              <Button variant="secondary" size="sm" onClick={lookupIfsc} disabled={busy || lookup.status === "loading"}>{lookup.status === "loading" ? "Looking up…" : "Look up"}</Button>
            </div>
            {show("bankIfsc") && <span className="mt-1 block text-[11px] text-rose-600">{errors.bankIfsc}</span>}
          </Field>
          <Field label="Bank name">
            <Input value={v.bankName} onChange={(e) => set("bankName", e.target.value)} onBlur={() => setTouched((t) => ({ ...t, bankName: true }))} />
            {show("bankName") && <span className="mt-1 block text-[11px] text-rose-600">{errors.bankName}</span>}
          </Field>
          <Field label="Branch">
            <Input value={v.bankBranch} onChange={(e) => set("bankBranch", e.target.value)} onBlur={() => setTouched((t) => ({ ...t, bankBranch: true }))} />
            {show("bankBranch") && <span className="mt-1 block text-[11px] text-rose-600">{errors.bankBranch}</span>}
          </Field>
          <Field label="Account number" hint="6-18 digits; spaces are removed">
            <Input value={v.bankAccountNo} inputMode="numeric" autoComplete="off" onChange={(e) => set("bankAccountNo", e.target.value)}
              onBlur={() => setTouched((t) => ({ ...t, bankAccountNo: true }))} aria-invalid={!!show("bankAccountNo")} />
            {show("bankAccountNo") && <span className="mt-1 block text-[11px] text-rose-600">{errors.bankAccountNo}</span>}
          </Field>
          <Field label="UPI ID" hint="Printed on invoices, e.g. company@bank">
            <Input value={v.upiId} autoComplete="off" onChange={(e) => set("upiId", e.target.value)} onBlur={() => setTouched((t) => ({ ...t, upiId: true }))} aria-invalid={!!show("upiId")} />
            {show("upiId") && <span className="mt-1 block text-[11px] text-rose-600">{errors.upiId}</span>}
          </Field>
        </div>
        <div className="flex items-center gap-2">
          <Button type="submit" disabled={busy || !dirty || invalid}>{busy ? "Saving…" : "Save bank details"}</Button>
          <Button variant="secondary" disabled={busy || !dirty} onClick={() => { setV(saved); setTouched({}); setError(""); }}>Discard</Button>
          {!dirty && <span className="text-xs text-slate-400">No unsaved changes</span>}
        </div>
      </div>
      <div>
        <div className="mb-2 text-xs font-medium text-slate-500">Invoice preview</div>
        <BankBlockPreview bank={v} companyName={companyName} />
      </div>
    </form>
  );
}
