"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Eraser, LoaderCircle, Sparkles } from "lucide-react";
import { Badge, Button, Field, Input } from "../ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { DIRECTION_META, money2 } from "@/lib/advances";
import { Modal, Note } from "./Modal";
import { errorText, getJson, parseAmount, sendJson } from "./api";

type Target = {
  id: number; kind: "invoice" | "bill"; number: string; date: string; dueDate: string | null; status: string;
  total: number; outstanding: number; sameOrder: boolean;
};

export type AdjustAdvance = { id: number; number: string; direction: "RECEIVED" | "PAID"; balance: number; date: string; partyId: number; party: string };

/**
 * Adjust an advance against the party's open sales invoices (customer) or vendor bills (supplier).
 * Several documents at once; "Auto-allocate" fills documents of the same order first, then the oldest.
 */
export function AdjustDialog({ advance, today, onClose }: { advance: AdjustAdvance; today: string; onClose: () => void }) {
  const router = useRouter();
  const meta = DIRECTION_META[advance.direction];
  const [targets, setTargets] = useState<Target[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [date, setDate] = useState(today);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    const ctrl = new AbortController();
    getJson<{ targets: Target[] }>(`/api/advances/${advance.id}/targets`, ctrl.signal)
      .then((d) => setTargets(d.targets))
      .catch((e: unknown) => {
        if ((e as { name?: string }).name !== "AbortError") setLoadError(errorText(e, "Could not load the open documents"));
      });
    return () => ctrl.abort();
  }, [advance.id]);

  const ordered = useMemo(
    () => [...(targets ?? [])].sort((a, b) => Number(b.sameOrder) - Number(a.sameOrder) || a.date.localeCompare(b.date) || a.id - b.id),
    [targets],
  );
  const parsed = ordered.map((t) => ({ t, value: parseAmount(amounts[t.id] ?? "") }));
  const total = money2(parsed.reduce((s, p) => s + (Number.isFinite(p.value) ? p.value : 0), 0));
  const remaining = money2(advance.balance - total);
  const rowError = (t: Target, value: number) => {
    if (Number.isNaN(value)) return "Not a number";
    if (value < 0) return "Must be positive";
    if (value > t.outstanding + 0.005) return `Max ${fmtMoney(t.outstanding)}`;
    return "";
  };
  const latestDoc = parsed.filter((p) => p.value > 0).reduce((max, p) => (p.t.date.slice(0, 10) > max ? p.t.date.slice(0, 10) : max), advance.date.slice(0, 10));
  const errors: string[] = [];
  if (parsed.some((p) => rowError(p.t, p.value))) errors.push("Fix the highlighted amounts");
  if (!(total > 0)) errors.push(`Enter the amount to adjust against at least one ${meta.docLabel}`);
  if (total > advance.balance + 0.005) errors.push(`You are adjusting ${fmtMoney(total)} but only ${fmtMoney(advance.balance)} is unadjusted`);
  if (!date) errors.push("Enter the adjustment date");
  else if (date > today) errors.push("The adjustment date cannot be in the future");
  else if (date < latestDoc) errors.push(`The adjustment date cannot be before ${fmtDate(latestDoc)} (advance or ${meta.docLabel} date)`);

  function autoAllocate() {
    let left = advance.balance;
    const next: Record<number, string> = {};
    for (const t of ordered) {
      if (left <= 0.005) break;
      const take = money2(Math.min(left, t.outstanding));
      if (take > 0) {
        next[t.id] = String(take);
        left = money2(left - take);
      }
    }
    setAmounts(next);
  }

  async function submit() {
    setTouched(true);
    setError("");
    if (errors.length) return;
    setBusy(true);
    try {
      const allocations = parsed
        .filter((p) => p.value > 0)
        .map((p) => (p.t.kind === "invoice" ? { invoiceId: p.t.id, amount: p.value } : { vendorBillId: p.t.id, amount: p.value }));
      await sendJson(`/api/advances/${advance.id}/adjust`, { date, notes, allocations });
      onClose();
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not adjust the advance"));
      setBusy(false);
    }
  }

  const journal = advance.direction === "RECEIVED"
    ? "Dr Advances from Customers (2150) · Cr Sundry Debtors (1100)"
    : "Dr Sundry Creditors (2100) · Cr Advances to Suppliers (1150)";

  return (
    <Modal
      open
      wide
      busy={busy}
      onClose={onClose}
      title={`Adjust ${advance.number} against ${meta.docPlural}`}
      subtitle={`${advance.party} · ${fmtMoney(advance.balance)} unadjusted`}
      footer={(
        <>
          <span className={`mr-auto text-xs ${remaining < -0.005 ? "text-rose-600" : "text-slate-500"}`}>
            Adjusting <span className="font-semibold tabular-nums text-slate-800">{fmtMoney(total)}</span> · left on the advance{" "}
            <span className="font-semibold tabular-nums">{fmtMoney(Math.max(0, remaining))}</span>
          </span>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Close</Button>
          <Button onClick={submit} disabled={busy || !targets?.length || (touched && errors.length > 0)}>
            {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            Adjust {total > 0 ? fmtMoney(total) : ""}
          </Button>
        </>
      )}
    >
      {loadError && <Note tone="error">{loadError}</Note>}
      {!targets && !loadError && <p className="py-6 text-center text-sm text-slate-500">Loading open {meta.docPlural}…</p>}
      {targets && targets.length === 0 && (
        <div className="py-6 text-center">
          <p className="text-sm font-medium text-slate-700">{advance.party} has no open {meta.docPlural}</p>
          <p className="mt-1 text-sm text-slate-500">
            {advance.direction === "RECEIVED"
              ? "Issue the sales invoice first; the advance can then be adjusted against it."
              : "Post the supplier's bill first; the advance can then be adjusted against it."}
          </p>
          <div className="mt-3">
            <Link href={advance.direction === "RECEIVED" ? "/invoices/new" : "/vendor-bills/new"} className="text-sm font-medium text-indigo-700 underline">
              {advance.direction === "RECEIVED" ? "New sales invoice" : "New vendor bill"}
            </Link>
          </div>
        </div>
      )}
      {targets && targets.length > 0 && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" onClick={autoAllocate} disabled={busy}>
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" /> Auto-allocate
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setAmounts({})} disabled={busy}>
              <Eraser className="h-3.5 w-3.5" aria-hidden="true" /> Clear
            </Button>
            <span className="text-xs text-slate-500">Same-order documents first, then the oldest.</span>
          </div>
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2 text-left">{meta.docLabel}</th>
                  <th className="px-3 py-2 text-left">Date</th>
                  <th className="px-3 py-2 text-left">Due</th>
                  <th className="px-3 py-2 text-left">Status</th>
                  <th className="px-3 py-2 text-right">Total</th>
                  <th className="px-3 py-2 text-right">Outstanding</th>
                  <th className="px-3 py-2 text-right">Adjust (₹)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {parsed.map(({ t, value }) => {
                  const err = touched || value ? rowError(t, value) : "";
                  return (
                    <tr key={t.id}>
                      <td className="px-3 py-2">
                        <span className="font-medium text-indigo-700">{t.number}</span>
                        {t.sameOrder && <span className="ml-1.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200">same order</span>}
                      </td>
                      <td className="px-3 py-2 text-slate-600">{fmtDate(t.date)}</td>
                      <td className="px-3 py-2 text-slate-600">{fmtDate(t.dueDate)}</td>
                      <td className="px-3 py-2"><Badge status={t.status} /></td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-600">{fmtMoney(t.total)}</td>
                      <td className="px-3 py-2 text-right tabular-nums font-medium text-slate-800">{fmtMoney(t.outstanding)}</td>
                      <td className="px-3 py-2">
                        <div className="flex items-center justify-end gap-1">
                          <Input
                            inputMode="decimal"
                            aria-label={`Amount to adjust against ${t.number}`}
                            aria-invalid={Boolean(err) || undefined}
                            value={amounts[t.id] ?? ""}
                            placeholder="0.00"
                            onChange={(e) => setAmounts((m) => ({ ...m, [t.id]: e.target.value }))}
                            className={`w-28 text-right tabular-nums ${err ? "ring-rose-400" : ""}`}
                          />
                          <button
                            type="button"
                            className="rounded px-1.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50"
                            onClick={() => {
                              const others = money2(total - (Number.isFinite(value) ? value : 0));
                              const room = money2(Math.max(0, Math.min(t.outstanding, advance.balance - others)));
                              setAmounts((m) => ({ ...m, [t.id]: room > 0 ? String(room) : "" }));
                            }}
                          >
                            Max
                          </button>
                        </div>
                        {err && <p className="mt-0.5 text-right text-[11px] text-rose-600">{err}</p>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Adjustment date">
              <Input type="date" value={date} min={latestDoc} max={today} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Notes">
              <Input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} placeholder="optional" />
            </Field>
          </div>
          <Note>
            Each {meta.docLabel} is settled like a {advance.direction === "RECEIVED" ? "receipt" : "payment"} and posts {journal}. An adjustment can be reversed later with a reason.
          </Note>
          {touched && errors.length > 0 && <Note tone="error">{errors[0]}</Note>}
          {error && <Note tone="error">{error}</Note>}
        </div>
      )}
    </Modal>
  );
}
