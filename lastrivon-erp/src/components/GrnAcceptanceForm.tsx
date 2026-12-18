"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input } from "./ui";

export type GrnAcceptanceLine = {
  id: number;
  item: { code: string; name: string };
  qty: number | string;
  rate: number | string | null;
  warehouseLabel?: string | null;
};

/** Explicit per-line QC result. Accepted alone posts stock; rejected needs a reason. */
export function GrnAcceptanceForm({ grnId, number, lines, vendorLinked }: { grnId: number; number: string; lines: GrnAcceptanceLine[]; vendorLinked: boolean }) {
  const router = useRouter();
  const [accepted, setAccepted] = useState<Record<number, string>>(() => Object.fromEntries(lines.map((line) => [line.id, String(line.qty)])));
  const [reasons, setReasons] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const missingReason = vendorLinked && lines.some((line) => Number(line.qty) - (Number(accepted[line.id]) || 0) > 0 && !(reasons[line.id] ?? "").trim());

  async function accept() {
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/grn/${grnId}/accept`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          accepted: Object.fromEntries(lines.map((line) => [line.id, accepted[line.id] ?? ""])),
          rejectionReasons: Object.fromEntries(lines.map((line) => [line.id, reasons[line.id] ?? ""])),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "GRN acceptance failed");
      router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setBusy(false); }
  }

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">QC acceptance — {number}</div>
      <div className="space-y-3 p-4">
        <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">Har line ka accepted quantity confirm karein. Accepted quantity hi available stock aur GRN journal mein jaayegi.{vendorLinked ? " Vendor rejection register mein rejected quantity quarantine/disposition ke liye rahegi; is GRN ko Reject button se wholesale reject na karein." : " Rejected quantity stock mein post nahi hogi."}</p>
        <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="bg-slate-50 text-slate-500"><tr><th className="px-3 py-2">Item</th><th className="px-3 py-2">Received</th><th className="px-3 py-2">Accepted *</th><th className="px-3 py-2">Rejected (auto)</th><th className="px-3 py-2">Return warehouse</th><th className="px-3 py-2">Rejection reason {vendorLinked ? "*" : ""}</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {lines.map((line) => {
                const value = accepted[line.id] ?? "";
                const rejected = Math.max(0, Number(line.qty) - (Number(value) || 0));
                return <tr key={line.id}>
                  <td className="px-3 py-2"><span className="font-medium text-slate-800">{line.item.code}</span><span className="block text-slate-400">{line.item.name}</span></td>
                  <td className="px-3 py-2 tabular-nums">{Number(line.qty)}</td>
                  <td className="px-3 py-2"><Input aria-label={`Accepted quantity for ${line.item.code}`} type="number" min="0" max={Number(line.qty)} step="any" value={value} onChange={(event) => setAccepted((current) => ({ ...current, [line.id]: event.target.value }))} required /></td>
                  <td className={`px-3 py-2 tabular-nums ${rejected > 0 ? "font-semibold text-rose-700" : ""}`}>{rejected}</td>
                  <td className="px-3 py-2">{line.warehouseLabel ?? "Default RM"}</td>
                  <td className="px-3 py-2"><Input aria-label={`Rejection reason for ${line.item.code}`} value={reasons[line.id] ?? ""} onChange={(event) => setReasons((current) => ({ ...current, [line.id]: event.target.value }))} placeholder={rejected > 0 ? (vendorLinked ? "Required" : "Optional") : "Not needed"} required={vendorLinked && rejected > 0} /></td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center gap-3"><Button variant="success" disabled={busy || !lines.length || missingReason} onClick={accept}>{busy ? "Posting QC / stock…" : "Post line-wise QC"}</Button>{missingReason && <span className="text-xs text-amber-700">Enter a reason for every rejected vendor line.</span>}{error && <span className="text-xs text-rose-600">{error}</span>}</div>
      </div>
    </div>
  );
}
