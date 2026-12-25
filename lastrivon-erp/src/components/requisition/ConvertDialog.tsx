"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, ShoppingCart, X } from "lucide-react";
import { Button, Field, Input } from "../ui";
import { fmtMoney, fmtQty } from "@/lib/format";
import { SearchableSelect, type PickOption } from "../dc/SearchableSelect";
import type { ReqVendorOpt } from "./RequisitionForm";

export type ConvertLine = {
  id: number; itemCode: string; itemName: string; uom: string | null; qty: number; rate: number | null; vendorId: number | null;
};

/** Approved requisition → DRAFT purchase order(s): one PO per vendor; every line needs a vendor. */
export function ConvertDialog({
  requisitionId, requisitionNumber, lines, vendors, defaultExpectedDate, today,
}: {
  requisitionId: number;
  requisitionNumber: string;
  lines: ConvertLine[];
  vendors: ReqVendorOpt[];
  defaultExpectedDate: string;
  today: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [expectedDate, setExpectedDate] = useState(defaultExpectedDate);
  const [rows, setRows] = useState(() => lines.map((l) => ({ lineId: l.id, vendorId: l.vendorId ? String(l.vendorId) : "", rate: l.rate !== null ? String(l.rate) : "" })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{ id: number; number: string; vendor: string }[] | null>(null);

  const vendorOptions: PickOption[] = useMemo(() => vendors.map((v) => ({ value: String(v.id), label: v.name, sub: [v.code, v.city].filter(Boolean).join(" · ") })), [vendors]);
  const vendorName = useMemo(() => new Map(vendors.map((v) => [String(v.id), v.name])), [vendors]);
  const setRow = (i: number, key: "vendorId" | "rate", value: string) => setRows((rs) => rs.map((r, idx) => (idx === i ? { ...r, [key]: value } : r)));
  const setAllVendors = (vendorId: string) => setRows((rs) => rs.map((r) => ({ ...r, vendorId: r.vendorId || vendorId })));

  const missing = rows.filter((r) => !r.vendorId).length;
  const groups = useMemo(() => {
    const m = new Map<string, { vendor: string; lines: number; amount: number }>();
    rows.forEach((r, i) => {
      if (!r.vendorId) return;
      const g = m.get(r.vendorId) ?? { vendor: vendorName.get(r.vendorId) ?? "Vendor", lines: 0, amount: 0 };
      g.lines += 1;
      g.amount += lines[i].qty * (Number(r.rate) || 0);
      m.set(r.vendorId, g);
    });
    return [...m.values()];
  }, [rows, lines, vendorName]);

  async function convert() {
    setError("");
    if (missing) { setError(`Choose a vendor for ${missing} line${missing === 1 ? "" : "s"}`); return; }
    setBusy(true);
    try {
      const res = await fetch(`/api/requisitions/${requisitionId}/convert`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedDate, lines: rows }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not create the purchase orders");
      setCreated(Array.isArray(data.purchaseOrders) ? data.purchaseOrders : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the purchase orders");
    } finally {
      setBusy(false);
    }
  }

  function close() {
    setOpen(false);
    if (created) router.refresh();
  }

  return (
    <>
      <Button variant="success" onClick={() => setOpen(true)}><ShoppingCart className="h-3.5 w-3.5" /> Raise purchase order</Button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/40 p-4 sm:p-10" role="dialog" aria-modal="true" aria-labelledby="req-convert-title">
          <div className="w-full max-w-4xl rounded-xl bg-white shadow-xl ring-1 ring-slate-200">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
              <h2 id="req-convert-title" className="text-sm font-semibold text-slate-800">Raise purchase order(s) from {requisitionNumber}</h2>
              <button type="button" onClick={close} aria-label="Close" className="rounded p-1 text-slate-400 hover:bg-slate-100"><X className="h-4 w-4" /></button>
            </div>

            {created ? (
              <div className="space-y-3 p-5">
                <p className="flex items-center gap-2 text-sm font-medium text-emerald-700"><CheckCircle2 className="h-4 w-4" /> {created.length} draft purchase order{created.length === 1 ? "" : "s"} created</p>
                <ul className="divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
                  {created.map((po) => (
                    <li key={po.id} className="flex items-center justify-between px-3 py-2 text-sm">
                      <span><Link href={`/purchase-orders/${po.id}`} className="font-medium text-indigo-700 hover:underline">{po.number}</Link> · {po.vendor}</span>
                      <Link href={`/purchase-orders/${po.id}`} className="text-xs text-indigo-600 hover:underline">Open →</Link>
                    </li>
                  ))}
                </ul>
                <p className="text-xs text-slate-500">Review each draft (terms, rates, delivery) and send it to the vendor from the purchase order page.</p>
                <div className="flex justify-end"><Button onClick={close}>Done</Button></div>
              </div>
            ) : (
              <>
                <div className="space-y-4 p-5">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field label="Expected delivery" hint="Defaults to the required-by date">
                      <Input type="date" min={today} value={expectedDate} onChange={(e) => setExpectedDate(e.target.value)} />
                    </Field>
                    {missing > 0 && (
                      <Field label={`Vendor for the ${missing} line${missing === 1 ? "" : "s"} without one`}>
                        <SearchableSelect options={vendorOptions} value="" onChange={setAllVendors} ariaLabel="Vendor for lines without one" placeholder="Pick a vendor to fill the blanks…" />
                      </Field>
                    )}
                  </div>
                  <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
                    <table className="w-full min-w-[720px] border-collapse text-sm">
                      <thead>
                        <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                          <th className="px-2 py-2 text-left font-semibold">Item</th>
                          <th className="px-2 py-2 text-right font-semibold">Qty</th>
                          <th className="w-64 px-2 py-2 text-left font-semibold">Vendor *</th>
                          <th className="w-32 px-2 py-2 text-right font-semibold">Rate</th>
                          <th className="w-28 px-2 py-2 text-right font-semibold">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {lines.map((l, i) => (
                          <tr key={l.id} className={!rows[i].vendorId ? "bg-amber-50/50" : undefined}>
                            <td className="px-2 py-1.5">
                              <div className="font-medium text-slate-800">{l.itemName}</div>
                              <div className="text-[11px] text-slate-400">{l.itemCode}</div>
                            </td>
                            <td className="px-2 py-1.5 text-right tabular-nums">{fmtQty(l.qty)} {l.uom ?? ""}</td>
                            <td className="px-2 py-1.5">
                              <SearchableSelect options={vendorOptions} value={rows[i].vendorId} required onChange={(id) => setRow(i, "vendorId", id)}
                                ariaLabel={`Vendor for ${l.itemCode}`} placeholder="Choose vendor…" inputClassName="!py-1.5" />
                            </td>
                            <td className="px-2 py-1.5">
                              <Input type="number" step="any" min="0" value={rows[i].rate} onChange={(e) => setRow(i, "rate", e.target.value)} className="!py-1.5 text-right" aria-label={`Rate for ${l.itemCode}`} />
                            </td>
                            <td className="px-2 py-1.5 text-right tabular-nums">{fmtMoney(l.qty * (Number(rows[i].rate) || 0))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {groups.length > 0 && (
                    <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
                      <span className="font-semibold text-slate-700">Will create {groups.length} draft PO{groups.length === 1 ? "" : "s"}:</span>{" "}
                      {groups.map((g) => `${g.vendor} (${g.lines} line${g.lines === 1 ? "" : "s"}, ${fmtMoney(g.amount)} before GST)`).join(" · ")}
                    </div>
                  )}
                  {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
                </div>
                <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
                  <Button variant="secondary" onClick={close}>Cancel</Button>
                  <Button variant="success" disabled={busy || missing > 0} onClick={() => void convert()}>{busy ? "Creating…" : "Create purchase order(s)"}</Button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
