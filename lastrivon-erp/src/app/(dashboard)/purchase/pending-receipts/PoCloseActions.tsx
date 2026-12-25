"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Ban, Scissors } from "lucide-react";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";

type Mode = "short-close" | "cancel";

/**
 * "Short-close…" (receipts exist, the balance is not coming) and "Cancel PO…" (nothing received)
 * for one purchase order. Both ask for a reason and POST /api/purchase-orders/:id/{short-close|cancel};
 * the server re-checks the status, the GRNs and the APPROVE_PO grant.
 */
export function PoCloseActions({ poId, number, canShortClose, canCancel, openQty }: {
  poId: number;
  number: string;
  canShortClose: boolean;
  canCancel: boolean;
  /** Quantity still open on the PO (shown in the short-close message). */
  openQty: string;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode | null>(null);
  const [notice, setNotice] = useState("");
  if (!canShortClose && !canCancel) return null;

  async function run(reason: string) {
    if (!mode) return;
    const res = await fetch(`/api/purchase-orders/${poId}/${mode}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "The action failed");
    const reopened = Array.isArray(data.reopened) ? data.reopened.map((r: { number: string }) => r.number) : [];
    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    setNotice([
      mode === "cancel" ? `${number} cancelled.` : `${number} short-closed.`,
      reopened.length ? `Re-opened for ordering: ${reopened.join(", ")}.` : "",
      ...warnings,
    ].filter(Boolean).join(" "));
    router.refresh();
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {canShortClose && (
        <Button size="sm" variant="secondary" onClick={() => setMode("short-close")} title="Close the balance that will not be delivered">
          <Scissors className="h-3.5 w-3.5" aria-hidden="true" /> Short-close…
        </Button>
      )}
      {canCancel && (
        <Button size="sm" variant="danger" onClick={() => setMode("cancel")} title="Cancel this purchase order (nothing received)">
          <Ban className="h-3.5 w-3.5" aria-hidden="true" /> Cancel PO…
        </Button>
      )}
      {notice && <span role="status" className="text-xs text-emerald-700">{notice}</span>}
      <ReasonDialog
        open={mode !== null}
        title={mode === "cancel" ? `Cancel ${number}` : `Short-close ${number}`}
        message={mode === "cancel"
          ? "The order is cancelled and its quantity goes back to the linked requisitions. This cannot be undone."
          : `The open quantity (${openQty}) is closed and released on the linked requisitions. Receipts already made stay. This cannot be undone.`}
        confirmLabel={mode === "cancel" ? "Cancel PO" : "Short-close"}
        tone="danger"
        onConfirm={run}
        onClose={() => setMode(null)}
      />
    </div>
  );
}
