"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Ban, CircleCheck, Info, LoaderCircle, Pause, Pencil, Play, Printer, Receipt, RotateCcw, Star, TriangleAlert, UserPlus, X,
} from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { fmtMoney } from "@/lib/format";
import type { ActionAvailability, CallActionKey } from "./meta";
import { callApi, errorText } from "./api";
import type { EngineerOption } from "./ServiceCallForm";

type Billing = {
  labour: number; spares: number; total: number; hours: number; visits: number; unissued: number; unpriced: number;
  labourDescription: string;
  lines: { key: string; label: string; qty: number; rate: number; amount: number; gstRate: number }[];
};

type Props = {
  call: {
    id: number; number: string; status: string; callTypeLabel: string; partyName: string; contactName: string | null;
    assignedToId: number | null; assignedToName: string | null; isChargeable: boolean; serviceCharge: number;
    rootCauseRequired: boolean; openedLocal: string;
  };
  actions: Record<CallActionKey, ActionAvailability>;
  engineers: EngineerOption[];
  billing: Billing;
  serviceItems: { id: number; code: string; name: string; gstRate: number; sac: string | null; rate: number }[];
  today: string;
  nowLocal: string;
  canWrite: boolean;
};

type DialogKey = "" | "assign" | "hold" | "resolve" | "close" | "reopen" | "cancel" | "bill";

const linkCls = "inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50";

export function StarInput({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  return (
    <div className="flex items-center gap-1" role="radiogroup" aria-label="Customer rating">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n} type="button" role="radio" aria-checked={value === n} aria-label={`${n} star${n === 1 ? "" : "s"}`}
          onClick={() => onChange(value === n ? 0 : n)}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); onChange(Math.min(5, value + 1)); }
            if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); onChange(Math.max(0, value - 1)); }
          }}
          className="rounded p-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <Star className={`h-6 w-6 ${n <= value ? "fill-amber-400 text-amber-400" : "text-slate-300"}`} aria-hidden="true" />
        </button>
      ))}
      <span className="ml-2 text-xs text-slate-500">{value ? `${value} / 5` : "Not rated"}</span>
    </div>
  );
}

export function Dialog({ title, children, onClose, busy, error, footer, wide }: {
  title: string; children: ReactNode; onClose: () => void; busy: boolean; error: string; footer: ReactNode; wide?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const first = box.current?.querySelector<HTMLElement>("[data-autofocus], textarea, input:not([type=hidden]), select");
    first?.focus();
  }, []);
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 p-0 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label={title}
      onKeyDown={(e) => { if (e.key === "Escape" && !busy) { e.stopPropagation(); onClose(); } }}
    >
      <div ref={box} className={`max-h-[92vh] w-full overflow-y-auto rounded-t-xl bg-white p-5 shadow-xl ring-1 ring-slate-200 sm:rounded-xl ${wide ? "sm:max-w-2xl" : "sm:max-w-md"}`}>
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-900">{title}</h2>
          <button type="button" onClick={onClose} disabled={busy} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
            <X className="h-4 w-4" aria-hidden="true" /><span className="sr-only">Close</span>
          </button>
        </div>
        <div className="mt-3 space-y-3 text-sm text-slate-600">{children}</div>
        {error && <p role="alert" className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 ring-1 ring-rose-200">{error}</p>}
        <div className="mt-4 flex flex-wrap justify-end gap-2">{footer}</div>
      </div>
    </div>
  );
}

