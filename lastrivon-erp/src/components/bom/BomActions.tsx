"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { CircleCheck, CircleX, Copy, GitBranch, Pencil, Power, PowerOff, Printer, RefreshCcw, Send, Undo2 } from "lucide-react";
import { Button } from "../ui";
import { ReasonDialog } from "../ReasonDialog";
import type { BomActionPerms } from "./types";

type Action = "activate" | "deactivate" | "copy" | "submit" | "approve" | "reject" | "revise";
type Json = Record<string, unknown>;

/**
 * Detail-page actions for a BOM: edit, copy (→ editor of the copy), activate / deactivate, print, and
 * the round-3 lifecycle — submit for approval, approve, send back / withdraw (with a reason), revise
 * (→ editor of the new draft revision). Without `perms` (older callers) only the legacy buttons show.
 */
export function BomActions({
  bomId, code, isActive, canWrite, perms, revision = 1, openRevision = null,
}: {
  bomId: number;
  code: string;
  isActive: boolean;
  canWrite: boolean;
  perms?: BomActionPerms;
  revision?: number;
  /** The draft / under-review revision of this BOM, when one exists. */
  openRevision?: { id: number; code: string } | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [reasonFor, setReasonFor] = useState<"reject" | "withdraw" | null>(null);
  const [approveClash, setApproveClash] = useState("");

  const p: BomActionPerms = perms ?? {
    canWrite, canEdit: canWrite, canSubmit: false, canApprove: false, canReject: false, canWithdraw: false,
    canRevise: false, canActivate: canWrite && !isActive, readOnlyReason: null,
  };

  async function post(action: Action, body: Json = {}): Promise<{ status: number; data: Json }> {
    const res = await fetch(`/api/boms/${bomId}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => ({}))) as Json;
    return { status: res.status, data };
  }

  async function call(action: Action, body: Json = {}): Promise<Json | null> {
    const { status, data } = await post(action, body);
    if (status === 409 && data.code === "ACTIVE_BOM_EXISTS" && action === "activate" && !body.replaceActive) {
      if (window.confirm(`${data.error}\n\nMake ${code} the active BOM?`)) return call(action, { replaceActive: true });
      return null;
    }
    if (status === 409 && data.code === "ACTIVE_BOM_EXISTS" && action === "approve") {
      setApproveClash(String(data.error ?? "Another BOM of this item is active."));
      return null;
    }
    if (status < 200 || status >= 300) throw new Error(String(data.error || "Action failed"));
    return data;
  }

  async function run(action: Action, body: Json = {}) {
    setError(""); setNote("");
    if (action === "deactivate" && !window.confirm(`Deactivate ${code}? It stays on record, but production and parent BOMs stop using it.`)) return;
    if (action === "copy") {
      const wanted = window.prompt("Code for the copy (leave blank for an automatic code):", "");
      if (wanted === null) return;
      body = { code: wanted.trim() };
    }
    if (action === "submit" && !window.confirm(`Submit ${code} for approval? It can't be edited while it is under review.`)) return;
    if (action === "approve" && !body.replaceActive && body.isActive === undefined
      && !window.confirm(`Approve ${code} r${revision}? Its material cost is frozen as the standard cost, and the BOM becomes usable for production.`)) return;
    if (action === "revise" && !window.confirm(`Start revision r${revision + 1} of ${code}? A draft copy opens for editing; ${code} stays in use until the revision is approved.`)) return;
    setBusy(action);
    try {
      const data = await call(action, body);
      if (!data) return;
      setApproveClash("");
      if (action === "copy" || action === "revise") {
        router.push(`/boms/${data.id}/edit`);
        return;
      }
      const usedIn = Array.isArray(data.usedIn) ? (data.usedIn as { code: string }[]) : [];
      if (action === "deactivate" && usedIn.length) {
        setNote(`Parent BOMs ${usedIn.map((u) => u.code).join(", ")} now treat this item as a purchased component.`);
      }
      if (action === "approve") {
        const superseded = data.superseded as { code: string } | null | undefined;
        setNote(`Approved${superseded ? ` — ${superseded.code} is now superseded` : ""}${data.isActive ? "" : " as an inactive alternate"}.`);
      }
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy("");
    }
  }

  async function sendBack(reason: string) {
    const { status, data } = await post("reject", { reason });
    if (status < 200 || status >= 300) throw new Error(String(data.error || "Action failed"));
    setNote(reasonFor === "withdraw" ? "Withdrawn from review — edit it and submit again." : "Sent back to the author.");
    router.refresh();
  }

  const spin = (a: Action, icon: ReactNode) => (busy === a ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : icon);

  return (
    <div className="flex flex-col items-end gap-1 print:hidden">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {p.canSubmit && (
          <Button disabled={!!busy} onClick={() => run("submit")} title="Send this BOM to an approver">
            {spin("submit", <Send className="h-3.5 w-3.5" />)} Submit for approval
          </Button>
        )}
        {p.canApprove && (
          <Button variant="success" disabled={!!busy} onClick={() => run("approve")}>
            {spin("approve", <CircleCheck className="h-3.5 w-3.5" />)} Approve
          </Button>
        )}
        {p.canReject && (
          <Button variant="danger" disabled={!!busy} onClick={() => setReasonFor("reject")}>
            <CircleX className="h-3.5 w-3.5" /> Send back
          </Button>
        )}
        {p.canWithdraw && !p.canReject && (
          <Button variant="secondary" disabled={!!busy} onClick={() => setReasonFor("withdraw")} title="Take your submission back to edit it">
            <Undo2 className="h-3.5 w-3.5" /> Withdraw
          </Button>
        )}
        {p.canRevise && (
          <Button variant="secondary" disabled={!!busy} onClick={() => run("revise")} title="Start a new draft revision of this approved BOM">
            {spin("revise", <GitBranch className="h-3.5 w-3.5" />)} Revise
          </Button>
        )}
        {openRevision && (
          <Link href={`/boms/${openRevision.id}`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <GitBranch className="h-3.5 w-3.5" /> Open revision {openRevision.code}
          </Link>
        )}
        {p.canEdit && (
          <Link href={`/boms/${bomId}/edit`} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">
            <Pencil className="h-3.5 w-3.5" /> Edit
          </Link>
        )}
        {p.canWrite && (
          <Button variant="secondary" disabled={!!busy} onClick={() => run("copy")} title="New BOM from this one (revision 1)">
            {spin("copy", <Copy className="h-3.5 w-3.5" />)} Copy
          </Button>
        )}
        {p.canWrite && isActive && (
          <Button variant="secondary" disabled={!!busy} onClick={() => run("deactivate")}>
            {spin("deactivate", <PowerOff className="h-3.5 w-3.5" />)} Deactivate
          </Button>
        )}
        {p.canActivate && !isActive && (
          <Button variant="success" disabled={!!busy} onClick={() => run("activate")}>
            {spin("activate", <Power className="h-3.5 w-3.5" />)} Activate
          </Button>
        )}
        <Button variant="ghost" onClick={() => window.print()} title="Print this BOM">
          <Printer className="h-3.5 w-3.5" /> Print
        </Button>
      </div>
      {approveClash && (
        <div className="mt-1 max-w-xl rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900" role="alert">
          <p>{approveClash}</p>
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="success" disabled={!!busy} onClick={() => run("approve", { replaceActive: true })}>Approve and make active</Button>
            <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => run("approve", { isActive: false })}>Approve as inactive alternate</Button>
            <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setApproveClash("")}>Cancel</Button>
          </div>
        </div>
      )}
      {error && <span className="text-xs text-rose-600">{error}</span>}
      {note && <span className="text-xs text-amber-700">{note}</span>}
      <ReasonDialog
        open={reasonFor !== null}
        title={reasonFor === "withdraw" ? `Withdraw ${code} from review` : `Send ${code} back to the author`}
        label={reasonFor === "withdraw" ? "Why are you withdrawing it?" : "What needs to change?"}
        confirmLabel={reasonFor === "withdraw" ? "Withdraw" : "Send back"}
        tone="danger"
        message={reasonFor === "withdraw"
          ? "The BOM goes back to you as Rejected; edit it and submit it again."
          : "The author sees this reason, edits the BOM and submits it again."}
        onConfirm={sendBack}
        onClose={() => setReasonFor(null)}
      />
    </div>
  );
}
