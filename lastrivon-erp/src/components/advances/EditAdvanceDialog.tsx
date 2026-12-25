"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircle } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "../ui";
import { fmtMoney } from "@/lib/format";
import { Modal, Note } from "./Modal";
import { errorText, getJson, sendJson } from "./api";

type Order = { id: number; kind: "SO" | "PO" | "PI"; number: string; status: string; total: number; advanced: number; salesOrderId: number | null };

export type EditAdvance = {
  id: number;
  number: string;
  direction: "RECEIVED" | "PAID";
  partyId: number;
  mode: string;
  reference: string;
  notes: string;
  salesOrder: { id: number; number: string } | null;
  proformaInvoice: { id: number; number: string } | null;
  purchaseOrder: { id: number; number: string } | null;
};

const KIND_LABEL = { SO: "Sales orders", PI: "Proforma invoices", PO: "Purchase orders" } as const;

/** Edit what does not touch the books: UTR / cheque reference, notes and the order the advance is tagged to. */
export function EditAdvanceDialog({ advance, onClose }: { advance: EditAdvance; onClose: () => void }) {
  const router = useRouter();
  const currentLink = advance.proformaInvoice ? `PI:${advance.proformaInvoice.id}`
    : advance.salesOrder ? `SO:${advance.salesOrder.id}`
      : advance.purchaseOrder ? `PO:${advance.purchaseOrder.id}` : "";
  const currentLabel = advance.proformaInvoice?.number ?? advance.salesOrder?.number ?? advance.purchaseOrder?.number ?? "";
  const [reference, setReference] = useState(advance.reference);
  const [notes, setNotes] = useState(advance.notes);
  const [link, setLink] = useState(currentLink);
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const ctrl = new AbortController();
    getJson<{ orders: Order[] }>(`/api/advances/party-context?direction=${advance.direction}&partyId=${advance.partyId}`, ctrl.signal)
      .then((d) => setOrders(d.orders))
      .catch((e: unknown) => {
        if ((e as { name?: string }).name !== "AbortError") setOrders([]);
      });
    return () => ctrl.abort();
  }, [advance.direction, advance.partyId]);

  const options = orders ?? [];
  const hasCurrent = !currentLink || options.some((o) => `${o.kind}:${o.id}` === currentLink);

  async function submit() {
    setError("");
    const body: Record<string, unknown> = {};
    if (reference.trim() !== advance.reference) body.reference = reference.trim();
    if (notes.trim() !== advance.notes) body.notes = notes.trim();
    if (link !== currentLink) {
      const [kind, raw] = link.split(":");
      const id = raw ? Number(raw) : null;
      if (advance.direction === "RECEIVED") {
        const picked = options.find((o) => `${o.kind}:${o.id}` === link);
        body.proformaInvoiceId = kind === "PI" ? id : null;
        body.salesOrderId = kind === "SO" ? id : kind === "PI" ? picked?.salesOrderId ?? null : null;
      } else {
        body.purchaseOrderId = kind === "PO" ? id : null;
      }
    }
    if (!Object.keys(body).length) {
      onClose();
      return;
    }
    if (advance.mode === "CHEQUE" && "reference" in body && !body.reference) {
      setError("A cheque advance needs the cheque number");
      return;
    }
    setBusy(true);
    try {
      await sendJson(`/api/advances/${advance.id}`, body, "PUT");
      onClose();
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not save the changes"));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      busy={busy}
      onClose={onClose}
      title={`Edit ${advance.number}`}
      subtitle="Amount, date, mode and party cannot change — cancel and record a new advance instead"
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Close</Button>
          <Button onClick={submit} disabled={busy}>
            {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            Save changes
          </Button>
        </>
      )}
    >
      <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate>
        <Field label={advance.mode === "CHEQUE" ? "Cheque number *" : "UTR / reference"}>
          <Input value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} data-autofocus />
        </Field>
        <Field label={advance.direction === "RECEIVED" ? "Against sales order / proforma" : "Against purchase order"}>
          <Select value={link} onChange={(e) => setLink(e.target.value)} disabled={!orders}>
            <option value="">{orders ? "Not linked" : "Loading…"}</option>
            {!hasCurrent && <option value={currentLink}>{currentLabel} (current)</option>}
            {(["SO", "PI", "PO"] as const).map((kind) => {
              const group = options.filter((o) => o.kind === kind);
              if (!group.length) return null;
              return (
                <optgroup key={kind} label={KIND_LABEL[kind]}>
                  {group.map((o) => (
                    <option key={`${o.kind}:${o.id}`} value={`${o.kind}:${o.id}`}>
                      {o.number} · {fmtMoney(o.total)}{o.advanced > 0 ? ` · ${fmtMoney(o.advanced)} advanced` : ""}
                    </option>
                  ))}
                </optgroup>
              );
            })}
          </Select>
        </Field>
        <Field label="Notes">
          <Textarea value={notes} maxLength={1000} rows={3} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
      </form>
      <div className="mt-3 space-y-2">
        <Note>A new reference is copied to the receipt / payment document and to the invoice receipts it settled, so statements stay matched.</Note>
        {error && <Note tone="error">{error}</Note>}
      </div>
    </Modal>
  );
}
