"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LockOpen, RotateCcw, Undo2 } from "lucide-react";
import { DocActions, type Action } from "@/components/DocActions";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";

type Dialog = null | "override-start" | "override-complete" | "undo" | "reopen";

/**
 * Status buttons of one jobcard operation (POST /api/jobcards/:id/operations/:opId/status).
 *
 * "Start", "Complete" and "Skip" keep their round-1 names and confirmations (e2e/flow.mjs clicks
 * them by exact name). Round 3 · B7 adds, without any new button named "Start" or "Complete":
 * - "Override & start" / "Override & complete" for an Admin / Manager when the sequence gate locks
 *   the operation (reason stored on the operation);
 * - "Undo start" back to not started (free while nothing is booked; Admin / Manager + reason after);
 * - "Reopen" a completed (→ in progress) or skipped (→ not started) operation: Admin / Manager + reason.
 */
export function OperationStatusActions({
  jobcardId, opId, opRef, status, showStart, showProgressActions, canSkip, locked, canOverride, canUndo, undoNeedsReason, canReopen,
}: {
  jobcardId: number;
  opId: number;
  /** "JC-26-00001/20": shown in the confirmations. */
  opRef: string;
  status: string;
  /** NOT_STARTED and the viewer may start it (no operator tasks, work order released). */
  showStart: boolean;
  /** IN_PROGRESS and the viewer may complete it (no operator tasks). */
  showProgressActions: boolean;
  canSkip: boolean;
  /** The sequence gate would refuse a start / completion now. */
  locked: boolean;
  canOverride: boolean;
  canUndo: boolean;
  /** Output is booked, so going back to not started needs a manager and a reason. */
  undoNeedsReason: boolean;
  canReopen: boolean;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [error, setError] = useState("");
  const endpoint = `/api/jobcards/${jobcardId}/operations/${opId}/status`;

  async function post(body: Record<string, unknown>) {
    const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not change the operation");
    setError("");
    router.refresh();
  }

  const actions: Action[] = [];
  if (status === "NOT_STARTED" && showStart && !locked) {
    actions.push({ label: "Start", endpoint, body: { status: "IN_PROGRESS" }, variant: "secondary" });
  }
  if (status === "IN_PROGRESS" && showProgressActions) {
    // A locked operation (sequence gate) can only be completed with a manager's override.
    if (!locked) actions.push({ label: "Complete", endpoint, body: { status: "COMPLETED" }, variant: "success", confirm: `Mark operation ${opRef} complete?` });
    if (canSkip) {
      actions.push({
        label: "Skip", endpoint, body: { status: "SKIPPED" }, variant: "danger",
        prompt: { key: "reason", message: "Reason for skipping this operation (required for audit)", required: true },
        confirm: "Skip this operation? A reason and manager approval are required.",
      });
    }
  }
  const showOverrideStart = status === "NOT_STARTED" && showStart && locked && canOverride;
  const showOverrideComplete = status === "IN_PROGRESS" && showProgressActions && locked && canOverride;
  const showUndo = status === "IN_PROGRESS" && canUndo && (!undoNeedsReason || canOverride);
  const showReopen = (status === "COMPLETED" || status === "SKIPPED") && canReopen;
  if (!actions.length && !showOverrideStart && !showOverrideComplete && !showUndo && !showReopen) return null;

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {actions.length > 0 && <DocActions actions={actions} />}
      {showOverrideStart && (
        <Button size="sm" variant="secondary" onClick={() => setDialog("override-start")} title="Start out of sequence (Admin / Manager)">
          <LockOpen className="mr-1 h-3.5 w-3.5" aria-hidden /> Override &amp; start
        </Button>
      )}
      {showOverrideComplete && (
        <Button size="sm" variant="secondary" onClick={() => setDialog("override-complete")} title="Complete out of sequence (Admin / Manager)">
          <LockOpen className="mr-1 h-3.5 w-3.5" aria-hidden /> Override &amp; complete
        </Button>
      )}
      {showUndo && (
        <Button
          size="sm"
          variant="ghost"
          title="Send the operation back to not started"
          onClick={() => {
            if (undoNeedsReason) { setDialog("undo"); return; }
            if (!window.confirm(`Send operation ${opRef} back to not started?`)) return;
            post({ status: "NOT_STARTED" }).catch((cause) => setError(cause instanceof Error ? cause.message : "Could not change the operation"));
          }}
        >
          <Undo2 className="mr-1 h-3.5 w-3.5" aria-hidden /> Undo start
        </Button>
      )}
      {showReopen && (
        <Button size="sm" variant="ghost" onClick={() => setDialog("reopen")} title="Reopen this operation (Admin / Manager)">
          <RotateCcw className="mr-1 h-3.5 w-3.5" aria-hidden /> Reopen
        </Button>
      )}
      {error && <span role="alert" className="text-xs text-rose-600">{error}</span>}

      <ReasonDialog
        open={dialog === "override-start" || dialog === "override-complete"}
        title={dialog === "override-complete" ? `Complete ${opRef} out of sequence` : `Start ${opRef} out of sequence`}
        message="Earlier operations are not finished (or their in-process inspection has not passed). The reason is stored on the operation and in the audit trail."
        label="Override reason"
        confirmLabel={dialog === "override-complete" ? "Override and complete" : "Override and start"}
        tone="primary"
        onConfirm={(reason) => post({ status: dialog === "override-complete" ? "COMPLETED" : "IN_PROGRESS", overrideReason: reason })}
        onClose={() => setDialog(null)}
      />
      <ReasonDialog
        open={dialog === "undo"}
        title={`Send ${opRef} back to not started`}
        message="Output is already booked on this operation. The entries and the start record stay; any sequence override is cleared."
        confirmLabel="Send back"
        onConfirm={(reason) => post({ status: "NOT_STARTED", reason })}
        onClose={() => setDialog(null)}
      />
      <ReasonDialog
        open={dialog === "reopen"}
        title={`Reopen ${opRef}`}
        message={status === "COMPLETED"
          ? "The operation goes back to in progress for rework. Refused once a later operation has started — reset that one first."
          : "The skipped operation goes back to not started. Refused once a later operation has started — reset that one first."}
        confirmLabel="Reopen"
        tone="primary"
        onConfirm={(reason) => post({ status: status === "COMPLETED" ? "IN_PROGRESS" : "NOT_STARTED", reason })}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
