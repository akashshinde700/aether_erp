"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { XCircle } from "lucide-react";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";

/**
 * "Reject…" for a purchase order waiting for approval. The reason is required (3+ characters, the
 * server answers 422 without one: REJECT_REASON_REQUIRED) and is shown on the order afterwards.
 */
export function PoRejectButton({ poId, number }: { poId: number; number: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);

  async function reject(reason: string) {
    const res = await fetch(`/api/purchase-orders/${poId}/reject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "The purchase order could not be rejected");
    router.refresh();
  }

  return (
    <>
      <Button size="sm" variant="danger" onClick={() => setOpen(true)} title="Reject this purchase order with a reason">
        <XCircle className="h-3.5 w-3.5" aria-hidden="true" /> Reject…
      </Button>
      <ReasonDialog
        open={open}
        title={`Reject ${number}`}
        label="Reason for rejecting"
        message="The order goes back to the buyer as rejected. The reason is shown on the order."
        placeholder="e.g. Rate above the agreed contract price"
        confirmLabel="Reject PO"
        tone="danger"
        onConfirm={reject}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
