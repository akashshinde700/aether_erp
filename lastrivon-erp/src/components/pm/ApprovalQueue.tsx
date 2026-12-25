"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, ChevronDown, ChevronRight, CircleCheckBig, X } from "lucide-react";
import { Button } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { fmtHours, weekLabel } from "@/lib/pm";
import { ConfirmDialog, Note } from "./Modal";
import { errorText, sendJson } from "./api";

export type ApprovalGroupProp = {
  key: string; userId: number; userName: string; weekStart: string; projectId: number; projectCode: string; projectName: string;
  hours: number; billableHours: number; cost: number | null; submittedAt: string | null;
  entries: { id: number; date: string; phase: string | null; task: string | null; hours: number; billable: boolean; notes: string | null }[];
};

/** Submitted hours waiting for the viewer's decision, by person · week · project. Approve or reject (with a reason). */
export function ApprovalQueue({ groups }: { groups: ApprovalGroupProp[] }) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [rejecting, setRejecting] = useState<string[] | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const idsOf = (keys: string[]) => groups.filter((g) => keys.includes(g.key)).flatMap((g) => g.entries.map((e) => e.id));
  const toggle = (set: Set<string>, key: string) => { const n = new Set(set); if (n.has(key)) n.delete(key); else n.add(key); return n; };
  const allSelected = groups.length > 0 && selected.size === groups.length;
  const selHours = groups.filter((g) => selected.has(g.key)).reduce((s, g) => s + g.hours, 0);

  async function approve(keys: string[]) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await sendJson<{ approved: number; hours: number }>("/api/timesheets/approve", { ids: idsOf(keys) });
      setSelected(new Set());
      setNotice(`Approved ${fmtHours(res.hours)} (${res.approved} entr${res.approved === 1 ? "y" : "ies"})`);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not approve the hours"));
    } finally {
      setBusy(false);
    }
  }
  async function reject() {
    if (!rejecting) return;
    setBusy(true);
    setError(null);
    try {
      const res = await sendJson<{ rejected: number }>("/api/timesheets/reject", { ids: idsOf(rejecting), reason: reason.trim() });
      setRejecting(null);
      setReason("");
      setSelected(new Set());
      setNotice(`Sent back ${res.rejected} entr${res.rejected === 1 ? "y" : "ies"} for changes`);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not reject the hours"));
    } finally {
      setBusy(false);
    }
  }

  if (!groups.length) {
    return (
      <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
        <CircleCheckBig className="mx-auto h-7 w-7 text-emerald-500" aria-hidden="true" />
        <p className="mt-2 text-sm font-medium text-slate-700">Nothing waiting for approval</p>
        <p className="mt-1 text-sm text-slate-500">Submitted hours of the projects you manage show up here.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-sm text-slate-600">
          <input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(groups.map((g) => g.key)))} />
          Select all ({groups.length})
        </label>
        <div className="flex flex-wrap items-center gap-2">
          {selected.size > 0 && <span className="text-xs text-slate-500">{selected.size} selected · {fmtHours(selHours)}</span>}
          <Button variant="secondary" disabled={busy || !selected.size} onClick={() => { setError(null); setReason(""); setRejecting([...selected]); }}>
            <X className="h-4 w-4" aria-hidden="true" /> Reject selected
          </Button>
          <Button variant="success" disabled={busy || !selected.size} onClick={() => void approve([...selected])}>
            <Check className="h-4 w-4" aria-hidden="true" /> {busy ? "Working…" : "Approve selected"}
          </Button>
        </div>
      </div>
      {error && !rejecting && <Note tone="error">{error}</Note>}
      {notice && <Note>{notice}</Note>}
      <ul className="divide-y divide-slate-100 rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        {groups.map((g) => {
          const expanded = open.has(g.key);
          return (
            <li key={g.key} className="px-3 py-3">
              <div className="flex flex-wrap items-center gap-3">
                <input type="checkbox" aria-label={`Select ${g.userName} ${g.projectCode}`} checked={selected.has(g.key)} onChange={() => setSelected((s) => toggle(s, g.key))} />
                <button type="button" onClick={() => setOpen((s) => toggle(s, g.key))} aria-expanded={expanded}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left">
                  {expanded ? <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" /> : <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />}
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-slate-800">{g.userName} · {weekLabel(g.weekStart)}</span>
                    <span className="block text-xs text-slate-500">
                      {g.projectCode} · {g.projectName}{g.submittedAt ? ` · submitted ${fmtDate(g.submittedAt)}` : ""}
                    </span>
                  </span>
                </button>
                <div className="text-right">
                  <div className="text-sm font-semibold tabular-nums text-slate-900">{fmtHours(g.hours)}</div>
                  <div className="text-[11px] text-slate-500">
                    {g.billableHours ? `${fmtHours(g.billableHours)} billable` : "not billable"}{g.cost !== null ? ` · ${fmtMoney(g.cost)}` : ""}
                  </div>
                </div>
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setError(null); setReason(""); setRejecting([g.key]); }}>Reject</Button>
                  <Button size="sm" variant="success" disabled={busy} onClick={() => void approve([g.key])}>Approve</Button>
                </div>
              </div>
              {expanded && (
                <table className="mt-2 w-full text-xs">
                  <tbody>
                    {g.entries.map((e) => (
                      <tr key={e.id} className="border-t border-slate-100">
                        <td className="whitespace-nowrap py-1.5 pl-8 pr-2 text-slate-600">{fmtDate(e.date)}</td>
                        <td className="px-2 py-1.5 text-slate-700">{[e.phase, e.task].filter(Boolean).join(" · ") || "General"}</td>
                        <td className="px-2 py-1.5 text-slate-500">{e.notes ?? ""}</td>
                        <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">{fmtHours(e.hours)}{e.billable ? " · billable" : ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <div className="mt-1 pl-8 text-[11px]">
                <Link href={`/pm/projects/${g.projectId}?tab=time`} className="text-indigo-700 hover:underline">Open project</Link>
              </div>
            </li>
          );
        })}
      </ul>
      {rejecting && (
        <ConfirmDialog open title="Send the hours back for changes?"
          message={`${rejecting.length} group${rejecting.length === 1 ? "" : "s"} go back to the person as rejected; they can correct and resubmit.`}
          confirmLabel="Reject hours" tone="danger"
          reason={{ label: "What should be corrected", required: true, minLength: 3, value: reason, onChange: setReason, placeholder: "e.g. Book the trial runs on the Machining phase" }}
          busy={busy} error={error} onConfirm={reject} onClose={() => !busy && setRejecting(null)} />
      )}
    </div>
  );
}
