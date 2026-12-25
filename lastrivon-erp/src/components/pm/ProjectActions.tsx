"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { BadgeCheck, CircleCheckBig, CirclePause, CirclePlay, CircleX, Lock, Pencil, Play, RotateCcw, Send, ThumbsDown } from "lucide-react";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";
import { PROJECT_ACTIONS, PROJECT_REASON_MIN, type ProjectAction } from "@/lib/pm";
import { ConfirmDialog } from "./Modal";
import { errorText, sendJson } from "./api";

const ICON: Record<ProjectAction, React.ReactNode> = {
  start: <Play className="h-4 w-4" aria-hidden="true" />,
  hold: <CirclePause className="h-4 w-4" aria-hidden="true" />,
  resume: <CirclePlay className="h-4 w-4" aria-hidden="true" />,
  complete: <CircleCheckBig className="h-4 w-4" aria-hidden="true" />,
  cancel: <CircleX className="h-4 w-4" aria-hidden="true" />,
  reopen: <RotateCcw className="h-4 w-4" aria-hidden="true" />,
  submit: <Send className="h-4 w-4" aria-hidden="true" />,
  approve: <BadgeCheck className="h-4 w-4" aria-hidden="true" />,
  reject: <ThumbsDown className="h-4 w-4" aria-hidden="true" />,
  close: <Lock className="h-4 w-4" aria-hidden="true" />,
};

const VARIANT: Partial<Record<ProjectAction, "primary" | "secondary" | "success" | "ghost" | "danger">> = {
  start: "primary", resume: "primary", submit: "primary", approve: "success", complete: "success", cancel: "ghost", reject: "secondary",
};

function copy(action: Exclude<ProjectAction, "reject">, code: string) {
  switch (action) {
    case "start": return { title: `Start ${code}?`, message: "The project becomes active. If it has no start date, today is used.", tone: "primary" as const };
    case "hold": return { title: `Put ${code} on hold?`, message: "Work pauses; the team can still book hours already worked. The reason is kept in the project notes.", tone: "primary" as const };
    case "resume": return { title: `Resume ${code}?`, message: "The project continues where it was put on hold.", tone: "primary" as const };
    case "complete": return {
      title: `Complete ${code}?`,
      message: "Every check on the closure checklist that is marked required must pass: tasks done, work orders closed, no hours waiting for approval (and, for an approved project, quality, dispatch and billing). Remaining phases are closed and no more hours can be booked.",
      tone: "success" as const,
    };
    case "cancel": return {
      title: `Cancel ${code}?`,
      message: "Open tasks are cancelled, open work orders of the project are cancelled with their material requirements, and stock reserved for the project is released. A project with finished operations can't be cancelled. This can't be undone.",
      tone: "danger" as const,
    };
    case "reopen": return { title: `Reopen ${code}?`, message: "The project becomes active again so its plan, team and hours can change.", tone: "primary" as const };
    case "submit": return {
      title: `Submit ${code} for approval?`,
      message: "Approvers are notified. Once approved, the planned dates and budgets become the baseline: later changes need a reason and dates move through a revised end date.",
      tone: "primary" as const,
    };
    case "approve": return {
      title: `Approve ${code}?`,
      message: "The planned dates and budgets are locked as the baseline. The project can then be started.",
      tone: "success" as const,
    };
    case "close": return {
      title: `Close ${code}?`,
      message: "Closing is final: the project can no longer be reopened or changed. The closure checklist is checked again first.",
      tone: "danger" as const,
    };
  }
}

/**
 * The lifecycle actions the viewer may run on the project (computed on the server from its stage,
 * the viewer's role and the APPROVE_PROJECT grant), each behind a confirmation; reject asks for a
 * reason. `canEdit` shows the Edit link.
 */
export function ProjectActions({ id, code, actions, canEdit }: { id: number; code: string; actions: ProjectAction[]; canEdit: boolean }) {
  const router = useRouter();
  const [action, setAction] = useState<ProjectAction | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(a: ProjectAction, text: string) {
    await sendJson(`/api/pm-projects/${id}/${a}`, { reason: text.trim() });
    router.refresh();
  }

  async function run() {
    if (!action) return;
    setBusy(true);
    setError(null);
    try {
      await send(action, reason);
      setAction(null);
      setReason("");
    } catch (e) {
      setError(errorText(e, "The action failed"));
    } finally {
      setBusy(false);
    }
  }

  if (!actions.length && !canEdit) return null;
  const c = action && action !== "reject" ? copy(action, code) : null;
  const reasonBox = action === "cancel" || action === "hold" || action === "close";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {canEdit && (
        <Link href={`/pm/projects/${id}/edit`}
          className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
          <Pencil className="h-4 w-4" aria-hidden="true" /> Edit
        </Link>
      )}
      {actions.map((a) => (
        <Button key={a} variant={VARIANT[a] ?? "secondary"} onClick={() => { setAction(a); setReason(""); setError(null); }}>
          {ICON[a]} {PROJECT_ACTIONS[a].label}
        </Button>
      ))}
      {c && action && action !== "reject" && (
        <ConfirmDialog open title={c.title} message={c.message} confirmLabel={PROJECT_ACTIONS[action].label} tone={c.tone}
          reason={reasonBox ? {
            label: action === "cancel" ? "Reason for cancelling" : action === "close" ? "Closing note" : "Reason",
            required: action === "cancel", minLength: PROJECT_REASON_MIN.cancel,
            value: reason, onChange: setReason,
            placeholder: action === "cancel" ? "e.g. Customer withdrew the order" : action === "close" ? "e.g. Handed over and fully invoiced" : "e.g. Waiting for customer drawings",
          } : undefined}
          busy={busy} error={error} onConfirm={run} onClose={() => { if (!busy) setAction(null); }} />
      )}
      <ReasonDialog
        open={action === "reject"}
        title={`Reject ${code}?`}
        message="The project goes back to its manager, who can change it and submit it again."
        label="Reason for rejecting"
        confirmLabel="Reject"
        minLength={PROJECT_REASON_MIN.reject}
        placeholder="e.g. Machining budget looks too low for the routing"
        onConfirm={async (text) => { await send("reject", text); }}
        onClose={() => setAction(null)}
      />
    </div>
  );
}
