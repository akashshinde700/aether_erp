"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Pencil, RefreshCcw, Send, Undo2 } from "lucide-react";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";
import { fmtQty } from "@/lib/format";
import { TRANSFER_REASON_MAX, TRANSFER_REASON_MIN } from "../_meta";

/**
 * Edit / Post / Cancel buttons of a stock transfer. Post asks for confirmation (it writes the stock
 * movements); Cancel asks for a reason in a ReasonDialog. A posted transfer is cancelled by mirror
 * movements, which fails while the moved stock has already been used. The buttons follow the
 * server's flags; the API repeats every check.
 */
export function TransferActions({
  id, number, status, fromCode, toCode, totalQty, canEdit, canPost, canCancel,
}: {
  id: number;
  number: string;
  status: "DRAFT" | "POSTED" | "CANCELLED";
  fromCode: string;
  toCode: string;
  totalQty: number;
  canEdit: boolean;
  canPost: boolean;
  canCancel: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);

  async function send(action: "post" | "cancel", body: Record<string, unknown>) {
    const res = await fetch(`/api/stock-transfers/${id}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Action failed");
    router.replace(`/stock-transfers/${id}`);
    router.refresh();
  }

  async function post() {
    if (!window.confirm(`Post ${number}? ${fmtQty(totalQty)} units leave ${fromCode} and enter ${toCode}. Only a cancel (reversal) can undo it.`)) return;
    setBusy(true);
    setError("");
    try {
      await send("post", {});
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  }

  if (!canEdit && !canPost && !canCancel) return null;
  const posted = status === "POSTED";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {canEdit && (
        <Link href={`/stock-transfers/${id}/edit`}
          className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300">
          <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Edit
        </Link>
      )}
      {canCancel && (
        <Button variant="secondary" disabled={busy} onClick={() => setCancelOpen(true)}>
          <Undo2 className="h-3.5 w-3.5" aria-hidden="true" /> {posted ? "Cancel and reverse" : "Cancel draft"}
        </Button>
      )}
      {canPost && (
        <Button variant="primary" disabled={busy} onClick={() => void post()}>
          {busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Send className="h-3.5 w-3.5" aria-hidden="true" />}
          Post transfer
        </Button>
      )}
      {error && <span role="alert" className="max-w-md text-xs text-rose-600">{error}</span>}
      <ReasonDialog
        open={cancelOpen}
        title={`Cancel ${number}?`}
        label="Reason for cancelling"
        confirmLabel={posted ? "Cancel and reverse" : "Cancel draft"}
        minLength={TRANSFER_REASON_MIN}
        maxLength={TRANSFER_REASON_MAX}
        message={posted
          ? `This cannot be undone. Mirror movements put the stock back into ${fromCode} and take it out of ${toCode} (dated today, or the transfer date if later). It fails if the stock in ${toCode} has already been used.`
          : "This cannot be undone. The draft has not moved any stock, so nothing is reversed."}
        placeholder={posted ? "e.g. Sent to the wrong store; re-raised as a new transfer" : "e.g. Raised by mistake"}
        onConfirm={(reason) => send("cancel", { reason })}
        onClose={() => setCancelOpen(false)}
      />
    </div>
  );
}
