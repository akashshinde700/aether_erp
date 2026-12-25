"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Ban, LoaderCircle, Pencil, RotateCcw, Scale, Undo2 } from "lucide-react";
import { Button, Field, Textarea } from "../ui";
import { fmtMoney } from "@/lib/format";
import { DIRECTION_META } from "@/lib/advances";
import { Modal, Note } from "./Modal";
import { AdjustDialog, type AdjustAdvance } from "./AdjustDialog";
import { RefundDialog, type RefundAdvance } from "./RefundDialog";
import { EditAdvanceDialog, type EditAdvance } from "./EditAdvanceDialog";
import { errorText, sendJson } from "./api";

export type ActionAdvance = AdjustAdvance & RefundAdvance & EditAdvance & {
  amount: number;
  paymentNumber: string | null;
  journalNumber: string | null;
};

type Open = "" | "adjust" | "refund" | "edit" | "cancel";

/** The action bar of an advance: only the actions its status allows (the API enforces the same rules). */
export function AdvanceActions({ advance, today, allowed }: {
  advance: ActionAdvance;
  today: string;
  allowed: { adjust: boolean; refund: boolean; edit: boolean; cancel: boolean };
}) {
  const [open, setOpen] = useState<Open>("");
  const meta = DIRECTION_META[advance.direction];
  const close = () => setOpen("");
  if (!allowed.adjust && !allowed.refund && !allowed.edit && !allowed.cancel) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {allowed.adjust && (
        <Button onClick={() => setOpen("adjust")}><Scale className="h-3.5 w-3.5" aria-hidden="true" /> Adjust against {meta.docPlural}</Button>
      )}
      {allowed.refund && (
        <Button variant="secondary" onClick={() => setOpen("refund")}>
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" /> {advance.direction === "RECEIVED" ? "Refund" : "Refund received"}
        </Button>
      )}
      {allowed.edit && (
        <Button variant="secondary" onClick={() => setOpen("edit")}><Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Edit</Button>
      )}
      {allowed.cancel && (
        <Button variant="danger" onClick={() => setOpen("cancel")}>
          <Ban className="h-3.5 w-3.5" aria-hidden="true" /> Cancel advance
        </Button>
      )}
      {open === "adjust" && <AdjustDialog advance={advance} today={today} onClose={close} />}
      {open === "refund" && <RefundDialog advance={advance} today={today} onClose={close} />}
      {open === "edit" && <EditAdvanceDialog advance={advance} onClose={close} />}
      {open === "cancel" && <CancelDialog advance={advance} onClose={close} />}
    </div>
  );
}

function CancelDialog({ advance, onClose }: { advance: ActionAdvance; onClose: () => void }) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState("");
  const missing = !reason.trim();

  async function submit() {
    setTouched(true);
    setError("");
    if (missing) return;
    setBusy(true);
    try {
      await sendJson(`/api/advances/${advance.id}/cancel`, { reason: reason.trim() });
      onClose();
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not cancel the advance"));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      busy={busy}
      onClose={onClose}
      title={`Cancel advance ${advance.number}?`}
      subtitle={`${advance.party} · ${fmtMoney(advance.amount)}`}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Keep the advance</Button>
          <Button variant="danger" onClick={submit} disabled={busy || (touched && missing)}>
            {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            Cancel advance
          </Button>
        </>
      )}
    >
      <div className="space-y-3">
        <Note tone="warn">
          This cannot be undone. The journal {advance.journalNumber ?? ""} is reversed today and the {advance.direction === "RECEIVED" ? "receipt" : "payment"} document{" "}
          {advance.paymentNumber ?? ""} is removed. Use it for an advance entered by mistake — money returned to the party is a refund instead.
        </Note>
        <Field label="Reason *">
          <Textarea value={reason} maxLength={500} rows={3} onChange={(e) => setReason(e.target.value)} aria-invalid={(touched && missing) || undefined} data-autofocus />
          {touched && missing && <span className="mt-1 block text-xs text-rose-600">Enter the reason for cancelling</span>}
        </Field>
        {error && <Note tone="error">{error}</Note>}
      </div>
    </Modal>
  );
}

/** Reverse one adjustment (reason required): the invoice / bill reopens and the adjustment journal is reversed. */
export function ReverseAdjustmentButton({ advanceId, adjustmentId, document, amount }: {
  advanceId: number; adjustmentId: number; document: string; amount: number;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState("");
  const missing = !reason.trim();

  async function submit() {
    setTouched(true);
    setError("");
    if (missing) return;
    setBusy(true);
    try {
      await sendJson(`/api/advances/${advanceId}/reverse-adjustment`, { adjustmentId, reason: reason.trim() });
      setOpen(false);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not reverse the adjustment"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => { setOpen(true); setReason(""); setTouched(false); setError(""); }}>
        <Undo2 className="h-3.5 w-3.5" aria-hidden="true" /> Reverse
      </Button>
      {open && (
        <Modal
          open
          busy={busy}
          onClose={() => setOpen(false)}
          title={`Reverse the adjustment against ${document}?`}
          subtitle={`${fmtMoney(amount)} goes back to the advance and ${document} is open again`}
          footer={(
            <>
              <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Keep it</Button>
              <Button variant="danger" onClick={submit} disabled={busy || (touched && missing)}>
                {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Reverse adjustment
              </Button>
            </>
          )}
        >
          <div className="space-y-3">
            <Field label="Reason *">
              <Textarea value={reason} maxLength={500} rows={3} onChange={(e) => setReason(e.target.value)} aria-invalid={(touched && missing) || undefined} data-autofocus />
              {touched && missing && <span className="mt-1 block text-xs text-rose-600">Enter the reason for reversing</span>}
            </Field>
            {error && <Note tone="error">{error}</Note>}
          </div>
        </Modal>
      )}
    </>
  );
}
