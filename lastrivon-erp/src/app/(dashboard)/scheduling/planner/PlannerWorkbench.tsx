"use client";

import { Fragment, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarClock, Check, Lock, RefreshCcw, Save, Search, WandSparkles, X } from "lucide-react";
import { Badge, Button, Card, Field, Input, Select, cn, td, th } from "@/components/ui";
import { Notice, sendJson, warningsOf } from "./plannerUi";
import { MAX_HORIZON_DAYS, fmtIstDateTime, fmtIstDay, istInputValue, istMidnightMs } from "@/lib/scheduler";
import type { CandidateJobcard, CommittedOperation, MachineOption, PlanPreview, PlanProposal } from "@/server/api/planner";

type Msg = { tone: "ok" | "error" | "warn"; text: string } | null;
type CommitResult = {
  committed: number;
  jobcards: { id: number; number: string; operations: number; unplanned: number }[];
  released?: { id: number; number: string; unplanned: number }[];
};
type PlanResult = { operation: { plannedStart: string | null; plannedEnd: string | null; resourceCode: string | null }; warnings?: string[] };

const at = (iso: string | null) => (iso ? fmtIstDateTime(Date.parse(iso)) : "—");
const hours = (h: number | null) => (h === null ? "1 h (default)" : `${h.toLocaleString("en-IN", { maximumFractionDigits: 2 })} h`);

