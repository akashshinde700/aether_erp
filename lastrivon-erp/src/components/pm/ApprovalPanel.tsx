import { BadgeCheck, CircleAlert, Hourglass, Lock, ShieldCheck, ThumbsDown } from "lucide-react";
import { fmtDate, fmtDateTime, fmtMoney } from "@/lib/format";
import type { BaselineBudget } from "@/lib/pm";
import type { ProjectStage } from "@/lib/projectStageMeta";

export type ApprovalPanelProject = {
  stage: ProjectStage;
  stageLabel: string;
  startDate: string | null;
  endDate: string | null;
  revisedEndDate: string | null;
  contractValue: number;
  budget: { material: number; labour: number; other: number };
  budgetMachine: number;
  budgetOverhead: number;
  submittedAt: string | null;
  submittedByName: string | null;
  approvedAt: string | null;
  approvedByName: string | null;
  rejectedAt: string | null;
  rejectReason: string | null;
  baseline: { lockedAt: string; startDate: string | null; endDate: string | null; budget: BaselineBudget | null } | null;
};

const TONE: Partial<Record<ProjectStage, string>> = {
  DRAFT: "bg-slate-50 text-slate-700 ring-slate-200",
  PENDING_APPROVAL: "bg-amber-50 text-amber-800 ring-amber-200",
  REJECTED: "bg-rose-50 text-rose-800 ring-rose-200",
};

/**
 * Approval state of a project: where it is in the approval (draft / pending / approved / rejected),
 * who submitted and decided it, the rejection reason, and — once approved — the locked baseline
 * against the current plan (revisions show in the history). Server-safe.
 */