/** Status actions of a service call, each in its own small dialog; only the steps the server allows are offered. */
export function CallActions({ call, actions, engineers, billing, serviceItems, today, nowLocal, canWrite }: Props) {
  const router = useRouter();
  const [dialog, setDialog] = useState<DialogKey>("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [engineerId, setEngineerId] = useState(call.assignedToId ? String(call.assignedToId) : "");
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  const [resolution, setResolution] = useState("");
  const [rootCause, setRootCause] = useState("");
  const [resolvedAt, setResolvedAt] = useState(nowLocal);
  const [charge, setCharge] = useState(call.serviceCharge ? String(call.serviceCharge) : "");
  const [chargeable, setChargeable] = useState(call.isChargeable);
  const [signOff, setSignOff] = useState(call.contactName ?? "");
  const [rating, setRating] = useState(0);
  const [feedback, setFeedback] = useState("");
  const defaultItem = serviceItems.find((s) => s.code === "SRV-FIELD-SERVICE") ?? serviceItems[0];
  const [serviceItemId, setServiceItemId] = useState(defaultItem ? String(defaultItem.id) : "");
  const [hourRate, setHourRate] = useState(defaultItem?.rate ? String(defaultItem.rate) : "");
  const [invoiceDate, setInvoiceDate] = useState(today);
  const [dueDate, setDueDate] = useState("");

  const shown = (k: CallActionKey) => actions[k]?.shown;
  const reasonOf = (k: CallActionKey) => actions[k]?.reason ?? null;

  function open(k: DialogKey) { setError(""); setDialog(k); }
  function close() { if (!busy) { setDialog(""); setError(""); } }

  async function run(key: string, url: string, body: Record<string, unknown> = {}, after?: (data: Record<string, unknown>) => void) {
    setBusy(key);
    setError("");
    try {
      const data = await callApi(url, "POST", body);
      setDialog("");
      if (after) after(data);
      router.refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  }
  const base = `/api/service-calls/${call.id}`;
  const spin = (k: string, icon: ReactNode) => (busy === k ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : icon);

  const billLabour = chargeable && call.isChargeable ? Number(charge || 0) : 0;
  const billTotal = Math.round((billLabour + billing.spares) * 100) / 100;
  const engineerOptions = engineers.map((e) => ({
    value: e.id, label: e.name, sub: `${e.role.replace(/_/g, " ").toLowerCase()}${e.department ? ` · ${e.department}` : ""} · ${e.openCalls} open`,
  }));

  const blockedHints = (["start", "resolve", "close", "bill", "cancel"] as CallActionKey[])
    .filter((k) => shown(k) && reasonOf(k))
    .map((k) => ({ k, text: reasonOf(k) as string }));

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Link href={`/service-calls/${call.id}/print`} className={linkCls}><Printer className="h-4 w-4" aria-hidden="true" /> Service report</Link>
        {shown("edit") && <Link href={`/service-calls/${call.id}/edit`} className={linkCls}><Pencil className="h-4 w-4" aria-hidden="true" /> Edit</Link>}
        {shown("assign") && (
          <Button variant="secondary" onClick={() => open("assign")} disabled={busy !== ""}><UserPlus className="h-4 w-4" aria-hidden="true" /> {call.assignedToId ? "Reassign" : "Assign engineer"}</Button>
        )}
        {shown("cancel") && (
          <Button variant="ghost" onClick={() => open("cancel")} disabled={busy !== "" || Boolean(reasonOf("cancel"))} title={reasonOf("cancel") ?? undefined}>
            <Ban className="h-4 w-4" aria-hidden="true" /> Cancel call
          </Button>
        )}
        {shown("hold") && <Button variant="secondary" onClick={() => open("hold")} disabled={busy !== ""}><Pause className="h-4 w-4" aria-hidden="true" /> Put on hold</Button>}
        {shown("resume") && (
          <Button variant="secondary" onClick={() => void run("resume", `${base}/resume`)} disabled={busy !== ""}>{spin("resume", <Play className="h-4 w-4" aria-hidden="true" />)} Resume work</Button>
        )}
        {shown("start") && (
          <Button onClick={() => void run("start", `${base}/start`)} disabled={busy !== "" || Boolean(reasonOf("start"))} title={reasonOf("start") ?? undefined}>
            {spin("start", <Play className="h-4 w-4" aria-hidden="true" />)} Start work
          </Button>
        )}
        {shown("reopen") && <Button variant="secondary" onClick={() => open("reopen")} disabled={busy !== ""}><RotateCcw className="h-4 w-4" aria-hidden="true" /> Reopen</Button>}
        {shown("resolve") && (
          <Button variant="success" onClick={() => open("resolve")} disabled={busy !== "" || Boolean(reasonOf("resolve"))} title={reasonOf("resolve") ?? undefined}>
            <CircleCheck className="h-4 w-4" aria-hidden="true" /> Resolve
          </Button>
        )}
        {shown("bill") && (
          <Button onClick={() => open("bill")} disabled={busy !== "" || Boolean(reasonOf("bill"))} title={reasonOf("bill") ?? undefined}>
            <Receipt className="h-4 w-4" aria-hidden="true" /> Bill service
          </Button>
        )}
        {shown("close") && (
          <Button variant="success" onClick={() => open("close")} disabled={busy !== "" || Boolean(reasonOf("close"))} title={reasonOf("close") ?? undefined}>
            <CircleCheck className="h-4 w-4" aria-hidden="true" /> Close with sign-off
          </Button>
        )}
      </div>
      {blockedHints.length > 0 && (
        <ul className="space-y-0.5 text-right text-xs text-slate-500">
          {blockedHints.map((h) => <li key={h.k} className="flex items-center justify-end gap-1"><Info className="h-3.5 w-3.5" aria-hidden="true" />{h.text}</li>)}
        </ul>
      )}
      {error && !dialog && <p role="alert" className="flex items-center gap-1.5 text-xs font-medium text-rose-600"><TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" /> {error}</p>}

      {dialog === "assign" && (
        <Dialog title={`${call.assignedToId ? "Reassign" : "Assign"} ${call.number}`} onClose={close} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={close} disabled={busy !== ""}>Back</Button>
            <Button onClick={() => void run("assign", `${base}/assign`, { assignedToId: engineerId, note })} disabled={busy !== "" || !engineerId || engineerId === String(call.assignedToId ?? "")}>
              {spin("assign", <UserPlus className="h-4 w-4" aria-hidden="true" />)} Assign
            </Button>
          </>}>
          <p>The engineer gets a notification with the problem and the SLA due time.{call.assignedToName ? ` Currently with ${call.assignedToName}.` : ""}</p>
          <Field label="Engineer">
            <SearchSelect label="Engineer" value={engineerId} options={engineerOptions} placeholder="Pick the engineer" onChange={(v) => setEngineerId(v)} allowEmpty={false} />
          </Field>
          <Field label="Note (optional)"><Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Carry the seal kit" /></Field>
        </Dialog>
      )}

      {(dialog === "hold" || dialog === "reopen" || dialog === "cancel") && (
        <Dialog
          title={dialog === "hold" ? `Put ${call.number} on hold` : dialog === "reopen" ? `Reopen ${call.number}` : `Cancel ${call.number}`}
          onClose={close} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={close} disabled={busy !== ""}>Back</Button>
            <Button
              variant={dialog === "cancel" ? "danger" : "primary"}
              onClick={() => {
                if (reason.trim().length < 5) { setError("Give the reason (at least 5 characters)"); return; }
                if (dialog === "cancel" && !window.confirm(`Cancel ${call.number}? A cancelled call cannot be reopened.`)) return;
                void run(dialog, `${base}/${dialog}`, { reason: reason.trim() }, () => setReason(""));
              }}
              disabled={busy !== ""}
            >
              {spin(dialog, dialog === "hold" ? <Pause className="h-4 w-4" aria-hidden="true" /> : dialog === "reopen" ? <RotateCcw className="h-4 w-4" aria-hidden="true" /> : <Ban className="h-4 w-4" aria-hidden="true" />)}
              {dialog === "hold" ? "Put on hold" : dialog === "reopen" ? "Reopen call" : "Cancel call"}
            </Button>
          </>}>
          <p>
            {dialog === "hold" && "The SLA clock keeps running; the reason shows on the call and in the list."}
            {dialog === "reopen" && "The resolution and sign-off are cleared and kept in the problem history; the SLA restarts from now."}
            {dialog === "cancel" && "Use this for duplicates or calls logged by mistake. The call is kept for the record."}
          </p>
          <Field label="Reason">
            <Textarea rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)}
              placeholder={dialog === "hold" ? "e.g. Waiting for the customer to arrange a shutdown" : dialog === "reopen" ? "e.g. Leak returned after 2 days" : "e.g. Duplicate of SC-26-00012"} />
          </Field>
        </Dialog>
      )}

      {dialog === "resolve" && (
        <Dialog title={`Resolve ${call.number}`} onClose={close} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={close} disabled={busy !== ""}>Back</Button>
            <Button variant="success" disabled={busy !== ""} onClick={() => {
              if (resolution.trim().length < 5) { setError("Describe what was done (at least 5 characters)"); return; }
              if (call.rootCauseRequired && rootCause.trim().length < 3) { setError("Record the root cause"); return; }
              const body: Record<string, unknown> = { resolution: resolution.trim(), rootCause: rootCause.trim(), resolvedAt };
              if (canWrite && (chargeable !== call.isChargeable || (chargeable && Number(charge || 0) !== call.serviceCharge))) {
                body.isChargeable = chargeable;
                body.serviceCharge = chargeable ? charge || 0 : 0;
              }
              void run("resolve", `${base}/resolve`, body);
            }}>
              {spin("resolve", <CircleCheck className="h-4 w-4" aria-hidden="true" />)} Mark resolved
            </Button>
          </>}>
          <Field label="Resolution — work done *">
            <Textarea rows={3} maxLength={2000} value={resolution} onChange={(e) => setResolution(e.target.value)} placeholder="e.g. Replaced gasket and 8 stud bolts, pressure-tested at 10 bar for 30 min" />
          </Field>
          <Field label={`Root cause${call.rootCauseRequired ? " *" : ""}`} hint={call.rootCauseRequired ? `Required for a ${call.callTypeLabel.toLowerCase()}` : undefined}>
            <Input value={rootCause} maxLength={1000} onChange={(e) => setRootCause(e.target.value)} placeholder="e.g. Gasket hardened by over-temperature" />
          </Field>
          <Field label="Resolved at">
            <Input type="datetime-local" value={resolvedAt} min={call.openedLocal} max={nowLocal} onChange={(e) => setResolvedAt(e.target.value)} />
          </Field>
          {canWrite && (
            <div className="rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" className="h-4 w-4 rounded border-slate-300" checked={chargeable} onChange={(e) => setChargeable(e.target.checked)} />
                Chargeable service
              </label>
              {chargeable && (
                <Field label="Service charge (₹, before GST)" className="mt-2">
                  <Input type="number" min={0} step="0.01" value={charge} onChange={(e) => setCharge(e.target.value)} />
                </Field>
              )}
            </div>
          )}
        </Dialog>
      )}

      {dialog === "close" && (
        <Dialog title={`Close ${call.number} with customer sign-off`} onClose={close} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={close} disabled={busy !== ""}>Back</Button>
            <Button variant="success" disabled={busy !== ""} onClick={() => {
              if (signOff.trim().length < 2) { setError("Enter the name of the person who signed off"); return; }
              void run("close", `${base}/close`, { customerSignOffName: signOff.trim(), rating: rating || null, feedback: feedback.trim() });
            }}>
              {spin("close", <CircleCheck className="h-4 w-4" aria-hidden="true" />)} Close call
            </Button>
          </>}>
          <p>Record who at {call.partyName} accepted the work. A closed call can only be reopened by the service desk.</p>
          <Field label="Signed off by *"><Input value={signOff} maxLength={120} onChange={(e) => setSignOff(e.target.value)} placeholder="Name of the customer's representative" /></Field>
          <Field label="Customer rating"><StarInput value={rating} onChange={setRating} /></Field>
          <Field label="Feedback (optional)"><Textarea rows={2} maxLength={1000} value={feedback} onChange={(e) => setFeedback(e.target.value)} /></Field>
        </Dialog>
      )}

      {dialog === "bill" && (
        <Dialog wide title={`Bill ${call.number}`} onClose={close} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={close} disabled={busy !== ""}>Back</Button>
            <Button disabled={busy !== "" || billTotal <= 0 || billing.unissued > 0 || billing.unpriced > 0 || (billLabour > 0 && !serviceItemId)} onClick={() => {
              const body: Record<string, unknown> = { date: invoiceDate, dueDate: dueDate || undefined, serviceItemId: billLabour > 0 ? serviceItemId : undefined };
              if (call.isChargeable) body.serviceCharge = charge || 0;
              void run("bill", `${base}/bill`, body, (data) => { if (data.invoiceId) router.push(`/invoices/${Number(data.invoiceId)}`); });
            }}>
              {spin("bill", <Receipt className="h-4 w-4" aria-hidden="true" />)} Create draft invoice
            </Button>
          </>}>
          <p>A <b>draft</b> sales invoice is created for {call.partyName}. GST is worked out on the invoice; review and issue it there. Spares were already issued from stores on this call, so the invoice must not be dispatched again.</p>
          {billing.unissued > 0 && <p className="rounded-md bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 ring-1 ring-amber-200">Issue the {billing.unissued} chargeable spare line(s) from stores first.</p>}
          {billing.unpriced > 0 && <p className="rounded-md bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 ring-1 ring-amber-200">Set a rate on the {billing.unpriced} chargeable spare line(s) without one.</p>}
          {call.isChargeable && (
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Service charge (₹)" hint={billing.hours ? `${billing.visits} visit(s), ${billing.hours} h on site` : `${billing.visits} visit(s)`}>
                <Input type="number" min={0} step="0.01" value={charge} onChange={(e) => setCharge(e.target.value)} />
              </Field>
              <Field label="Rate per hour (helper)">
                <Input type="number" min={0} step="0.01" value={hourRate} onChange={(e) => setHourRate(e.target.value)} />
              </Field>
              <div className="flex items-end">
                <Button variant="secondary" size="sm" disabled={!billing.hours || !(Number(hourRate) > 0)}
                  onClick={() => setCharge(String(Math.round(billing.hours * Number(hourRate) * 100) / 100))}>
                  Use {billing.hours || 0} h × rate
                </Button>
              </div>
            </div>
          )}
          {billLabour > 0 && (
            <Field label="Service item (SAC)" hint="The invoice line for the service charge">
              <Select value={serviceItemId} onChange={(e) => setServiceItemId(e.target.value)}>
                {!serviceItems.length && <option value="">No active service item — create one in Items</option>}
                {serviceItems.map((s) => <option key={s.id} value={s.id}>{`${s.code} · ${s.name}${s.sac ? ` · SAC ${s.sac}` : ""} · GST ${s.gstRate}%`}</option>)}
              </Select>
            </Field>
          )}
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
                <tr><th className="px-3 py-2">Line</th><th className="px-3 py-2 text-right">Qty</th><th className="px-3 py-2 text-right">Rate</th><th className="px-3 py-2 text-right">GST</th><th className="px-3 py-2 text-right">Amount</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {billLabour > 0 && (
                  <tr><td className="px-3 py-2">{billing.labourDescription}</td><td className="px-3 py-2 text-right">1</td><td className="px-3 py-2 text-right">{fmtMoney(billLabour)}</td>
                    <td className="px-3 py-2 text-right">{serviceItems.find((s) => String(s.id) === serviceItemId)?.gstRate ?? "-"}%</td><td className="px-3 py-2 text-right">{fmtMoney(billLabour)}</td></tr>
                )}
                {billing.lines.map((l) => (
                  <tr key={l.key}><td className="px-3 py-2">{l.label}</td><td className="px-3 py-2 text-right">{l.qty}</td><td className="px-3 py-2 text-right">{fmtMoney(l.rate)}</td>
                    <td className="px-3 py-2 text-right">{l.gstRate}%</td><td className="px-3 py-2 text-right">{fmtMoney(l.amount)}</td></tr>
                ))}
                {billLabour <= 0 && !billing.lines.length && <tr><td colSpan={5} className="px-3 py-3 text-center text-slate-500">Nothing chargeable yet — enter the service charge.</td></tr>}
              </tbody>
              <tfoot><tr className="bg-slate-50 font-semibold text-slate-800"><td className="px-3 py-2" colSpan={4}>Taxable value</td><td className="px-3 py-2 text-right">{fmtMoney(billTotal)}</td></tr></tfoot>
            </table>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Invoice date"><Input type="date" value={invoiceDate} max={today} onChange={(e) => setInvoiceDate(e.target.value)} /></Field>
            <Field label="Due date" hint="Blank = customer credit days"><Input type="date" value={dueDate} min={invoiceDate || undefined} onChange={(e) => setDueDate(e.target.value)} /></Field>
          </div>
        </Dialog>
      )}
    </div>
  );
}
