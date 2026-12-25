"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Printer } from "lucide-react";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { cn } from "@/components/ui";

/** Party picker (type-ahead), ledger side for Customer & Supplier parties, period and print. */
export function LedgerControls({ parties, partyId, side, showSide, from, to }: {
  parties: SearchSelectOption[];
  partyId: number;
  side: "customer" | "supplier";
  showSide: boolean;
  from: string;
  to: string;
}) {
  const router = useRouter();
  const [f, setF] = useState(from);
  const [t, setT] = useState(to);

  function go(next: { partyId?: string | number; side?: string; from?: string; to?: string }) {
    const sp = new URLSearchParams();
    sp.set("partyId", String(next.partyId ?? partyId));
    const s = next.side ?? side;
    if (s === "supplier") sp.set("side", "supplier");
    const nf = next.from ?? f;
    const nt = next.to ?? t;
    if (nf) sp.set("from", nf);
    if (nt) sp.set("to", nt);
    router.push(`/reports/party-ledger?${sp.toString()}`);
  }

  return (
    <div className="flex flex-wrap items-end gap-2 print:hidden">
      <label className="block w-72">
        <span className="mb-1 block text-xs font-medium text-slate-600">Party</span>
        <SearchSelect value={partyId} options={parties} allowEmpty={false} label="Party" placeholder="Search party…"
          onChange={(v) => { if (v) go({ partyId: v, side: "customer" }); }} />
      </label>
      {showSide && (
        <div>
          <span className="mb-1 block text-xs font-medium text-slate-600">Account</span>
          <div className="flex rounded-md ring-1 ring-slate-300">
            {(["customer", "supplier"] as const).map((s) => (
              <button key={s} type="button" onClick={() => go({ side: s })}
                className={cn("px-3 py-2 text-xs font-medium first:rounded-l-md last:rounded-r-md", side === s ? "bg-indigo-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50")}>
                {s === "customer" ? "Receivable" : "Payable"}
              </button>
            ))}
          </div>
        </div>
      )}
      <label className="block">
        <span className="mb-1 block text-xs font-medium text-slate-600">From</span>
        <input type="date" value={f} onChange={(e) => setF(e.target.value)} className="rounded-md border-0 px-2.5 py-2 text-sm ring-1 ring-slate-300" />
      </label>
      <label className="block">
        <span className="mb-1 block text-xs font-medium text-slate-600">To</span>
        <input type="date" value={t} onChange={(e) => setT(e.target.value)} className="rounded-md border-0 px-2.5 py-2 text-sm ring-1 ring-slate-300" />
      </label>
      <button type="button" onClick={() => go({})} className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">Show</button>
      {(f || t) && (
        <button type="button" onClick={() => { setF(""); setT(""); go({ from: "", to: "" }); }} className="rounded-md px-2.5 py-2 text-xs font-medium text-indigo-600 hover:bg-indigo-50">All dates</button>
      )}
      <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
        <Printer className="h-4 w-4" />Print
      </button>
    </div>
  );
}