export function ApprovalPanel({ p, approvalRequired, canDecide, selfSubmitted }: {
  p: ApprovalPanelProject;
  approvalRequired: boolean;
  /** The viewer holds the Project approval right (and did not submit the project, unless Admin). */
  canDecide: boolean;
  /** The viewer holds the right but submitted the project themself. */
  selfSubmitted: boolean;
}) {
  const b = p.baseline;
  const planning = p.stage === "DRAFT" || p.stage === "PENDING_APPROVAL" || p.stage === "REJECTED" || p.stage === "APPROVED";
  if (!b && !planning) {
    const live = p.stage === "RUNNING" || p.stage === "ON_HOLD";
    return (
      <p className="text-sm text-slate-500">
        {p.submittedAt
          ? `Submitted for approval${p.submittedByName ? ` by ${p.submittedByName}` : ""} on ${fmtDateTime(p.submittedAt)}, but started before a decision, so it has no locked baseline.`
          : "This project went ahead without an approval, so it has no locked baseline."}
        {live && " Dates and budgets can change on the edit page and every change shows in the history."}
      </p>
    );
  }
  const current: Record<keyof Omit<BaselineBudget, "total">, number> = {
    material: p.budget.material, labour: p.budget.labour, other: p.budget.other, machine: p.budgetMachine, overhead: p.budgetOverhead,
    contractValue: p.contractValue,
  };
  const currentTotal = Math.round((current.material + current.labour + current.other + current.machine + current.overhead) * 100) / 100;
  const heads: { key: keyof Omit<BaselineBudget, "total">; label: string }[] = [
    { key: "material", label: "Material" }, { key: "labour", label: "Labour" }, { key: "machine", label: "Machine" },
    { key: "overhead", label: "Overhead" }, { key: "other", label: "Other" },
  ];
  return (
    <div className="space-y-3 text-sm">
      {planning && TONE[p.stage] && (
        <div className={`flex items-start gap-2 rounded-lg px-3 py-2 ring-1 ring-inset ${TONE[p.stage]}`} role="status">
          {p.stage === "PENDING_APPROVAL" ? <Hourglass className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            : p.stage === "REJECTED" ? <ThumbsDown className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              : <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />}
          <span>
            {p.stage === "DRAFT" && (approvalRequired
              ? "Draft — submit the project for approval before it can start."
              : "Draft — the project can start directly, or be submitted for approval to lock a baseline first.")}
            {p.stage === "PENDING_APPROVAL" && (
              <>Pending approval{p.submittedByName ? ` — submitted by ${p.submittedByName}` : ""}{p.submittedAt ? ` on ${fmtDateTime(p.submittedAt)}` : ""}.
                {canDecide ? " You can approve or reject it." : selfSubmitted ? " You submitted it, so another approver must decide." : " Waiting for a person with the Project approval right."}</>
            )}
            {p.stage === "REJECTED" && (
              <>Rejected{p.rejectedAt ? ` on ${fmtDateTime(p.rejectedAt)}` : ""}{p.rejectReason ? `: ${p.rejectReason}` : ""}. Change the plan and submit it again.</>
            )}
          </span>
        </div>
      )}
      {p.approvedAt && (
        <p className="flex items-center gap-2 text-emerald-800">
          <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Approved{p.approvedByName ? ` by ${p.approvedByName}` : ""} on {fmtDateTime(p.approvedAt)}{p.submittedByName ? ` · submitted by ${p.submittedByName}` : ""}</span>
        </p>
      )}
      {b ? (
        <div>
          <p className="mb-2 flex items-center gap-2 text-xs text-slate-500">
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            Baseline locked on {fmtDateTime(b.lockedAt)}. Budget and date changes need a reason and are kept in the history.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[22rem] text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-1.5 pr-3 font-medium">Plan</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Baseline</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Current</th>
                  <th className="py-1.5 text-right font-medium">Change</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                <tr>
                  <td className="py-1.5 pr-3 text-slate-700">Start</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{fmtDate(b.startDate)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{fmtDate(p.startDate)}</td>
                  <td className="py-1.5 text-right text-slate-400">—</td>
                </tr>
                <tr>
                  <td className="py-1.5 pr-3 text-slate-700">End</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{fmtDate(b.endDate)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">
                    {p.revisedEndDate ? <span className="font-semibold text-amber-800">{fmtDate(p.revisedEndDate)} (revised)</span> : fmtDate(p.endDate)}
                  </td>
                  <td className="py-1.5 text-right tabular-nums">{dayShift(b.endDate, p.revisedEndDate ?? p.endDate)}</td>
                </tr>
                {b.budget && heads.map((h) => (
                  <Row key={h.key} label={`${h.label} budget`} base={b.budget![h.key]} now={current[h.key]} />
                ))}
                {b.budget && <Row label="Total budget" base={b.budget.total} now={currentTotal} strong />}
                {b.budget && <Row label="Contract value" base={b.budget.contractValue} now={current.contractValue} />}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        planning && (
          <p className="flex items-center gap-2 text-xs text-slate-500">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            On approval the planned dates and budgets become the baseline.
          </p>
        )
      )}
    </div>
  );
}

function Row({ label, base, now, strong = false }: { label: string; base: number; now: number; strong?: boolean }) {
  const diff = Math.round((now - base) * 100) / 100;
  return (
    <tr className={strong ? "font-semibold" : undefined}>
      <td className="py-1.5 pr-3 text-slate-700">{label}</td>
      <td className="py-1.5 pr-3 text-right tabular-nums">{fmtMoney(base)}</td>
      <td className="py-1.5 pr-3 text-right tabular-nums">{fmtMoney(now)}</td>
      <td className={`py-1.5 text-right tabular-nums ${diff > 0 ? "text-rose-700" : diff < 0 ? "text-emerald-700" : "text-slate-400"}`}>
        {diff === 0 ? "—" : `${diff > 0 ? "+" : "−"}${fmtMoney(Math.abs(diff))}`}
      </td>
    </tr>
  );
}

/** "+5 days" / "−2 days" between two YYYY-MM-DD days ("—" when equal or unknown). */
function dayShift(from: string | null, to: string | null): string {
  if (!from || !to) return "—";
  const d = Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
  if (!Number.isFinite(d) || d === 0) return "—";
  return `${d > 0 ? "+" : "−"}${Math.abs(d)} day${Math.abs(d) === 1 ? "" : "s"}`;
}
