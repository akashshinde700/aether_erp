"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Field } from "@/components/ui";
import { ACCOUNT_TYPE_LABELS, ACCOUNT_TYPE_VALUES } from "@/lib/banking";

export type AccountGroupOption = { id: number; code: string; name: string; type: string; depth: number };

export type AccountDraft = {
  id?: number;
  code: string;
  name: string;
  type: string;
  parentId: number | null;
  isGroup: boolean;
  isActive: boolean;
  isBank: boolean;
  isCash: boolean;
  description: string | null;
};

const inputCls = "w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-400 disabled:bg-slate-50 disabled:text-slate-500";

const EMPTY: AccountDraft = { code: "", name: "", type: "EXPENSE", parentId: null, isGroup: false, isActive: true, isBank: false, isCash: false, description: null };

/**
 * Round 6 · add / edit a chart-of-accounts entry (POST /api/accounts, PUT /api/accounts/:id).
 * `lockCode`: a system account or one with postings keeps its code and type (the server refuses
 * the change too). `excludeParentIds`: the account itself and the accounts below it.
 */
export function AccountEditor({
  label, groups, account, lockCode = false, lockReason, excludeParentIds = [], variant = "primary", size = "md", defaults,
}: {
  label: string;
  groups: AccountGroupOption[];
  account?: AccountDraft;
  lockCode?: boolean;
  lockReason?: string;
  excludeParentIds?: number[];
  variant?: "primary" | "secondary" | "ghost";
  size?: "sm" | "md";
  defaults?: Partial<AccountDraft>;
}) {
  const router = useRouter();
  const editing = Boolean(account?.id);
  const start = (): AccountDraft => ({ ...EMPTY, ...defaults, ...account });
  const [open, setOpen] = useState(false);
  const [v, setV] = useState<AccountDraft>(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const parents = groups.filter((g) => g.type === v.type && !excludeParentIds.includes(g.id));
  const set = (patch: Partial<AccountDraft>) => setV((s) => ({ ...s, ...patch }));
  const ledgerFlags = v.type === "ASSET" && !v.isGroup;

  function changeType(type: string) {
    const keep = groups.some((g) => g.id === v.parentId && g.type === type);
    set({ type, parentId: keep ? v.parentId : null, isBank: type === "ASSET" ? v.isBank : false, isCash: type === "ASSET" ? v.isCash : false });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body: Record<string, unknown> = {
        name: v.name, parentId: v.parentId ?? null, isGroup: v.isGroup, isActive: v.isActive, description: v.description ?? "",
        isBank: ledgerFlags ? v.isBank : false, isCash: ledgerFlags ? v.isCash : false,
      };
      if (!lockCode) { body.code = v.code; body.type = v.type; }
      const res = await fetch(editing ? `/api/accounts/${account?.id}` : "/api/accounts", {
        method: editing ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || "The account could not be saved");
      setOpen(false);
      if (!editing) setV(start());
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
          <form onSubmit={submit} role="dialog" aria-modal="true" aria-label={editing ? `Edit account ${account?.code}` : "New account"}
            className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="mb-4 text-base font-semibold text-slate-900">{editing ? `Edit ${account?.code} · ${account?.name}` : "New account"}</h3>
            {error && <p role="alert" className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Code" hint={lockCode ? lockReason : "Unique: digits, letters, dot or dash"}>
                <input value={v.code} onChange={(e) => set({ code: e.target.value })} required maxLength={20} disabled={lockCode} className={inputCls} />
              </Field>
              <Field label="Type">
                <select value={v.type} onChange={(e) => changeType(e.target.value)} disabled={lockCode} className={inputCls}>
                  {ACCOUNT_TYPE_VALUES.map((t) => <option key={t} value={t}>{ACCOUNT_TYPE_LABELS[t]}</option>)}
                </select>
              </Field>
              <Field label="Name" className="sm:col-span-2">
                <input value={v.name} onChange={(e) => set({ name: e.target.value })} required maxLength={120} className={inputCls} />
              </Field>
              <Field label="Parent group" className="sm:col-span-2" hint="Groups of the same type only">
                <select value={v.parentId ?? ""} onChange={(e) => set({ parentId: e.target.value ? Number(e.target.value) : null })} className={inputCls}>
                  <option value="">— Top level —</option>
                  {parents.map((g) => <option key={g.id} value={g.id}>{"\u00a0\u00a0".repeat(g.depth)}{g.code} · {g.name}</option>)}
                </select>
              </Field>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" checked={v.isGroup} onChange={(e) => set({ isGroup: e.target.checked, isBank: false, isCash: false })} className="h-4 w-4 rounded border-slate-300" />
                Group (holds other accounts, takes no postings)
              </label>
              {editing && (
                <label className="flex items-center gap-2 text-sm text-slate-700">
                  <input type="checkbox" checked={v.isActive} onChange={(e) => set({ isActive: e.target.checked })} className="h-4 w-4 rounded border-slate-300" />
                  Active
                </label>
              )}
              {ledgerFlags && (
                <>
                  <label className="flex items-center gap-2 text-sm text-slate-700">
                    <input type="checkbox" checked={v.isBank} onChange={(e) => set({ isBank: e.target.checked, isCash: e.target.checked ? false : v.isCash })} className="h-4 w-4 rounded border-slate-300" />
                    Bank ledger (offered on receipts and payments)
                  </label>
                  <label className="flex items-center gap-2 text-sm text-slate-700">
                    <input type="checkbox" checked={v.isCash} onChange={(e) => set({ isCash: e.target.checked, isBank: e.target.checked ? false : v.isBank })} className="h-4 w-4 rounded border-slate-300" />
                    Cash ledger
                  </label>
                </>
              )}
              <Field label="Description" className="sm:col-span-2">
                <textarea value={v.description ?? ""} onChange={(e) => set({ description: e.target.value })} maxLength={500} rows={2} className={inputCls} />
              </Field>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={busy}>{busy ? "Saving…" : editing ? "Save changes" : "Create account"}</Button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
