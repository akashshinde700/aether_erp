"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { FilePlus2, Printer, RefreshCcw, Send, Trash2, UserPlus, XCircle } from "lucide-react";
import { Badge, Button } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { RFQ_SUPPLIER_STATUS_LABELS, rfqAllows, type RfqSupplierStatusName } from "@/lib/rfq";
import { callApi, ConfirmButton, ErrorNote, ReasonButton } from "./dialogs";

export type SupplierRow = {
  id: number;
  partyId: number;
  name: string;
  code: string;
  email: string | null;
  status: RfqSupplierStatusName;
  sentAt: string | null;
  respondedAt: string | null;
  declineReason: string | null;
  quote: { id: number; number: string; landedTotal: number; status: string } | null;
  po: { id: number; number: string; status: string } | null;
  rating: string | null;
};

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "—");
const money = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Invited suppliers with their response, quote and purchase order, plus the per-supplier actions. */
export function SupplierPanel({
  rfqId, status, rows, options, canWrite,
}: {
  rfqId: number;
  status: string;
  rows: SupplierRow[];
  options: { id: number; code: string; name: string; city: string | null }[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const [adding, setAdding] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const open = status === "SENT" || status === "QUOTED";
  const canChange = canWrite && rfqAllows(status, "suppliers");
  const invited = new Set(rows.map((r) => r.partyId));
  const addable = options.filter((o) => !invited.has(o.id)).map((o) => ({ value: o.id, label: o.name, sub: [o.code, o.city].filter(Boolean).join(" · ") }));

  async function add() {
    const id = Number(adding);
    if (!id) return;
    setBusy(true);
    setError("");
    const res = await callApi(`/api/rfqs/${rfqId}/suppliers`, "POST", { supplierIds: [id], send: open });
    setBusy(false);
    if (!res.ok) { setError(res.data?.error || "Could not add the supplier"); return; }
    setAdding("");
    router.refresh();
  }

  return (
    <div className="space-y-3">
      {rows.length === 0 ? (
        <p className="rounded-lg bg-slate-50 px-3 py-6 text-center text-sm text-slate-500">No suppliers invited yet{canChange ? " — add one below." : "."}</p>
      ) : (
        <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2">Supplier</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Sent</th>
                <th className="px-3 py-2">Quote</th>
                <th className="px-3 py-2">Purchase order</th>
                <th className="px-3 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {rows.map((r) => (
                <tr key={r.id} className="align-top">
                  <td className="px-3 py-2">
                    <Link href={`/parties/${r.partyId}`} className="font-medium text-slate-800 hover:text-indigo-700">{r.name}</Link>
                    <div className="text-[11px] text-slate-500">{[r.code, r.email].filter(Boolean).join(" · ")}</div>
                    {r.rating && <div className="text-[11px] text-slate-500">{r.rating}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <Badge status={r.status === "RESPONDED" ? "RECEIVED" : r.status} label={RFQ_SUPPLIER_STATUS_LABELS[r.status]} />
                    {r.declineReason && <div className="mt-1 max-w-[14rem] text-[11px] italic text-slate-500">“{r.declineReason}”</div>}
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-600">{fmt(r.sentAt)}</td>
                  <td className="px-3 py-2 text-xs">
                    {r.quote ? (
                      <>
                        <Link href={`/rfqs/${rfqId}/quotes/${r.quote.id}`} className="font-medium text-indigo-700 hover:underline">{r.quote.number}</Link>
                        <div className="tabular-nums text-slate-600">{money(r.quote.landedTotal)} landed</div>
                      </>
                    ) : <span className="text-slate-400">—</span>}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {r.po ? <Link href={`/purchase-orders/${r.po.id}`} className="font-medium text-indigo-700 hover:underline">{r.po.number}</Link> : <span className="text-slate-400">—</span>}
                    {r.po && <div className="text-slate-500">{r.po.status.replace(/_/g, " ").toLowerCase()}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap justify-end gap-1">
                      {canWrite && open && !r.quote && (
                        <Link href={`/rfqs/${rfqId}/quotes/new?supplierId=${r.partyId}`} className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-700">
                          <FilePlus2 className="h-3.5 w-3.5" />Record quote
                        </Link>
                      )}
                      <a href={`/rfqs/${rfqId}/print?supplierId=${r.partyId}`} target="_blank" rel="noreferrer" title="Print the RFQ letter for this supplier"
                        className="inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1 text-xs font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                        <Printer className="h-3.5 w-3.5" />Letter
                      </a>
                      {canWrite && open && !r.sentAt && r.status !== "DECLINED" && (
                        <ConfirmButton size="sm" label="Mark sent" icon={<Send className="h-3.5 w-3.5" />} endpoint={`/api/rfqs/${rfqId}/send`} body={{ partyIds: [r.partyId] }}
                          confirmLabel="Mark sent" message={<p>Record that the RFQ was sent to <b>{r.name}</b>.</p>} />
                      )}
                      {canWrite && open && r.status === "INVITED" && !r.quote && (
                        <ReasonButton size="sm" label="Declined" icon={<XCircle className="h-3.5 w-3.5" />} variant="ghost" minLength={3}
                          title={`${r.name} declined to quote`} endpoint={`/api/rfqs/${rfqId}/decline`} extraBody={{ partyId: r.partyId }}
                          placeholder="e.g. no stock of this grade, regret" confirmLabel="Mark declined" />
                      )}
                      {canChange && !r.quote && (rows.length > 1 || status === "DRAFT") && (
                        <ConfirmButton size="sm" label="Remove" icon={<Trash2 className="h-3.5 w-3.5" />} variant="ghost" danger method="DELETE"
                          endpoint={`/api/rfqs/${rfqId}/suppliers/${r.partyId}`} confirmLabel="Remove"
                          message={<p>Remove <b>{r.name}</b> from this RFQ?</p>} />
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canChange && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-full max-w-sm">
            <span className="mb-1 block text-xs font-medium text-slate-600">Invite another supplier</span>
            <SearchSelect value={adding} options={addable} onChange={(v) => setAdding(v)} placeholder="Search suppliers…" label="Supplier" emptyText="No more active suppliers" />
          </div>
          <Button variant="secondary" onClick={add} disabled={!adding || busy}>
            {busy ? <RefreshCcw className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
            {open ? "Invite and mark sent" : "Invite"}
          </Button>
          {error && <div className="w-full"><ErrorNote>{error}</ErrorNote></div>}
        </div>
      )}
    </div>
  );
}
