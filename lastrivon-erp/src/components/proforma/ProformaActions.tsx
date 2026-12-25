"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Ban, BadgeCheck, Copy, FileCheck2, LoaderCircle, Pencil, Printer, Send, Trash2, TriangleAlert, X } from "lucide-react";
import { Button, Field, Input, Textarea } from "@/components/ui";
import { CANCEL_REASON_MIN, type ProformaAction } from "./meta";

type Props = {
  id: number;
  number: string;
  /** Actions the status machine allows right now (proformaView().actions). */
  allowed: ProformaAction[];
  canWrite: boolean;
  /** proforma write + invoice write. */
  canConvert: boolean;
  proformaDate: string;
  today: string;
  total: string;
  /** Re-conversion after the linked tax invoice was deleted or cancelled. */
  reconvert?: boolean;
};

const linkCls = "inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50";

/** Status actions of a proforma: send, accept, convert, cancel, delete, plus edit / print / copy links. */
export function ProformaActions({ id, number, allowed, canWrite, canConvert, proformaDate, today, total, reconvert }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<"" | "convert" | "cancel">("");
  const [reason, setReason] = useState("");
  const [invoiceDate, setInvoiceDate] = useState(today >= proformaDate ? today : proformaDate);
  const [dueDate, setDueDate] = useState("");
  const can = (a: ProformaAction) => allowed.includes(a);

  async function post(action: string, body: Record<string, unknown> = {}, method: "POST" | "DELETE" = "POST") {
    setBusy(action);
    setError("");
    try {
      const url = method === "DELETE" ? `/api/proforma-invoices/${id}` : `/api/proforma-invoices/${id}/${action}`;
      const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: method === "DELETE" ? undefined : JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Action failed");
      return data as Record<string, unknown>;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
      return null;
    } finally {
      setBusy("");
    }
  }

  async function simple(action: "send" | "accept", question: string) {
    if (!window.confirm(question)) return;
    if (await post(action)) router.refresh();
  }

  async function convert() {
    const data = await post("convert", { date: invoiceDate, dueDate: dueDate || undefined });
    if (!data) return;
    setDialog("");
    router.push(`/invoices/${Number(data.invoiceId)}`);
    router.refresh();
  }

  async function cancel() {
    if (reason.trim().length < CANCEL_REASON_MIN) { setError(`Give a reason (at least ${CANCEL_REASON_MIN} characters)`); return; }
    if (await post("cancel", { reason: reason.trim() })) { setDialog(""); setReason(""); router.refresh(); }
  }

  async function remove() {
    if (!window.confirm(`Delete draft ${number}? This cannot be undone.`)) return;
    if (await post("delete", {}, "DELETE")) { router.push("/proforma-invoices"); router.refresh(); }
  }

  const spin = (key: string, icon: React.ReactNode) => (busy === key ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : icon);

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Link href={`/proforma-invoices/${id}/print`} className={linkCls}><Printer className="h-4 w-4" aria-hidden="true" /> Print</Link>
        {canWrite && <Link href={`/proforma-invoices/new?copyFrom=${id}`} className={linkCls}><Copy className="h-4 w-4" aria-hidden="true" /> Copy</Link>}
        {canWrite && can("edit") && <Link href={`/proforma-invoices/${id}/edit`} className={linkCls}><Pencil className="h-4 w-4" aria-hidden="true" /> Edit</Link>}
        {canWrite && can("delete") && (
          <Button variant="ghost" onClick={() => void remove()} disabled={busy !== ""}>{spin("delete", <Trash2 className="h-4 w-4" aria-hidden="true" />)} Delete</Button>
        )}
        {canWrite && can("cancel") && (
          <Button variant="secondary" onClick={() => { setError(""); setDialog("cancel"); }} disabled={busy !== ""}><Ban className="h-4 w-4" aria-hidden="true" /> Cancel proforma</Button>
        )}
        {canWrite && can("send") && (
          <Button onClick={() => void simple("send", `Mark ${number} as sent to the customer?`)} disabled={busy !== ""}>{spin("send", <Send className="h-4 w-4" aria-hidden="true" />)} Mark as sent</Button>
        )}
        {canWrite && can("accept") && (
          <Button variant="success" onClick={() => void simple("accept", `Record that the customer accepted ${number}? Its lines and prices are then frozen.`)} disabled={busy !== ""}>
            {spin("accept", <BadgeCheck className="h-4 w-4" aria-hidden="true" />)} Record acceptance
          </Button>
        )}
        {can("convert") && canConvert && (
          <Button onClick={() => { setError(""); setDialog("convert"); }} disabled={busy !== ""}><FileCheck2 className="h-4 w-4" aria-hidden="true" /> {reconvert ? "Convert again" : "Convert to tax invoice"}</Button>
        )}
      </div>
      {error && !dialog && (
        <p role="alert" className="flex items-center gap-1.5 text-xs font-medium text-rose-600"><TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" /> {error}</p>
      )}

      {dialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-labelledby="pi-dialog-title"
          onKeyDown={(e) => { if (e.key === "Escape" && !busy) setDialog(""); }}>
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl ring-1 ring-slate-200">
            <div className="flex items-start justify-between gap-3">
              <h2 id="pi-dialog-title" className="text-base font-semibold text-slate-900">
                {dialog === "convert" ? `Convert ${number} into a tax invoice` : `Cancel ${number}`}
              </h2>
              <button type="button" onClick={() => setDialog("")} disabled={busy !== ""} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
                <X className="h-4 w-4" aria-hidden="true" /><span className="sr-only">Close</span>
              </button>
            </div>
            {dialog === "convert" ? (
              <div className="mt-3 space-y-3 text-sm text-slate-600">
                <p>A <b>draft</b> tax invoice is created with the same customer, lines, GST and total ({total}). Review it and issue it from the invoice page; nothing is posted until then.</p>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Invoice date">
                    <Input type="date" value={invoiceDate} min={proformaDate} onChange={(e) => setInvoiceDate(e.target.value)} autoFocus />
                  </Field>
                  <Field label="Due date" hint="Blank = customer credit days">
                    <Input type="date" value={dueDate} min={invoiceDate || undefined} onChange={(e) => setDueDate(e.target.value)} />
                  </Field>
                </div>
              </div>
            ) : (
              <div className="mt-3 space-y-2 text-sm text-slate-600">
                <p>The proforma is kept for the record and can no longer be sent, accepted or converted.</p>
                <Field label="Reason">
                  <Textarea rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Customer placed the order on another supplier" autoFocus />
                </Field>
              </div>
            )}
            {error && <p role="alert" className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setDialog("")} disabled={busy !== ""}>Back</Button>
              {dialog === "convert" ? (
                <Button onClick={() => void convert()} disabled={busy !== "" || !invoiceDate}>{spin("convert", <FileCheck2 className="h-4 w-4" aria-hidden="true" />)} Create draft invoice</Button>
              ) : (
                <Button variant="danger" onClick={() => void cancel()} disabled={busy !== ""}>{spin("cancel", <Ban className="h-4 w-4" aria-hidden="true" />)} Cancel proforma</Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
