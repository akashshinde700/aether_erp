"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { todayISO } from "@/lib/format";
import { Button, Field } from "@/components/ui";

export type LedgerGroupOption = { id: number; code: string; name: string };

export type BankLedgerDraft = {
  id?: number;
  kind: "BANK" | "CASH";
  code: string;
  name: string;
  parentId: number | null;
  bankName: string | null;
  bankAccountNo: string | null;
  bankIfsc: string | null;
  bankBranch: string | null;
  description: string | null;
};

const inputCls = "w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-400 disabled:bg-slate-50 disabled:text-slate-500";

/**
 * Round 6 · create / edit a bank or cash ledger (POST /api/bank-accounts, PUT /api/bank-accounts/:id).
 * A new ledger can carry its opening balance (Dr ledger / Cr Opening Balance Equity 3200, or the
 * other way round for an overdraft).
 */
export function BankLedgerEditor({
  label, groups, ledger, suggestedCodes, lockCode = false, variant = "primary", size = "md",
}: {
  label: string;
  groups: LedgerGroupOption[];
  ledger?: BankLedgerDraft;
  suggestedCodes?: { BANK: string | null; CASH: string | null };
  lockCode?: boolean;
  variant?: "primary" | "secondary" | "ghost";
  size?: "sm" | "md";
}) {
  const router = useRouter();
  const editing = Boolean(ledger?.id);
  const start = (): BankLedgerDraft => ledger ?? {
    kind: "BANK", code: suggestedCodes?.BANK ?? "", name: "", parentId: null,
    bankName: "", bankAccountNo: "", bankIfsc: "", bankBranch: "", description: "",
  };
  const [open, setOpen] = useState(false);
  const [v, setV] = useState<BankLedgerDraft>(start);
  const [opening, setOpening] = useState({ amount: "", side: "DR", date: todayISO() });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (patch: Partial<BankLedgerDraft>) => setV((s) => ({ ...s, ...patch }));
  const bank = v.kind === "BANK";

  function changeKind(kind: "BANK" | "CASH") {
    const suggested = suggestedCodes?.[kind] ?? "";
    const wasSuggested = !v.code || v.code === suggestedCodes?.[v.kind];
    set({ kind, code: wasSuggested ? suggested : v.code });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body: Record<string, unknown> = {
        name: v.name, description: v.description ?? "",
        ...(v.parentId ? { parentId: v.parentId } : {}),
        ...(bank ? { bankName: v.bankName ?? "", bankAccountNo: v.bankAccountNo ?? "", bankIfsc: v.bankIfsc ?? "", bankBranch: v.bankBranch ?? "" } : {}),
      };
      if (!lockCode && v.code.trim()) body.code = v.code.trim();
      if (!editing) {
        body.kind = v.kind;
        if (Number(opening.amount) > 0) Object.assign(body, { openingBalance: Number(opening.amount), openingSide: opening.side, openingDate: opening.date });
      }
      const res = await fetch(editing ? `/api/bank-accounts/${ledger?.id}` : "/api/bank-accounts", {
        method: editing ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || "The ledger could not be saved");
      setOpen(false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant={variant} size={size} onClick={() => { setError(""); setV(start()); setOpen(true); }}>{label}</Button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={(e) => e.target === e.currentTarget && setOpen(false)}>
          <form onSubmit={submit} role="dialog" aria-modal="true" aria-label={editing ? `Edit ledger ${ledger?.code}` : "New bank or cash ledger"}
            className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="mb-4 text-base font-semibold text-slate-900">{editing ? `Edit ${ledger?.code} · ${ledger?.name}` : "New bank or cash ledger"}</h3>
            {error && <p role="alert" className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Kind">
                <select value={v.kind} onChange={(e) => changeKind(e.target.value === "CASH" ? "CASH" : "BANK")} disabled={editing} className={inputCls}>
                  <option value="BANK">Bank account</option>
                  <option value="CASH">Cash (in hand / petty cash)</option>
                </select>
              </Field>
              <Field label="Ledger code" hint={lockCode ? "Has postings or is a default ledger: the code is fixed" : "Blank: the next free code"}>
                <input value={v.code} onChange={(e) => set({ code: e.target.value })} maxLength={20} disabled={lockCode} className={inputCls} />
              </Field>
              <Field label="Ledger name" className="sm:col-span-2">
                <input value={v.name} onChange={(e) => set({ name: e.target.value })} required maxLength={120}
                  placeholder={bank ? "Bank — <bank> current A/C" : "Petty cash — shop floor"} className={inputCls} />
              </Field>
              <Field label="Under group" className="sm:col-span-2" hint="An asset group">
                <select value={v.parentId ?? ""} onChange={(e) => set({ parentId: e.target.value ? Number(e.target.value) : null })} className={inputCls}>
                  <option value="">{editing ? "— Keep / top level —" : "Default (the group of the default ledger)"}</option>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.code} · {g.name}</option>)}
                </select>
              </Field>
              {bank && (
                <>
                  <Field label="Bank name">
                    <input value={v.bankName ?? ""} onChange={(e) => set({ bankName: e.target.value })} maxLength={120} className={inputCls} />
                  </Field>
                  <Field label="Branch">
                    <input value={v.bankBranch ?? ""} onChange={(e) => set({ bankBranch: e.target.value })} maxLength={120} className={inputCls} />
                  </Field>
                  <Field label="Account number">
                    <input value={v.bankAccountNo ?? ""} onChange={(e) => set({ bankAccountNo: e.target.value })} maxLength={34} inputMode="numeric" autoComplete="off" className={inputCls} />
                  </Field>
                  <Field label="IFSC">
                    <input value={v.bankIfsc ?? ""} onChange={(e) => set({ bankIfsc: e.target.value.toUpperCase() })} maxLength={11} autoComplete="off" className={inputCls} />
                  </Field>
                </>
              )}
              <Field label="Description" className="sm:col-span-2">
                <input value={v.description ?? ""} onChange={(e) => set({ description: e.target.value })} maxLength={500} className={inputCls} />
              </Field>
              {!editing && (
                <>
                  <Field label="Opening balance (₹)" hint="Optional: posts Dr ledger / Cr Opening Balance Equity (3200)">
                    <input type="number" inputMode="decimal" min={0} step="any" value={opening.amount} placeholder="0"
                      onChange={(e) => setOpening((o) => ({ ...o, amount: e.target.value }))} className={inputCls} />
                  </Field>
                  <Field label="Opening side">
                    <select value={opening.side} onChange={(e) => setOpening((o) => ({ ...o, side: e.target.value }))} className={inputCls}>
                      <option value="DR">Debit (money in the account)</option>
                      <option value="CR">Credit (overdraft)</option>
                    </select>
                  </Field>
                  <Field label="Opening as of">
                    <input type="date" value={opening.date} onChange={(e) => setOpening((o) => ({ ...o, date: e.target.value }))} className={inputCls} />
                  </Field>
                </>
              )}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={busy}>{busy ? "Saving…" : editing ? "Save changes" : "Create ledger"}</Button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
