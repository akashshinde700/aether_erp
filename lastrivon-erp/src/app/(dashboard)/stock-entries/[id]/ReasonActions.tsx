"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";

type Kind = "reject" | "cancel";

/**
 * Reject (approver) and Cancel (creator / manager / approver) buttons of a stock entry. Both ask for
 * a reason in a ReasonDialog and POST it to /api/stock-entries/:id/<action>.
 */
export function StockEntryReasonActions({
  id, number, canReject, canCancel, posted,
}: {
  id: number;
  number: string;
  canReject: boolean;
  canCancel: boolean;
  /** Cancelling a posted entry reverses its stock movements and journal. */
  posted: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState<Kind | null>(null);

  async function send(kind: Kind, reason: string) {
    const res = await fetch(`/api/stock-entries/${id}/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Action failed");
    router.refresh();
  }

  if (!canReject && !canCancel) return null;
  return (
    <>
      {canReject && <Button variant="danger" onClick={() => setOpen("reject")}>Reject</Button>}
      {canCancel && <Button variant="secondary" onClick={() => setOpen("cancel")}>Cancel entry</Button>}
      <ReasonDialog
        open={open === "reject"}
        title={`Reject ${number}?`}
        label="Reason for rejecting"
        confirmLabel="Reject"
        message="The creator is told why. A rejected adjustment cannot be posted; they create a new one."
        placeholder="e.g. Count sheet not attached; recount bay 3"
        onConfirm={(reason) => send("reject", reason)}
        onClose={() => setOpen(null)}
      />
      <ReasonDialog
        open={open === "cancel"}
        title={`Cancel ${number}?`}
        label="Reason for cancelling"
        confirmLabel="Cancel entry"
        message={posted
          ? "This cannot be undone. The stock movements are reversed in the ledger and a reversal journal is posted; it fails if the stock has already been used."
          : "This cannot be undone. The entry has not touched stock, so nothing is reversed."}
        placeholder={posted ? "e.g. Wrong warehouse; re-entered as a new adjustment" : "e.g. Raised by mistake"}
        onConfirm={(reason) => send("cancel", reason)}
        onClose={() => setOpen(null)}
      />
    </>
  );
}
