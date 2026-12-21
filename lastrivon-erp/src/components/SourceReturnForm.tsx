"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

type DispatchChoice = { id: number; qty: number; sourceQty?: number; warehouse: string };
type SourceLine = {
  id: number;
  itemId: number;
  description: string;
  qty: number;
  sourceQty?: number;
  rate: number;
  gstRate: number | null;
  warehouse: string;
  dispatches?: DispatchChoice[];
};
type SourceDocument = { id: number; number: string; party: string; lines: SourceLine[] };
type ReturnPayloadLine = { invoiceLineId?: number; dispatchLineId?: number; grnLineId?: number; itemId: number; qty: number };

export function SourceReturnForm({
  mode,
  documents,
  endpoint,
  successBase,
  defaultDate,
}: {
  mode: "sales" | "purchase";
  documents: SourceDocument[];
  endpoint: string;
  successBase: string;
  defaultDate: string;
}) {
  const router = useRouter();
  const [documentId, setDocumentId] = useState<number | "">(documents[0]?.id ?? "");
  const [date, setDate] = useState(defaultDate);
  const [reason, setReason] = useState("");
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [dispatchIds, setDispatchIds] = useState<Record<number, number>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const document = useMemo(() => documents.find((row) => row.id === documentId), [documents, documentId]);
  const sourceKey = mode === "sales" ? "invoiceId" : "grnId";

  function changeDocument(id: number) {
    setDocumentId(id);
    setQuantities({});
    setDispatchIds({});
    setError("");
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!document) return;
    const ambiguous = document.lines.find((line) => {
      const qty = Number(quantities[line.id]);
      return mode === "sales" && Number.isFinite(qty) && qty > 0 && !dispatchIds[line.id] && (line.dispatches?.length ?? 0) > 1;
    });
    if (ambiguous) {
      setError(`Select a dispatch source for line ${ambiguous.id}; duplicate item lines cannot be matched implicitly.`);
      return;
    }
    const lines = document.lines.flatMap<ReturnPayloadLine>((line) => {
      const qty = Number(quantities[line.id]);
      if (!Number.isFinite(qty) || qty <= 0) return [];
      if (mode === "sales") {
        const dispatchLineId = dispatchIds[line.id] ?? (line.dispatches?.length === 1 ? line.dispatches[0].id : undefined);
        if (!dispatchLineId) return [];
        return [{ invoiceLineId: line.id, dispatchLineId, itemId: line.itemId, qty }];
      }
      return [{ grnLineId: line.id, itemId: line.itemId, qty }];
    });
    if (!lines.length) {
      setError("Enter a positive return quantity for at least one source line. Every sales line also needs a dispatched source.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [sourceKey]: document.id, date, reason, notes: reason, lines }),
      });
      const data = await response.json().catch(() => ({})) as { id?: number; error?: string };
      if (!response.ok || !data.id) throw new Error(data.error ?? "Could not create return");
      router.push(`${successBase}/${data.id}`);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create return");
      setBusy(false);
    }
  }

  if (!documents.length) {
    return <div className="rounded-lg bg-white p-8 text-center text-sm text-slate-500 ring-1 ring-slate-200">No source documents with returnable dispatched/received lines are available.</div>;
  }

  return (
    <form onSubmit={submit} className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
      <div className="grid gap-4 md:grid-cols-3">
        <label className="text-xs font-medium text-slate-600">{mode === "sales" ? "Invoice" : "Accepted GRN"}
          <select value={documentId} onChange={(event) => changeDocument(Number(event.target.value))} className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm">
            {documents.map((row) => <option key={row.id} value={row.id}>{row.number} · {row.party}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium text-slate-600">Return date
          <input type="date" required value={date} onChange={(event) => setDate(event.target.value)} className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm" />
          <span className="mt-1 block text-[10px] font-normal text-slate-400">On/after the source document date — earlier dates cannot return stock that was not yet received.</span>
        </label>
        <label className="text-xs font-medium text-slate-600">Reason / notes
          <input value={reason} onChange={(event) => setReason(event.target.value)} className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm" />
        </label>
      </div>

      <div className="mt-5 overflow-x-auto">
        <table className="w-full min-w-[900px] text-left text-xs">
          <thead className="bg-slate-50 text-slate-500">
            <tr><th className="px-3 py-2">Source line / item</th><th className="px-3 py-2">Available / original qty</th><th className="px-3 py-2">Return qty</th><th className="px-3 py-2">Rate (snapshot)</th><th className="px-3 py-2">GST</th><th className="px-3 py-2">{mode === "sales" ? "Dispatched source / warehouse" : "Original warehouse"}</th></tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {document?.lines.map((line) => {
              const selectedDispatch = dispatchIds[line.id] ?? (line.dispatches?.length === 1 ? line.dispatches[0].id : undefined);
              const dispatch = line.dispatches?.find((row) => row.id === selectedDispatch);
              return (
                <tr key={line.id}>
                  <td className="px-3 py-3"><div className="font-medium text-slate-800">{line.description}</div><div className="text-slate-400">Line ID {line.id} · Item ID {line.itemId}</div></td>
                  <td className="px-3 py-3 tabular-nums">{line.qty} / {line.sourceQty ?? line.qty}</td>
                  <td className="px-3 py-3"><input aria-label={`Return quantity for line ${line.id}`} type="number" min="0" max={mode === "sales" ? Math.min(line.qty, dispatch?.qty ?? line.qty) : line.qty} step="0.001" value={quantities[line.id] ?? ""} onChange={(event) => setQuantities((current) => ({ ...current, [line.id]: event.target.value }))} className="w-28 rounded-md border border-slate-200 px-2 py-1.5" /></td>
                  <td className="px-3 py-3 tabular-nums">{line.rate.toFixed(2)}</td>
                  <td className="px-3 py-3">{line.gstRate === null ? "Legacy — validated on save" : `${line.gstRate}%`}</td>
                  <td className="px-3 py-3">
                    {mode === "sales" ? (
                      line.dispatches?.length ? <select aria-label={`Dispatch source for line ${line.id}`} value={selectedDispatch ?? ""} onChange={(event) => setDispatchIds((current) => ({ ...current, [line.id]: Number(event.target.value) }))} className="w-full max-w-xs rounded-md border border-slate-200 px-2 py-1.5">
                        {(line.dispatches.length > 1 || !selectedDispatch) && <option value="">Select dispatch source…</option>}
                        {line.dispatches.map((row) => <option key={row.id} value={row.id}>Line {row.id} · available {row.qty} / {row.sourceQty ?? row.qty} · {row.warehouse}</option>)}
                      </select> : <span className="text-rose-600">No dispatched line</span>
                    ) : <span>{line.warehouse}</span>}
                    {mode === "sales" && dispatch && <div className="mt-1 text-slate-400">{dispatch.warehouse}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-xs text-slate-500">Rate, GST and warehouse are derived from the selected source on the server. Cumulative earlier returns are revalidated on save.</p>
      {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
      <div className="mt-5 flex gap-3">
        <button type="submit" disabled={busy} className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50">{busy ? "Creating…" : "Create Return"}</button>
        <Link href={successBase} className="rounded-md border border-slate-200 px-4 py-2 text-sm text-slate-600">Cancel</Link>
      </div>
    </form>
  );
}