/** Preview → commit workflow plus manual moves of committed operations. */
export function PlannerWorkbench({ canWrite, candidates, committed, machines, today, defaultHorizon }: {
  canWrite: boolean;
  candidates: CandidateJobcard[];
  committed: CommittedOperation[];
  machines: MachineOption[];
  today: string;
  defaultHorizon: number;
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [filter, setFilter] = useState("");
  const [from, setFrom] = useState("");
  const [horizon, setHorizon] = useState(String(defaultHorizon));
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [busy, setBusy] = useState<"preview" | "commit" | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [editing, setEditing] = useState<number | null>(null);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? candidates.filter((c) => c.number.toLowerCase().includes(q) || c.item.toLowerCase().includes(q)) : candidates;
  }, [candidates, filter]);

  const toggle = (id: number) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  async function runPreview() {
    const h = Number(horizon);
    if (!Number.isInteger(h) || h < 1 || h > MAX_HORIZON_DAYS) {
      setMsg({ tone: "error", text: `Horizon must be a whole number of days from 1 to ${MAX_HORIZON_DAYS}` });
      return;
    }
    setBusy("preview"); setMsg(null);
    try {
      const res = await sendJson<PlanPreview>("/api/planner/preview", "POST", {
        ...(selected.size ? { jobcardIds: [...selected] } : {}),
        ...(from ? { from } : {}),
        horizonDays: h,
      });
      setPreview(res);
      if (!res.proposals.length && !res.issues.length) setMsg({ tone: "warn", text: "Nothing to plan: no open operation without a committed slot." });
    } catch (e) {
      setPreview(null);
      setMsg({ tone: "error", text: e instanceof Error ? e.message : "Preview failed" });
    } finally {
      setBusy(null);
    }
  }

  async function runCommit() {
    if (!preview || !preview.proposals.length) return;
    const jobs = new Set(preview.proposals.map((p) => p.jobcardId)).size;
    // Re-planned jobcards give up the dates of operations that could not be placed (see the warnings).
    const voided = preview.jobcards.filter((j) => j.mode === "REPLAN" && j.blocked > 0 && (j.committedAt || j.scheduled > 0)).map((j) => j.number);
    if (!window.confirm(`Commit ${preview.proposals.length} operation(s) on ${jobs} jobcard(s)? Their planned start and end are written and locked against routing re-plans.`
      + (voided.length ? `\n\nOperations that could not be placed lose their planned dates on: ${voided.join(", ")}.` : ""))) return;
    setBusy("commit"); setMsg(null);
    try {
      const res = await sendJson<CommitResult>("/api/planner/commit", "POST", {
        from: preview.from,
        proposals: preview.proposals.map((p) => ({ operationId: p.operationId, plannedStart: p.plannedStart, plannedEnd: p.plannedEnd, resourceKey: p.resourceKey })),
        replan: preview.jobcards.filter((j) => j.mode === "REPLAN").map((j) => j.id),
        previewedAt: preview.generatedAt,
      });
      const left = res.jobcards.reduce((n, j) => n + (j.unplanned ?? 0), 0);
      const released = res.released ?? [];
      setMsg({
        tone: "ok",
        text: `Committed ${res.committed} operation(s): ${res.jobcards.map((j) => j.number).join(", ")}`
          + (left ? ` · ${left} operation(s) that could not be placed are now unplanned` : "")
          + (released.length ? ` · schedule released (nothing could be placed): ${released.map((j) => j.number).join(", ")}` : ""),
      });
      setPreview(null);
      setSelected(new Set());
      router.refresh();
    } catch (e) {
      setMsg({ tone: "error", text: e instanceof Error ? e.message : "Commit failed" });
    } finally {
      setBusy(null);
    }
  }

  const byJob = useMemo(() => {
    const map = new Map<number, PlanProposal[]>();
    for (const p of preview?.proposals ?? []) (map.get(p.jobcardId) ?? map.set(p.jobcardId, []).get(p.jobcardId)!).push(p);
    return map;
  }, [preview]);
  const lateCount = preview?.jobcards.filter((j) => j.late).length ?? 0;

  return (
    <div className="space-y-5">
      <Card title="Plan jobcards" actions={<span className="text-xs text-slate-500">{selected.size ? `${selected.size} selected` : "None selected: all open jobcards"}</span>}>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_280px]">
          <div>
            <div className="mb-2 flex items-center gap-2">
              <Search className="h-4 w-4 text-slate-400" aria-hidden="true" />
              <Input aria-label="Filter jobcards" placeholder="Filter by jobcard number or item" value={filter} onChange={(e) => setFilter(e.target.value)} />
              {selected.size > 0 && <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>Clear selection</Button>}
            </div>
            {candidates.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-300 p-5 text-center text-sm text-slate-500">
                No open jobcard has an operation waiting to be planned.{" "}
                <Link href="/jobcards" className="font-medium text-indigo-700 hover:underline">Open jobcards</Link>
              </div>
            ) : (
              <div className="max-h-72 overflow-y-auto rounded-lg ring-1 ring-slate-200">
                <table className="w-full border-collapse">
                  <thead className="sticky top-0">
                    <tr>
                      <th className={cn(th, "relative w-8")}><span className="sr-only">Select</span></th>
                      <th className={th}>Jobcard</th>
                      <th className={th}>Priority</th>
                      <th className={th}>End date</th>
                      <th className={th}>Open ops</th>
                      <th className={th}>Schedule</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((c) => (
                      <tr key={c.id} className={cn("border-t border-slate-100", selected.has(c.id) && "bg-indigo-50/60")}>
                        <td className={td}>
                          <input type="checkbox" aria-label={`Select ${c.number}`} checked={selected.has(c.id)} onChange={() => toggle(c.id)} className="h-4 w-4 rounded border-slate-300" />
                        </td>
                        <td className={td}>
                          <Link href={`/jobcards/${c.id}`} className="font-medium text-indigo-700 hover:underline">{c.number}</Link>
                          <span className="block max-w-[320px] truncate text-xs text-slate-500" title={c.item}>{c.item}</span>
                        </td>
                        <td className={td}><Badge status={c.priority} /></td>
                        <td className={cn(td, "whitespace-nowrap")}>{c.endDate ? fmtIstDay(istMidnightMs(c.endDate)) : "—"}</td>
                        <td className={cn(td, "tabular-nums")}>{c.openOperations}{c.unplannedOperations ? <span className="text-xs text-amber-700"> ({c.unplannedOperations} unplanned)</span> : null}</td>
                        <td className={td}>
                          {c.committedAt
                            ? <span className="inline-flex items-center gap-1 text-xs text-indigo-700"><Lock className="h-3 w-3" aria-hidden="true" />Committed {fmtIstDay(Date.parse(c.committedAt))}</span>
                            : <span className="text-xs text-slate-500">Not committed</span>}
                        </td>
                      </tr>
                    ))}
                    {shown.length === 0 && <tr><td colSpan={6} className={cn(td, "text-center text-slate-500")}>No jobcard matches the filter.</td></tr>}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <div className="space-y-3">
            <Field label="Plan from (IST)" hint="Empty: now. A day starts at its first shift.">
              <Input type="datetime-local" value={from} min={`${today}T00:00`} onChange={(e) => setFrom(e.target.value)} />
            </Field>
            <Field label="Horizon (days)" hint={`1 to ${MAX_HORIZON_DAYS}`}>
              <Input type="number" min={1} max={MAX_HORIZON_DAYS} value={horizon} onChange={(e) => setHorizon(e.target.value)} />
            </Field>
            <p className="text-xs text-slate-500">
              Selected jobcards are re-planned in full (operations not yet started). With none selected, uncommitted jobcards are planned and committed ones only get their unplanned operations.
            </p>
            <Button onClick={runPreview} disabled={busy !== null} className="w-full justify-center">
              {busy === "preview" ? <RefreshCcw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <WandSparkles className="h-4 w-4" aria-hidden="true" />}
              Preview schedule
            </Button>
          </div>
        </div>
        {msg && <Notice tone={msg.tone === "ok" ? "ok" : msg.tone === "warn" ? "warn" : "error"} className="mt-3">{msg.text}</Notice>}
      </Card>

      {preview && (
        <Card
          title={`Proposed schedule · ${at(preview.from)} to ${at(preview.to)}`}
          actions={
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setPreview(null)}><X className="h-3.5 w-3.5" aria-hidden="true" />Discard</Button>
              {canWrite
                ? <Button variant="success" size="sm" onClick={runCommit} disabled={busy !== null || !preview.proposals.length}>
                    {busy === "commit" ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />}
                    Commit {preview.proposals.length} operation(s)
                  </Button>
                : <span className="text-xs text-slate-500">Read-only: committing needs production-planning write access</span>}
            </div>
          }
        >
          <p className="mb-3 text-xs text-slate-600">
            {preview.proposals.length} operation(s) on {preview.jobcards.length} jobcard(s) · {preview.issues.length} could not be placed · {lateCount} late against the end date. Nothing is saved until you commit.
          </p>
          {preview.warnings.length > 0 && (
            <Notice tone="warn" className="mb-3"><ul className="list-disc pl-4">{preview.warnings.map((w) => <li key={w}>{w}</li>)}</ul></Notice>
          )}
          {preview.issues.length > 0 && (
            <div className="mb-4 rounded-lg ring-1 ring-rose-200">
              <div className="bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-800">Not scheduled</div>
              <ul className="divide-y divide-rose-100">
                {preview.issues.map((i, k) => (
                  <li key={`${i.operationId ?? "j"}-${k}`} className="px-3 py-1.5 text-sm">
                    <span className="font-medium text-slate-800">{i.jobcardNumber}{i.sequence !== null ? `/${i.sequence}` : ""} {i.processName ?? ""}</span>
                    <span className={cn("ml-2 rounded px-1 text-[10px] font-semibold", i.status === 422 ? "bg-rose-100 text-rose-700" : "bg-amber-100 text-amber-800")}>
                      {i.status === 422 ? "Refused" : "No slot"}
                    </span>
                    <span className="block text-xs text-slate-600">{i.reason}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {preview.skipped.length > 0 && (
            <p className="mb-3 text-xs text-slate-500">Skipped: {preview.skipped.map((s) => `${s.jobcardNumber ?? `#${s.jobcardId}`} (${s.reason})`).join("; ")}</p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className={th}>Operation</th><th className={th}>Resource</th><th className={th}>Hours</th>
                  <th className={th}>Planned start</th><th className={th}>Planned end</th><th className={th}>Before</th>
                </tr>
              </thead>
              <tbody>
                {preview.jobcards.filter((j) => byJob.has(j.id)).map((j) => (
                  <Fragment key={j.id}>
                    <tr className="border-t border-slate-200 bg-slate-50">
                      <td colSpan={6} className="px-3 py-1.5 text-xs">
                        <Link href={`/jobcards/${j.id}`} className="font-semibold text-indigo-700 hover:underline">{j.number}</Link>
                        <span className="ml-2 text-slate-600">{j.item}</span>
                        <span className="ml-2"><Badge status={j.priority} /></span>
                        <span className="ml-2 text-slate-500">{j.mode === "FILL" ? "fills unplanned operations of a committed schedule" : "full re-plan"}</span>
                        <span className="ml-2 text-slate-600">finish {at(j.plannedFinish)}{j.endDate ? ` · due ${fmtIstDay(istMidnightMs(j.endDate))}` : ""}</span>
                        {j.late && <span className="ml-2"><Badge status="OVERDUE" label={`${j.lateDays} d late`} /></span>}
                      </td>
                    </tr>
                    {byJob.get(j.id)!.map((p) => (
                      <tr key={p.operationId} className="border-t border-slate-100">
                        <td className={td}><span className="tabular-nums text-slate-500">{p.sequence}</span> {p.processName}</td>
                        <td className={td} title={p.resourceLabel}>{p.resourceCode}{p.resourceKind === "PLANT" && <span className="text-xs text-slate-500"> (no machine)</span>}</td>
                        <td className={cn(td, "tabular-nums")}>{p.hours}</td>
                        <td className={cn(td, "whitespace-nowrap")}>{at(p.plannedStart)}</td>
                        <td className={cn(td, "whitespace-nowrap")}>{at(p.plannedEnd)}</td>
                        <td className={cn(td, "whitespace-nowrap text-xs text-slate-500")}>{p.changed ? (p.previousStart ? `${at(p.previousStart)} → ${at(p.previousEnd)}` : "unplanned") : "unchanged"}</td>
                      </tr>
                    ))}
                  </Fragment>
                ))}
                {preview.proposals.length === 0 && <tr><td colSpan={6} className={cn(td, "text-center text-slate-500")}>No operation could be placed in the horizon.</td></tr>}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Card title="Committed operations in range" actions={<span className="text-xs text-slate-500">Move one operation without re-planning the rest</span>}>
        {committed.length === 0 ? (
          <p className="text-sm text-slate-500">
            <CalendarClock className="mr-1 inline h-4 w-4 text-slate-400" aria-hidden="true" />
            No committed operation in this range. Preview and commit a schedule above.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className={th}>Jobcard / operation</th><th className={th}>Resource</th><th className={th}>Estimate</th>
                  <th className={th}>Planned start</th><th className={th}>Planned end</th><th className={cn(th, "text-right")}>Action</th>
                </tr>
              </thead>
              <tbody>
                {committed.map((op) => (
                  <Fragment key={op.id}>
                    <tr className="border-t border-slate-100">
                      <td className={td}>
                        <Link href={`/jobcards/${op.jobcardId}`} className="font-medium text-indigo-700 hover:underline">{op.jobcardNumber}</Link>
                        <span className="text-slate-600">/{op.sequence} {op.processName}</span>
                      </td>
                      <td className={td}>{op.machineCode ?? op.workCenterCode ?? "Plant"}</td>
                      <td className={cn(td, "tabular-nums")}>{hours(op.hours)}</td>
                      <td className={cn(td, "whitespace-nowrap")}>{at(op.plannedStart)}</td>
                      <td className={cn(td, "whitespace-nowrap")}>{at(op.plannedEnd)}</td>
                      <td className={cn(td, "text-right")}>
                        {canWrite && (
                          <Button variant="secondary" size="sm" onClick={() => setEditing(editing === op.id ? null : op.id)}>
                            {editing === op.id ? "Close" : "Move"}
                          </Button>
                        )}
                      </td>
                    </tr>
                    {editing === op.id && (
                      <tr className="bg-indigo-50/40">
                        <td colSpan={6} className="px-3 py-3">
                          <MoveOperation op={op} machines={machines} today={today} onDone={() => { setEditing(null); router.refresh(); }} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

/** PUT /jobcard-operations/:id/plan — a new start (end from the estimate or given), another machine, or clear. */
function MoveOperation({ op, machines, today, onDone }: { op: CommittedOperation; machines: MachineOption[]; today: string; onDone: () => void }) {
  const [start, setStart] = useState(istInputValue(Date.parse(op.plannedStart)));
  const [end, setEnd] = useState("");
  const [machine, setMachine] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const options = machines.filter((m) => m.id !== op.machineId && (op.workCenterId === null || m.workCenterId === op.workCenterId));

  async function submit(clear: boolean) {
    if (clear && !window.confirm(`Take ${op.jobcardNumber}/${op.sequence} ${op.processName} out of the schedule? It stays on the jobcard without planned dates.`)) return;
    if (!clear && !start) { setMsg({ tone: "error", text: "Planned start is required" }); return; }
    setBusy(true); setMsg(null);
    try {
      const body: Record<string, unknown> = clear ? { clear: true } : { plannedStart: start, ...(end ? { plannedEnd: end } : {}) };
      if (!clear && machine) body.machineId = machine === "none" ? null : Number(machine);
      if (reason.trim()) body.reason = reason.trim();
      const res = await sendJson<PlanResult>(`/api/jobcard-operations/${op.id}/plan`, "PUT", body);
      const warnings = warningsOf(res);
      if (warnings.length) {
        setMsg({ tone: "warn", text: `Saved ${at(res.operation.plannedStart)} → ${at(res.operation.plannedEnd)}. ${warnings.join(" ")}` });
        window.setTimeout(onDone, 2500);
      } else {
        onDone();
      }
    } catch (e) {
      setMsg({ tone: "error", text: e instanceof Error ? e.message : "Saving the plan failed" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
        <Field label="New start (IST)" hint="Outside working time it moves to the next shift">
          <Input type="datetime-local" value={start} min={`${today}T00:00`} onChange={(e) => setStart(e.target.value)} />
        </Field>
        <Field label="End (optional)" hint="Empty: from the estimate on the calendar">
          <Input type="datetime-local" value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} />
        </Field>
        <Field label="Machine">
          <Select value={machine} onChange={(e) => setMachine(e.target.value)}>
            <option value="">{op.machineCode ? `Keep ${op.machineCode}` : "Keep (no machine)"}</option>
            {op.machineId !== null && op.workCenterId !== null && <option value="none">No machine — work centre {op.workCenterCode} only</option>}
            {options.map((m) => <option key={m.id} value={m.id}>{m.code} · {m.name}</option>)}
          </Select>
        </Field>
        <Field label="Reason (optional)">
          <Input value={reason} maxLength={500} placeholder="Why the slot changes" onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => submit(false)} disabled={busy}>
          {busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Save className="h-3.5 w-3.5" aria-hidden="true" />}
          Save slot
        </Button>
        <Button size="sm" variant="ghost" onClick={() => submit(true)} disabled={busy}>Unplan</Button>
        <span className="text-xs text-slate-500">Overlaps with other committed work and unavailable machines are refused.</span>
      </div>
      {msg && <Notice tone={msg.tone === "ok" ? "ok" : msg.tone === "warn" ? "warn" : "error"}>{msg.text}</Notice>}
    </div>
  );
}
