"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Ban, Headset, LoaderCircle, Pencil, Receipt, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { fmtMoney } from "@/lib/format";
import { defaultContractEnd } from "./meta";
import { callApi, errorText } from "./api";
import { Dialog } from "./CallActions";

type Props = {
  contract: {
    id: number; number: string; partyName: string; value: number | null; visitsIncluded: number | null;
    renewal: { start: string; end: string };
  };
  actions: { edit: boolean; renew: boolean; cancel: boolean; delete: boolean; bill: boolean; newCall: boolean };
  serviceItems: { id: number; code: string; name: string; gstRate: number; sac: string | null }[];
  today: string;
  /** Show only the Renew button (expiry alert rows). */
  compact?: boolean;
};

const linkCls = "inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50";

/** Contract actions: new call under it, edit, renew, bill, cancel, delete. */
export function ContractActions({ contract, actions, serviceItems, today, compact }: Props) {
  const router = useRouter();
  const [dialog, setDialog] = useState<"" | "renew" | "bill" | "cancel">("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [start, setStart] = useState(contract.renewal.start);
  const [end, setEnd] = useState(contract.renewal.end);
  const [value, setValue] = useState(contract.value !== null ? String(contract.value) : "");
  const [visits, setVisits] = useState(contract.visitsIncluded !== null ? String(contract.visitsIncluded) : "");
  const [notes, setNotes] = useState("");
  const [reason, setReason] = useState("");
  const amc = serviceItems.find((s) => s.code === "SRV-AMC") ?? serviceItems[0];
  const [itemId, setItemId] = useState(amc ? String(amc.id) : "");
  const [date, setDate] = useState(today);
  const [dueDate, setDueDate] = useState("");

  async function run(key: string, url: string, method: "POST" | "DELETE", body?: Record<string, unknown>) {
    setBusy(key);
    setError("");
    try {
      const data = await callApi(url, method, body);
      setDialog("");
      return data;
    } catch (e) {
      setError(errorText(e));
      return null;
    } finally {
      setBusy("");
    }
  }
  const base = `/api/service-contracts/${contract.id}`;
  const open = (k: "renew" | "bill" | "cancel") => { setError(""); setDialog(k); };
  const close = () => { if (!busy) setDialog(""); };

  async function remove() {
    if (!window.confirm(`Delete ${contract.number}? This cannot be undone.`)) return;
    if (await run("delete", base, "DELETE")) { router.push("/service-calls/contracts"); router.refresh(); }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {!compact && actions.newCall && <Link href={`/service-calls/new?contractId=${contract.id}`} className={linkCls}><Headset className="h-4 w-4" aria-hidden="true" /> New service call</Link>}
        {!compact && actions.edit && <Link href={`/service-calls/contracts/${contract.id}/edit`} className={linkCls}><Pencil className="h-4 w-4" aria-hidden="true" /> Edit</Link>}
        {!compact && actions.delete && <Button variant="ghost" onClick={() => void remove()} disabled={busy !== ""}>{busy === "delete" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Trash2 className="h-4 w-4" aria-hidden="true" />} Delete</Button>}
        {!compact && actions.cancel && <Button variant="ghost" onClick={() => open("cancel")} disabled={busy !== ""}><Ban className="h-4 w-4" aria-hidden="true" /> Cancel contract</Button>}
        {!compact && actions.bill && <Button variant="secondary" onClick={() => open("bill")} disabled={busy !== ""}><Receipt className="h-4 w-4" aria-hidden="true" /> Bill contract</Button>}
        {actions.renew && <Button size={compact ? "sm" : "md"} onClick={() => open("renew")} disabled={busy !== ""}><RefreshCw className="h-4 w-4" aria-hidden="true" /> Renew</Button>}
      </div>
      {error && !dialog && <p role="alert" className="flex items-center gap-1.5 text-xs font-medium text-rose-600"><TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" /> {error}</p>}

      {dialog === "renew" && (
        <Dialog title={`Renew ${contract.number}`} onClose={close} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={close} disabled={busy !== ""}>Back</Button>
            <Button disabled={busy !== "" || !start || !end || end < start} onClick={async () => {
              const data = await run("renew", `${base}/renew`, "POST", { startDate: start, endDate: end, value: value === "" ? null : value, visitsIncluded: visits === "" ? null : visits, notes });
              if (data?.id) { router.push(`/service-calls/contracts/${Number(data.id)}`); router.refresh(); }
            }}>
              {busy === "renew" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-4 w-4" aria-hidden="true" />} Create renewal
            </Button>
          </>}>
          <p>A new contract for {contract.partyName} is created with the same cover, starting the day after this one ends.</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Start date"><Input type="date" value={start} onChange={(e) => { setStart(e.target.value); if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) setEnd(defaultContractEnd(e.target.value)); }} /></Field>
            <Field label="End date"><Input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} /></Field>
            <Field label="Value (₹, before GST)"><Input type="number" min={0} step="0.01" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
            <Field label="Visits included"><Input type="number" min={0} max={365} step={1} value={visits} onChange={(e) => setVisits(e.target.value)} /></Field>
          </div>
          <Field label="Notes (optional)"><Input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Rate revised by 6%" /></Field>
        </Dialog>
      )}

      {dialog === "bill" && (
        <Dialog title={`Bill ${contract.number}`} onClose={close} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={close} disabled={busy !== ""}>Back</Button>
            <Button disabled={busy !== "" || !itemId} onClick={async () => {
              const data = await run("bill", `${base}/bill`, "POST", { serviceItemId: itemId, date, dueDate: dueDate || undefined });
              if (data?.invoiceId) { router.push(`/invoices/${Number(data.invoiceId)}`); router.refresh(); }
            }}>
              {busy === "bill" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Receipt className="h-4 w-4" aria-hidden="true" />} Create draft invoice
            </Button>
          </>}>
          <p>A <b>draft</b> invoice of {fmtMoney(contract.value ?? 0)} + GST is created for {contract.partyName}; issue it from the invoice page.</p>
          <Field label="Service item (SAC)">
            <Select value={itemId} onChange={(e) => setItemId(e.target.value)}>
              {!serviceItems.length && <option value="">No active service item — create one in Items</option>}
              {serviceItems.map((s) => <option key={s.id} value={s.id}>{`${s.code} · ${s.name}${s.sac ? ` · SAC ${s.sac}` : ""} · GST ${s.gstRate}%`}</option>)}
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Invoice date"><Input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} /></Field>
            <Field label="Due date" hint="Blank = customer credit days"><Input type="date" value={dueDate} min={date} onChange={(e) => setDueDate(e.target.value)} /></Field>
          </div>
        </Dialog>
      )}

      {dialog === "cancel" && (
        <Dialog title={`Cancel ${contract.number}`} onClose={close} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={close} disabled={busy !== ""}>Back</Button>
            <Button variant="danger" disabled={busy !== ""} onClick={async () => {
              if (reason.trim().length < 5) { setError("Give the reason (at least 5 characters)"); return; }
              if (!window.confirm(`Cancel ${contract.number}? New calls will no longer be covered by it.`)) return;
              if (await run("cancel", `${base}/cancel`, "POST", { reason: reason.trim() })) router.refresh();
            }}>
              {busy === "cancel" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Ban className="h-4 w-4" aria-hidden="true" />} Cancel contract
            </Button>
          </>}>
          <p>Calls already logged keep their cover; new calls will be chargeable unless another contract or warranty applies.</p>
          <Field label="Reason"><Textarea rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Customer terminated the AMC in writing" /></Field>
        </Dialog>
      )}
    </div>
  );
}
