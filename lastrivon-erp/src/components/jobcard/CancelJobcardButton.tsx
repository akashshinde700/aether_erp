"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Ban } from "lucide-react";
import { Button } from "../ui";
import { ReasonDialog } from "../ReasonDialog";

/**
 * Round 3 · B6: cancel a jobcard with a mandatory reason. Cancelling is final: the material
 * requirement is cancelled and the jobcard's stock reservations are freed. The server refuses
 * while any operation is completed or a live issue slip / production batch exists; `blocker`
 * shows that reason up front and disables the button.
 */
export function CancelJobcardButton({ jobcardId, number, blocker }: {
  jobcardId: number;
  number: string;
  blocker: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);

  async function cancel(reason: string) {
    const res = await fetch(`/api/jobcards/${jobcardId}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "CANCELLED", cancelReason: reason }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new Error(data.error || "Could not cancel the jobcard");
    router.refresh();
  }

  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)} disabled={!!blocker}
        title={blocker ?? "Cancel this jobcard (a reason is required)"}>
        <Ban className="h-3.5 w-3.5" />Cancel jobcard
      </Button>
      <ReasonDialog open={open} title={`Cancel jobcard ${number}`} label="Reason (required)"
        confirmLabel="Cancel jobcard" tone="danger" minLength={3} maxLength={500}
        message="Cancelling is final: the material requirement is cancelled and reserved stock is freed. Create a new jobcard if the work comes back."
        placeholder="e.g. Customer withdrew the order"
        onConfirm={cancel} onClose={() => setOpen(false)} />
    </>
  );
}
