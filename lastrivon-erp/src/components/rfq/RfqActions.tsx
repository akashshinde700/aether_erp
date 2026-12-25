"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Archive, Ban, FilePlus2, Pencil, Printer, RefreshCcw, Scale, Send, ShoppingCart, Trash2 } from "lucide-react";
import { Button } from "@/components/ui";
import { rfqAllows } from "@/lib/rfq";
import { callApi, ConfirmButton, ErrorNote, ReasonButton } from "./dialogs";

const linkCls = "inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50";
const primaryLinkCls = "inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700";

/** Status-driven action bar of the RFQ detail page: only the actions the status allows are shown. */
export function RfqActions({
  rfq, canWrite, canPurchase,
}: {
  rfq: {
    id: number;
    number: string;
    status: string;
    lines: number;
    activeSuppliers: number;
    unsentSuppliers: number;
    invitedSuppliers: number;
    quotes: number;
    pendingPos: number;
    livePos: string[];
    dueDate: string | null;
    duePassed: boolean;
  };
  canWrite: boolean;
  canPurchase: boolean;
}) {
  const { id, status } = rfq;
  const sendReady = rfq.lines > 0 && rfq.activeSuppliers > 0 && Boolean(rfq.dueDate) && !rfq.duePassed;
  const sendBlocker = rfq.lines === 0 ? "Add at least one line first."
    : rfq.activeSuppliers === 0 ? "Invite at least one supplier first."
      : !rfq.dueDate ? "Set the quotation due date first (Edit)."
        : rfq.duePassed ? "The due date has passed — extend it first (Edit)." : "";

  return (
    <div className="flex flex-wrap items-center gap-2">
      {canWrite && rfqAllows(status, "edit") && (
        <Link href={`/rfqs/${id}/edit`} className={linkCls}><Pencil className="h-4 w-4" />{status === "DRAFT" ? "Edit" : "Edit due date / terms"}</Link>
      )}
      {canWrite && status === "DRAFT" && (
        sendReady ? (
          <ConfirmButton label="Mark as sent" icon={<Send className="h-4 w-4" />} variant="primary" endpoint={`/api/rfqs/${id}/send`}
            title="Send the RFQ to suppliers" confirmLabel="Mark as sent"
            message={<p>Print or email the RFQ letter to each of the <b>{rfq.activeSuppliers}</b> supplier(s), then mark it as sent. Lines and suppliers are locked after this (you can still invite more suppliers).</p>} />
        ) : <Button variant="primary" disabled title={sendBlocker}><Send className="h-4 w-4" />Mark as sent</Button>
      )}
      {canWrite && (status === "SENT" || status === "QUOTED") && rfq.unsentSuppliers > 0 && sendReady && (
        <ConfirmButton label={`Send to ${rfq.unsentSuppliers} new supplier${rfq.unsentSuppliers === 1 ? "" : "s"}`} icon={<Send className="h-4 w-4" />}
          endpoint={`/api/rfqs/${id}/send`} confirmLabel="Mark as sent"
          message={<p>Mark the RFQ as sent to the supplier(s) invited after it first went out.</p>} />
      )}
      {canWrite && (status === "SENT" || status === "QUOTED") && rfq.unsentSuppliers === 0 && rfq.invitedSuppliers > 0 && sendReady && (
        <ConfirmButton label="Send reminder" icon={<RefreshCcw className="h-4 w-4" />} endpoint={`/api/rfqs/${id}/send`} body={{ resend: true }}
          confirmLabel="Mark as re-sent" message={<p>Record that the RFQ was sent again to the {rfq.invitedSuppliers} supplier(s) who have not answered yet.</p>} />
      )}
      {canWrite && rfqAllows(status, "quote") && (
        <Link href={`/rfqs/${id}/quotes/new`} className={status === "SENT" ? primaryLinkCls : linkCls}><FilePlus2 className="h-4 w-4" />Record quote</Link>
      )}
      {rfq.quotes > 0 && (
        <Link href={`/rfqs/${id}/compare`} className={status === "QUOTED" ? primaryLinkCls : linkCls}><Scale className="h-4 w-4" />{status === "QUOTED" && canPurchase ? "Compare & award" : "Comparison"}</Link>
      )}
      {canPurchase && status === "AWARDED" && rfq.pendingPos > 0 && <CreatePosButton id={id} pending={rfq.pendingPos} />}
      {canWrite && status === "AWARDED" && rfq.pendingPos === 0 && (
        <ConfirmButton label="Close RFQ" icon={<Archive className="h-4 w-4" />} endpoint={`/api/rfqs/${id}/close`} confirmLabel="Close"
          message={<p>Close {rfq.number}? Every awarded supplier has a purchase order; the RFQ becomes read-only.</p>} />
      )}
      <a href={`/rfqs/${id}/print`} target="_blank" rel="noreferrer" className={linkCls}><Printer className="h-4 w-4" />Print RFQ</a>
      {rfq.quotes > 0 && (
        <a href={`/rfqs/${id}/print?view=comparison`} target="_blank" rel="noreferrer" className={linkCls}><Printer className="h-4 w-4" />Comparative statement</a>
      )}
      {canWrite && rfqAllows(status, "cancel") && rfq.livePos.length === 0 && (
        <ReasonButton label="Cancel RFQ" icon={<Ban className="h-4 w-4" />} variant="ghost" danger confirmLabel="Cancel RFQ" endpoint={`/api/rfqs/${id}/cancel`}
          title={`Cancel ${rfq.number}`} placeholder="e.g. requirement dropped, prices too high — re-tender next month"
          message={<p>Cancelling stops this RFQ for good; quotes stay on record.</p>} />
      )}
      {canWrite && status === "DRAFT" && (
        <ConfirmButton label="Delete" icon={<Trash2 className="h-4 w-4" />} variant="ghost" danger method="DELETE" endpoint={`/api/rfqs/${id}`}
          confirmLabel="Delete draft" redirectTo="/rfqs" message={<p>Delete draft {rfq.number}? This cannot be undone.</p>} />
      )}
    </div>
  );
}

function CreatePosButton({ id, pending }: { id: number; pending: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <span className="inline-flex flex-col gap-1">
      <Button variant="success" disabled={busy} onClick={async () => {
        setBusy(true);
        setError("");
        const res = await callApi(`/api/rfqs/${id}/create-pos`, "POST", {});
        setBusy(false);
        if (!res.ok) { setError(res.data?.error || "Could not create the purchase orders"); return; }
        const failed = (res.data?.failed ?? []) as { partyName: string; error: string }[];
        if (failed.length) setError(failed.map((f) => `${f.partyName}: ${f.error}`).join(" · "));
        router.refresh();
      }}>
        {busy ? <RefreshCcw className="h-4 w-4 animate-spin" /> : <ShoppingCart className="h-4 w-4" />}
        Create purchase orders ({pending})
      </Button>
      {error && <ErrorNote>{error}</ErrorNote>}
    </span>
  );
}
