"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Loader2 } from "lucide-react";
import { Badge, cn } from "../ui";
import { statusTone } from "@/lib/format";
import { DEAL_STAGES, LEAD_STATUSES, TASK_STATUSES, dealStageLabel, leadStatusLabel, taskStatusLabel } from "@/lib/crm";
import { crmRequest, errorText } from "./request";
import { usePrompt } from "./usePrompt";
import { dealStagePrompt, leadStatusPrompt } from "./rules";

const selectCls = "cursor-pointer rounded-full border-0 py-0.5 pl-2 pr-7 text-[11px] font-semibold ring-1 ring-inset focus:ring-2 focus:ring-indigo-400 disabled:cursor-wait";

/**
 * Inline lead status changer (asks for a lost reason / next contact date when needed). `options` are the
 * statuses this user may pick (leadStatusOptions: the transition matrix and re-open rights); without
 * them every status except Converted is listed.
 */
export function LeadStatusControl({ id, status, canEdit = true, name, options }: {
  id: number; status: string; canEdit?: boolean; name?: string; options?: readonly string[];
}) {
  const router = useRouter();
  const [dialog, ask] = usePrompt();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choices = LEAD_STATUSES.filter((s) => s.key !== "CONVERTED" && (!options || s.key === status || options.includes(s.key)));
  if (status === "CONVERTED" || !canEdit || choices.length <= 1) return <Badge status={status} label={leadStatusLabel(status)} />;

  async function change(next: string) {
    if (next === status) return;
    const cfg = leadStatusPrompt(next, name);
    const extra = cfg ? await ask(cfg) : {};
    if (!extra) return;
    setBusy(true); setError("");
    try {
      await crmRequest(`/api/leads/${id}/status`, "POST", { status: next, ...extra });
      router.refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      {dialog}
      <span className="relative inline-flex items-center">
        <select aria-label="Lead status" value={status} disabled={busy} onChange={(e) => change(e.target.value)}
          className={cn(selectCls, statusTone[status] ?? "bg-slate-100 text-slate-700 ring-slate-200")}>
          {choices.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
        </select>
        {busy && <Loader2 className="pointer-events-none absolute right-2 h-3 w-3 animate-spin" />}
      </span>
      {error && <span className="max-w-[14rem] text-[11px] text-rose-600">{error}</span>}
    </span>
  );
}

/** Inline CRM task status changer with a one-click "done" tick. */
export function TaskStatusControl({ id, status, canEdit = true, compact }: { id: number; status: string; canEdit?: boolean; compact?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!canEdit) return <Badge status={status} label={taskStatusLabel(status)} />;

  async function change(next: string) {
    if (next === status) return;
    setBusy(true); setError("");
    try {
      await crmRequest(`/api/crm-tasks/${id}/status`, "POST", { status: next });
      router.refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const done = status === "COMPLETED";
  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      <span className="inline-flex items-center gap-1.5">
        <button type="button" disabled={busy} onClick={() => change(done ? "NOT_STARTED" : "COMPLETED")}
          title={done ? "Re-open task" : "Mark done"} aria-label={done ? "Re-open task" : "Mark task done"}
          className={cn("grid h-5 w-5 shrink-0 place-items-center rounded-full ring-1 transition",
            done ? "bg-emerald-500 text-white ring-emerald-500" : "bg-white text-transparent ring-slate-300 hover:text-emerald-500 hover:ring-emerald-400")}>
          {busy ? <Loader2 className="h-3 w-3 animate-spin text-slate-400" /> : <Check className="h-3 w-3" />}
        </button>
        {!compact && (
          <select aria-label="Task status" value={status} disabled={busy} onChange={(e) => change(e.target.value)}
            className={cn(selectCls, statusTone[status] ?? "bg-slate-100 text-slate-700 ring-slate-200")}>
            {TASK_STATUSES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
        )}
      </span>
      {error && <span className="max-w-[14rem] text-[11px] text-rose-600">{error}</span>}
    </span>
  );
}

/** Inline deal stage changer for list rows. */
export function DealStageSelect({ id, stage, canEdit = true, name }: { id: number; stage: string; canEdit?: boolean; name?: string }) {
  const router = useRouter();
  const [dialog, ask] = usePrompt();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!canEdit) return <Badge status={stage} label={dealStageLabel(stage)} />;

  async function change(next: string) {
    if (next === stage) return;
    const cfg = dealStagePrompt(next, name);
    const extra = cfg ? await ask(cfg) : {};
    if (!extra) return;
    setBusy(true); setError("");
    try {
      await crmRequest(`/api/deals/${id}/stage`, "POST", { stage: next, ...extra });
      router.refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      {dialog}
      <select aria-label="Deal stage" value={stage} disabled={busy} onChange={(e) => change(e.target.value)}
        className={cn(selectCls, statusTone[stage] ?? "bg-slate-100 text-slate-700 ring-slate-200")}>
        {DEAL_STAGES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
      </select>
      {error && <span className="max-w-[14rem] text-[11px] text-rose-600">{error}</span>}
    </span>
  );
}

/**
 * Deal stage stepper for the deal page: click an open stage to move there, or close
 * the deal as Won / Lost / Lost to competition (asks for the reason / competitor).
 * `hasParty` false: "Mark won" is disabled until the lead is converted to a customer.
 * `lockedReason`: the deal is final (won with a sales order); the stages are shown read-only.
 */
export function DealStageStepper({ id, stage, canEdit: canEditProp = true, name, hasParty = true, lockedReason }: {
  id: number; stage: string; canEdit?: boolean; name?: string; hasParty?: boolean; lockedReason?: string | null;
}) {
  const router = useRouter();
  const [dialog, ask] = usePrompt();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const canEdit = canEditProp && !lockedReason;
  const open = DEAL_STAGES.filter((s) => !["WON", "LOST", "LOST_TO_COMPETITION"].includes(s.key));
  const currentIdx = open.findIndex((s) => s.key === stage);
  const closed = currentIdx === -1;

  async function move(next: string) {
    if (next === stage || !canEdit) return;
    if (next === "WON" && !hasParty) { setError("Convert the lead to a customer before marking the deal won"); return; }
    const cfg = dealStagePrompt(next, name);
    const extra = cfg ? await ask(cfg) : {};
    if (!extra) return;
    setBusy(next); setError("");
    try {
      await crmRequest(`/api/deals/${id}/stage`, "POST", { stage: next, ...extra });
      router.refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  }

  return (
    <div>
      {dialog}
      <ol className="flex flex-wrap gap-1" aria-label="Deal stages">
        {open.map((s, i) => {
          const done = !closed && i < currentIdx;
          const current = s.key === stage;
          return (
            <li key={s.key} className="min-w-[7.5rem] flex-1">
              <button type="button" disabled={!canEdit || !!busy} onClick={() => move(s.key)} aria-current={current ? "step" : undefined}
                title={canEdit ? `Move to ${s.label}` : s.label}
                className={cn("flex w-full items-center justify-center gap-1 rounded-md px-2 py-2 text-xs font-semibold ring-1 transition disabled:cursor-default",
                  current ? "bg-indigo-600 text-white ring-indigo-600"
                    : done ? "bg-indigo-50 text-indigo-700 ring-indigo-200 hover:bg-indigo-100"
                      : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50")}>
                {busy === s.key ? <Loader2 className="h-3 w-3 animate-spin" /> : done ? <Check className="h-3 w-3" /> : <span className="tabular-nums opacity-70">{i + 1}.</span>}
                <span className="truncate">{s.label}</span>
              </button>
            </li>
          );
        })}
      </ol>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {closed && <Badge status={stage} label={`Closed: ${dealStageLabel(stage)}`} />}
        {lockedReason && <span className="text-xs text-slate-600" data-testid="deal-final">{lockedReason} — the deal can no longer be re-opened.</span>}
        {canEdit && stage !== "WON" && (
          <button type="button" disabled={!!busy || !hasParty} onClick={() => move("WON")}
            title={hasParty ? "Mark the deal won" : "Convert the lead to a customer first"}
            className="rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">Mark won</button>
        )}
        {canEdit && stage !== "WON" && !hasParty && <span className="text-xs text-amber-700">Won needs a customer: convert the lead first.</span>}
        {canEdit && stage !== "LOST" && (
          <button type="button" disabled={!!busy} onClick={() => move("LOST")}
            className="rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 ring-1 ring-rose-200 hover:bg-rose-50 disabled:opacity-50">Mark lost</button>
        )}
        {canEdit && stage !== "LOST_TO_COMPETITION" && (
          <button type="button" disabled={!!busy} onClick={() => move("LOST_TO_COMPETITION")}
            className="rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50 disabled:opacity-50">Lost to competition</button>
        )}
        {canEdit && closed && <span className="text-xs text-slate-500">Click a stage above to re-open the deal.</span>}
        {error && <span className="text-xs text-rose-600">{error}</span>}
      </div>
    </div>
  );
}
