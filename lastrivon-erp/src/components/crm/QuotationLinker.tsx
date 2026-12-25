"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { FileText, Link2, Plus, Unlink } from "lucide-react";
import { Button } from "../ui";
import { Combo, type ComboOption } from "./Combo";
import { crmRequest, errorText } from "./request";

/**
 * The deal's quotation: open it, create one for the deal's customer, or link / unlink an
 * existing quotation (linking moves an early-stage deal to "Proposal").
 */
export function QuotationLinker({ dealId, current, options, canEdit, createHref }: {
  dealId: number;
  current: { id: number; number: string; status: string; total: string } | null;
  options: ComboOption[];
  canEdit: boolean;
  /** /quotations/new?partyId=…&dealId=… when the user may create quotations */
  createHref?: string;
}) {
  const router = useRouter();
  const [picking, setPicking] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(quotationId: number | null) {
    setBusy(true); setError("");
    try {
      await crmRequest(`/api/deals/${dealId}`, "PUT", { quotationId });
      setPicking(false); setValue("");
      router.refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      {current ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 ring-1 ring-slate-200">
          <Link href={`/quotations/${current.id}`} className="flex min-w-0 items-center gap-2 text-sm font-medium text-indigo-700 hover:underline">
            <FileText className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="truncate">{current.number}</span>
          </Link>
          <span className="shrink-0 text-xs text-slate-500">{current.status.replace(/_/g, " ").toLowerCase()} · {current.total}</span>
        </div>
      ) : (
        <p className="text-sm text-slate-400">No quotation linked yet.</p>
      )}

      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          {createHref && (
            <Link href={createHref} className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700">
              <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Create quotation
            </Link>
          )}
          {options.length > 0 && !picking && (
            <button type="button" onClick={() => setPicking(true)} className="inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" /> {current ? "Change" : "Link existing"}
            </button>
          )}
          {current && !picking && (
            <button type="button" onClick={() => void save(null)} disabled={busy} className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-slate-500 hover:text-rose-600">
              <Unlink className="h-3.5 w-3.5" aria-hidden="true" /> Unlink
            </button>
          )}
        </div>
      )}

      {picking && (
        <div className="flex flex-col gap-2 rounded-lg bg-slate-50 p-2 ring-1 ring-slate-200">
          <Combo value={value} onChange={setValue} options={options} placeholder="Search this customer's quotations…" ariaLabel="Quotation" autoFocus />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => { setPicking(false); setValue(""); }}>Cancel</Button>
            <Button size="sm" disabled={!value || busy} onClick={() => void save(Number(value))}>{busy ? "Linking…" : "Link"}</Button>
          </div>
        </div>
      )}
      {error && <p className="text-xs text-rose-600">{error}</p>}
    </div>
  );
}
