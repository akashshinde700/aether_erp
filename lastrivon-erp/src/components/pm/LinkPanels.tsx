"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Factory, Link2, Receipt, Unlink } from "lucide-react";
import { Badge, Button } from "@/components/ui";
import { fmtDate, fmtMoney, fmtQty } from "@/lib/format";
import { ConfirmDialog, Modal, Note } from "./Modal";
import { ProgressBar } from "./BudgetBars";
import { errorText, getJson, sendJson } from "./api";

export type LinkedJobcard = {
  id: number; number: string; date: string; status: string; workStatus: string; item: string; customer: string | null;
  qtyOrdered: number; qtyProduced: number; opsDone: number; opsTotal: number; progress: number; legacy: boolean; material: number | null;
};
type JobcardCandidate = {
  id: number; number: string; date: string; status: string; item: string; customer: string | null; projectNumber: string | null;
  legacyMatch: boolean; qtyOrdered: number; qtyProduced: number;
};

/**
 * Jobcards of the project with their progress; link more (or the legacy ones carrying the project number), unlink.
 * `openHrefs` (openableProjectHrefs, as an array for the client): when given, a jobcard number links only
 * when its /jobcards/:id is in it — a card outside the viewer's row scope shows as plain text.
 */
export function JobcardLinkPanel({ projectId, code, jobcards, canManage, projectOpen, showMoney, openHrefs }: {
  projectId: number; code: string; jobcards: LinkedJobcard[]; canManage: boolean; projectOpen: boolean; showMoney: boolean;
  openHrefs?: readonly string[];
}) {
  const router = useRouter();
  const editable = canManage && projectOpen;
  const linkable = (href: string) => !openHrefs || openHrefs.includes(href);
  const [picking, setPicking] = useState(false);
  const [candidates, setCandidates] = useState<JobcardCandidate[] | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [unlinking, setUnlinking] = useState<LinkedJobcard | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!picking) return;
    const ctrl = new AbortController();
    getJson<JobcardCandidate[]>(`/api/pm-projects/${projectId}/jobcard-candidates`, ctrl.signal)
      .then((rows) => { setCandidates(rows); setSelected(new Set(rows.filter((r) => r.legacyMatch).map((r) => r.id))); })
      .catch((e) => { if (!ctrl.signal.aborted) setError(errorText(e, "Could not load jobcards")); });
    return () => ctrl.abort();
  }, [picking, projectId]);

  async function link(matchLegacy: boolean) {
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/api/pm-projects/${projectId}/link-jobcards`, { jobcardIds: [...selected], matchLegacy });
      setPicking(false);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not link the jobcards"));
    } finally {
      setBusy(false);
    }
  }

  async function unlink() {
    if (!unlinking) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/api/pm-projects/${projectId}/unlink-jobcards`, { jobcardIds: [unlinking.id] });
      setUnlinking(null);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not unlink the jobcard"));
    } finally {
      setBusy(false);
    }
  }

  const toggle = (id: number) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-500">Material issued to these jobcards (issue slips and production consumption) is the project&apos;s material cost.</p>
        {editable && <Button size="sm" onClick={() => { setError(null); setCandidates(null); setSelected(new Set()); setPicking(true); }}><Link2 className="h-3.5 w-3.5" aria-hidden="true" /> Link jobcards</Button>}
      </div>
      {error && !picking && !unlinking && <div className="mb-3"><Note tone="error">{error}</Note></div>}
      {jobcards.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 p-6 text-center">
          <Factory className="mx-auto h-6 w-6 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No jobcards linked</p>
          <p className="mt-0.5 text-xs text-slate-500">Link the shop-floor jobcards that make this project&apos;s parts to collect their progress and material cost.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-2 py-2">Jobcard</th>
                <th className="px-2 py-2">Item</th>
                <th className="px-2 py-2">Status</th>
                <th className="w-44 px-2 py-2">Progress</th>
                <th className="px-2 py-2 text-right">Produced</th>
                {showMoney && <th className="px-2 py-2 text-right">Material</th>}
                {editable && <th className="px-2 py-2" />}
              </tr>
            </thead>
            <tbody>
              {jobcards.map((j) => (
                <tr key={j.id} className="border-b border-slate-100">
                  <td className="px-2 py-2">
                    {linkable(`/jobcards/${j.id}`)
                      ? <Link href={`/jobcards/${j.id}`} className="font-medium text-indigo-700 hover:underline">{j.number}</Link>
                      : <span className="font-medium text-slate-800">{j.number}</span>}
                    <div className="text-[11px] text-slate-500">{fmtDate(j.date)}{j.legacy ? " · matched by project number" : ""}</div>
                  </td>
                  <td className="max-w-xs px-2 py-2 text-slate-700">{j.item}</td>
                  <td className="px-2 py-2"><Badge status={j.status} /></td>
                  <td className="px-2 py-2">
                    <ProgressBar pct={j.progress} tone={j.status === "COMPLETED" ? "emerald" : "indigo"} />
                    <div className="mt-0.5 text-[11px] text-slate-500">{j.opsTotal ? `${j.opsDone}/${j.opsTotal} operations` : "no operations"}</div>
                  </td>
                  <td className="px-2 py-2 text-right tabular-nums">{fmtQty(j.qtyProduced)} / {fmtQty(j.qtyOrdered)}</td>
                  {showMoney && <td className="px-2 py-2 text-right tabular-nums">{fmtMoney(j.material ?? 0)}</td>}
                  {editable && (
                    <td className="px-2 py-2 text-right">
                      <Button size="sm" variant="ghost" title="Unlink from the project" className="relative" onClick={() => { setError(null); setUnlinking(j); }}>
                        <Unlink className="h-3.5 w-3.5" aria-hidden="true" /><span className="sr-only">Unlink {j.number}</span>
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {picking && (
        <Modal open wide title={`Link jobcards to ${code}`} subtitle="Unlinked jobcards you can see. Jobcards whose project number is this project's code are ticked."
          onClose={() => !busy && setPicking(false)} busy={busy}
          footer={
            <>
              <Button variant="secondary" onClick={() => setPicking(false)} disabled={busy}>Cancel</Button>
              <Button onClick={() => void link(false)} disabled={busy || selected.size === 0}>{busy ? "Linking…" : `Link ${selected.size || ""} selected`}</Button>
            </>
          }>
          {!candidates ? (
            <p className="py-6 text-center text-sm text-slate-500">{error ? "" : "Loading jobcards…"}</p>
          ) : candidates.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">No unlinked jobcards to choose from.</p>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
              {candidates.map((c) => (
                <li key={c.id}>
                  <label className="flex cursor-pointer items-start gap-3 px-3 py-2 hover:bg-slate-50">
                    <input type="checkbox" className="mt-1" checked={selected.has(c.id)} onChange={() => toggle(c.id)} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-800">
                        {c.number} <Badge status={c.status} />
                        {c.legacyMatch && <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200">project no. {c.projectNumber}</span>}
                      </span>
                      <span className="block text-xs text-slate-500">{c.item}{c.customer ? ` · ${c.customer}` : ""} · {fmtDate(c.date)} · {fmtQty(c.qtyProduced)}/{fmtQty(c.qtyOrdered)}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {error && <div className="mt-3"><Note tone="error">{error}</Note></div>}
        </Modal>
      )}
      {unlinking && (
        <ConfirmDialog open title={`Unlink ${unlinking.number}?`}
          message="Its material no longer counts towards this project. The jobcard itself is not changed otherwise."
          confirmLabel="Unlink" tone="danger" busy={busy} error={error} onConfirm={unlink} onClose={() => !busy && setUnlinking(null)} />
      )}
    </div>
  );
}

export type LinkedExpense = { id: number; number: string; date: string; category: string; description: string; amount: number; taxAmount: number };
type ExpenseCandidate = LinkedExpense & { party: string | null };

/** Expenses booked to the project (other cost, before input GST); link recorded expenses, unlink. */
export function ExpenseLinkPanel({ projectId, code, expenses, canLink, projectOpen }: {
  projectId: number; code: string; expenses: LinkedExpense[]; canLink: boolean; projectOpen: boolean;
}) {
  const router = useRouter();
  const editable = canLink && projectOpen;
  const [picking, setPicking] = useState(false);
  const [candidates, setCandidates] = useState<ExpenseCandidate[] | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [unlinking, setUnlinking] = useState<LinkedExpense | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!picking) return;
    const ctrl = new AbortController();
    getJson<ExpenseCandidate[]>(`/api/pm-projects/${projectId}/expense-candidates`, ctrl.signal)
      .then(setCandidates)
      .catch((e) => { if (!ctrl.signal.aborted) setError(errorText(e, "Could not load expenses")); });
    return () => ctrl.abort();
  }, [picking, projectId]);

  async function link() {
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/api/pm-projects/${projectId}/link-expenses`, { expenseIds: [...selected] });
      setPicking(false);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not book the expenses"));
    } finally {
      setBusy(false);
    }
  }
  async function unlink() {
    if (!unlinking) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/api/pm-projects/${projectId}/unlink-expenses`, { expenseIds: [unlinking.id] });
      setUnlinking(null);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not remove the expense"));
    } finally {
      setBusy(false);
    }
  }
  const toggle = (id: number) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const total = expenses.reduce((s, e) => s + e.amount, 0);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-500">Outside services, travel, testing and other expenses booked to the project. GST paid is input credit, so only the amount before GST counts.</p>
        {editable && (
          <div className="flex gap-2">
            <Link href="/expenses/new" className="rounded-md px-2.5 py-1 text-xs font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">Record expense</Link>
            <Button size="sm" onClick={() => { setError(null); setCandidates(null); setSelected(new Set()); setPicking(true); }}><Link2 className="h-3.5 w-3.5" aria-hidden="true" /> Book expenses</Button>
          </div>
        )}
      </div>
      {error && !picking && !unlinking && <div className="mb-3"><Note tone="error">{error}</Note></div>}
      {expenses.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 p-6 text-center">
          <Receipt className="mx-auto h-6 w-6 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No expenses booked to {code}</p>
          <p className="mt-0.5 text-xs text-slate-500">Record the expense under Expenses, then book it to this project here.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[600px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-2 py-2">Expense</th>
                <th className="px-2 py-2">Category</th>
                <th className="px-2 py-2">Description</th>
                <th className="px-2 py-2 text-right">Amount</th>
                <th className="px-2 py-2 text-right">GST (credit)</th>
                {editable && <th className="px-2 py-2" />}
              </tr>
            </thead>
            <tbody>
              {expenses.map((e) => (
                <tr key={e.id} className="border-b border-slate-100">
                  <td className="px-2 py-2"><span className="font-medium text-slate-800">{e.number}</span><div className="text-[11px] text-slate-500">{fmtDate(e.date)}</div></td>
                  <td className="px-2 py-2 text-slate-600">{e.category}</td>
                  <td className="px-2 py-2 text-slate-700">{e.description}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{fmtMoney(e.amount)}</td>
                  <td className="px-2 py-2 text-right tabular-nums text-slate-500">{e.taxAmount ? fmtMoney(e.taxAmount) : "—"}</td>
                  {editable && (
                    <td className="px-2 py-2 text-right">
                      <Button size="sm" variant="ghost" title="Remove from the project" className="relative" onClick={() => { setError(null); setUnlinking(e); }}>
                        <Unlink className="h-3.5 w-3.5" aria-hidden="true" /><span className="sr-only">Remove {e.number}</span>
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="text-xs font-semibold text-slate-700">
                <td className="px-2 py-2" colSpan={3}>Other cost</td>
                <td className="px-2 py-2 text-right tabular-nums">{fmtMoney(total)}</td>
                <td colSpan={editable ? 2 : 1} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {picking && (
        <Modal open wide title={`Book expenses to ${code}`} subtitle="Recorded expenses not booked to any project" onClose={() => !busy && setPicking(false)} busy={busy}
          footer={
            <>
              <Button variant="secondary" onClick={() => setPicking(false)} disabled={busy}>Cancel</Button>
              <Button onClick={link} disabled={busy || selected.size === 0}>{busy ? "Booking…" : `Book ${selected.size || ""} selected`}</Button>
            </>
          }>
          {!candidates ? (
            <p className="py-6 text-center text-sm text-slate-500">{error ? "" : "Loading expenses…"}</p>
          ) : candidates.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">Every recorded expense is already booked to a project.</p>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
              {candidates.map((c) => (
                <li key={c.id}>
                  <label className="flex cursor-pointer items-start gap-3 px-3 py-2 hover:bg-slate-50">
                    <input type="checkbox" className="mt-1" checked={selected.has(c.id)} onChange={() => toggle(c.id)} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium text-slate-800">
                        <span>{c.number} · {c.description}</span>
                        <span className="tabular-nums">{fmtMoney(c.amount)}</span>
                      </span>
                      <span className="block text-xs text-slate-500">{fmtDate(c.date)} · {c.category}{c.party ? ` · ${c.party}` : ""}{c.taxAmount ? ` · GST ${fmtMoney(c.taxAmount)}` : ""}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {error && <div className="mt-3"><Note tone="error">{error}</Note></div>}
        </Modal>
      )}
      {unlinking && (
        <ConfirmDialog open title={`Remove ${unlinking.number} from ${code}?`} message="The expense stays recorded; it just stops counting as this project's cost."
          confirmLabel="Remove" tone="danger" busy={busy} error={error} onConfirm={unlink} onClose={() => !busy && setUnlinking(null)} />
      )}
    </div>
  );
}
