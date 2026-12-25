"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, ShoppingCart, X } from "lucide-react";
import { Button, Field, Input } from "@/components/ui";
import { fmtMoney, fmtQty } from "@/lib/format";
import { SearchableSelect, type PickOption } from "@/components/dc/SearchableSelect";

export type ConvertPanelLine = {
  id: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  qty: number;
  /** Already on purchase orders (PurchaseRequisitionLine.orderedQty). */
  ordered: number;
  estRate: number | null;
  purchaseRate: number | null;
  /** The line's vendor, else the preferred price-list vendor, else Item.preferredVendorId (active suppliers only). */
  vendorId: number | null;
};
export type ConvertVendorOpt = { id: number; code: string; name: string; city: string | null };
/** Vendor price list per "itemId:partyId": a valid last rate (or null) and the MOQ. */
export type ConvertTerms = Record<string, { rate: number | null; moq: number | null }>;

type Row = { lineId: number; qty: string; vendorId: string; rate: string; rateAuto: boolean };

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Approved requisition → DRAFT purchase order(s), one per vendor (round 3 · B1). Each line orders its
 * remaining quantity by default; lower it to order in parts (0 leaves the line for later). The rate
 * defaults to the vendor's valid price-list rate, else the estimated rate, else the item's purchase
 * rate. A quantity below the vendor's MOQ is flagged, not blocked.
 */
export function ConvertPanel({
  requisitionId, requisitionNumber, lines, vendors, terms, defaultExpectedDate, today, blockedBy,
}: {
  requisitionId: number;
  requisitionNumber: string;
  lines: ConvertPanelLine[];
  vendors: ConvertVendorOpt[];
  terms: ConvertTerms;
  defaultExpectedDate: string;
  today: string;
  /** An open RFQ number: converting is blocked until it is awarded or cancelled. */
  blockedBy: string | null;
}) {
  const router = useRouter();
  const open0 = lines.filter((l) => r3(l.qty - l.ordered) > 0);
  const rateFor = (l: ConvertPanelLine, vendorId: string) => {
    const listed = vendorId ? terms[`${l.itemId}:${vendorId}`]?.rate ?? null : null;
    const rate = listed ?? l.estRate ?? l.purchaseRate ?? 0;
    return String(rate);
  };
  const [show, setShow] = useState(false);
  const [expectedDate, setExpectedDate] = useState(defaultExpectedDate);
  const [rows, setRows] = useState<Row[]>(() => open0.map((l) => {
    const vendorId = l.vendorId ? String(l.vendorId) : "";
    return { lineId: l.id, qty: String(r3(l.qty - l.ordered)), vendorId, rate: rateFor(l, vendorId), rateAuto: true };
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{ purchaseOrders: { id: number; number: string; vendor: string }[]; fullyOrdered: boolean; warnings: string[] } | null>(null);

  const vendorOptions: PickOption[] = useMemo(() => vendors.map((v) => ({ value: String(v.id), label: v.name, sub: [v.code, v.city].filter(Boolean).join(" · ") })), [vendors]);
  const vendorName = useMemo(() => new Map(vendors.map((v) => [String(v.id), v.name])), [vendors]);

  const setRow = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, idx) => {
    if (idx !== i) return r;
    const next = { ...r, ...patch };
    if (patch.vendorId !== undefined && r.rateAuto) next.rate = rateFor(open0[i], patch.vendorId);
    if (patch.rate !== undefined) next.rateAuto = false;
    return next;
  }));
  const fillVendors = (vendorId: string) => setRows((rs) => rs.map((r, i) => (r.vendorId ? r : { ...r, vendorId, rate: r.rateAuto ? rateFor(open0[i], vendorId) : r.rate })));

  const ordering = rows.map((r, i) => ({ row: r, line: open0[i], qty: Number(r.qty) || 0 }));
  const active = ordering.filter((o) => o.qty > 0);
  const missing = active.filter((o) => !o.row.vendorId).length;
  const tooMuch = ordering.filter((o) => o.qty > r3(o.line.qty - o.line.ordered) + 0.0005 || o.qty < 0);
  // One PO per vendor: plain render-time work (`active` is new every render, so a useMemo here never hit).
  const byVendor = new Map<string, { vendor: string; lines: number; amount: number }>();
  for (const o of active) {
    if (!o.row.vendorId) continue;
    const g = byVendor.get(o.row.vendorId) ?? { vendor: vendorName.get(o.row.vendorId) ?? "Vendor", lines: 0, amount: 0 };
    g.lines += 1;
    g.amount += o.qty * (Number(o.row.rate) || 0);
    byVendor.set(o.row.vendorId, g);
  }
  const groups = [...byVendor.values()];
  const partial = active.length < open0.length || active.some((o) => o.qty < r3(o.line.qty - o.line.ordered) - 0.0005);

  async function convert() {
    setError("");
    if (!active.length) { setError("Enter a quantity on at least one line"); return; }
    if (missing) { setError(`Choose a vendor for ${missing} line${missing === 1 ? "" : "s"}`); return; }
    if (tooMuch.length) { setError(`${tooMuch[0].line.itemCode}: more than what is left to order`); return; }
    setBusy(true);
    try {
      const res = await fetch(`/api/requisitions/${requisitionId}/convert`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedDate,
          lines: ordering.map((o) => ({ lineId: o.row.lineId, qty: o.qty, vendorId: o.qty > 0 ? o.row.vendorId || null : null, rate: o.qty > 0 ? o.row.rate : null })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not create the purchase orders");
      setCreated({
        purchaseOrders: Array.isArray(data.purchaseOrders) ? data.purchaseOrders : [],
        fullyOrdered: Boolean(data.fullyOrdered),
        warnings: Array.isArray(data.warnings) ? data.warnings : [],
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the purchase orders");
    } finally {
      setBusy(false);
    }
  }

  function close() {
    setShow(false);
    if (created) router.refresh();
  }

  if (!open0.length) return null;
  return (
    <>
      <Button variant="success" onClick={() => setShow(true)} disabled={Boolean(blockedBy)} title={blockedBy ? `RFQ ${blockedBy} is open` : undefined}>
        <ShoppingCart className="h-3.5 w-3.5" /> Raise purchase order
      </Button>
      {show && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/40 p-4 sm:p-10" role="dialog" aria-modal="true" aria-labelledby="req-convert-title">
          <div className="w-full max-w-5xl rounded-xl bg-white shadow-xl ring-1 ring-slate-200">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
              <h2 id="req-convert-title" className="text-sm font-semibold text-slate-800">Raise purchase order(s) from {requisitionNumber}</h2>
              <button type="button" onClick={close} aria-label="Close" className="rounded p-1 text-slate-400 hover:bg-slate-100"><X className="h-4 w-4" /></button>
            </div>

            {created ? (
              <div className="space-y-3 p-5">
                <p className="flex items-center gap-2 text-sm font-medium text-emerald-700">
                  <CheckCircle2 className="h-4 w-4" /> {created.purchaseOrders.length} draft purchase order{created.purchaseOrders.length === 1 ? "" : "s"} created
                  {created.fullyOrdered ? " — the requisition is fully ordered" : " — the rest stays open for a later order"}
                </p>
                <ul className="divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
                  {created.purchaseOrders.map((po) => (
                    <li key={po.id} className="flex items-center justify-between px-3 py-2 text-sm">
                      <span><Link href={`/purchase-orders/${po.id}`} className="font-medium text-indigo-700 hover:underline">{po.number}</Link> · {po.vendor}</span>
                      <Link href={`/purchase-orders/${po.id}`} className="text-xs text-indigo-600 hover:underline">Open →</Link>
                    </li>
                  ))}
                </ul>
                {created.warnings.length > 0 && (
                  <ul className="space-y-1 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
                    {created.warnings.map((w) => <li key={w}>{w}</li>)}
                  </ul>
                )}
                <p className="text-xs text-slate-500">Review each draft (terms, rates, delivery) and submit it for approval from the purchase order page.</p>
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
                        <SearchableSelect options={vendorOptions} value="" onChange={fillVendors} ariaLabel="Vendor for lines without one" placeholder="Pick a vendor to fill the blanks…" />
                      </Field>
                    )}
                  </div>
                  <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
                    <table className="w-full min-w-[860px] border-collapse text-sm">
                      <thead>
                        <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                          <th className="px-2 py-2 text-left font-semibold">Item</th>
                          <th className="px-2 py-2 text-right font-semibold">Left to order</th>
                          <th className="w-28 px-2 py-2 text-right font-semibold">Order now</th>
                          <th className="w-64 px-2 py-2 text-left font-semibold">Vendor *</th>
                          <th className="w-32 px-2 py-2 text-right font-semibold">Rate</th>
                          <th className="w-28 px-2 py-2 text-right font-semibold">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {ordering.map(({ row, line, qty }, i) => {
                          const left = r3(line.qty - line.ordered);
                          const moq = row.vendorId ? terms[`${line.itemId}:${row.vendorId}`]?.moq ?? null : null;
                          const belowMoq = moq !== null && qty > 0 && qty < moq;
                          return (
                            <tr key={row.lineId} className={qty > 0 && !row.vendorId ? "bg-amber-50/50" : undefined}>
                              <td className="px-2 py-1.5">
                                <div className="font-medium text-slate-800">{line.itemName}</div>
                                <div className="text-[11px] text-slate-400">{line.itemCode}{line.ordered > 0 ? ` · ${fmtQty(line.ordered)} already ordered` : ""}</div>
                              </td>
                              <td className="px-2 py-1.5 text-right tabular-nums">{fmtQty(left)} {line.uom ?? ""}</td>
                              <td className="px-2 py-1.5">
                                <Input type="number" step="any" min="0" max={left} value={row.qty} onChange={(e) => setRow(i, { qty: e.target.value })}
                                  className="!py-1.5 text-right" aria-label={`Quantity to order for ${line.itemCode}`} />
                                {belowMoq && <div className="mt-0.5 text-[11px] font-medium text-amber-700">Below MOQ {fmtQty(moq)}</div>}
                              </td>
                              <td className="px-2 py-1.5">
                                <SearchableSelect options={vendorOptions} value={row.vendorId} required={qty > 0} onChange={(id) => setRow(i, { vendorId: id })}
                                  ariaLabel={`Vendor for ${line.itemCode}`} placeholder="Choose vendor…" inputClassName="!py-1.5" />
                              </td>
                              <td className="px-2 py-1.5">
                                <Input type="number" step="any" min="0" value={row.rate} onChange={(e) => setRow(i, { rate: e.target.value })}
                                  className="!py-1.5 text-right" aria-label={`Rate for ${line.itemCode}`} />
                              </td>
                              <td className="px-2 py-1.5 text-right tabular-nums">{fmtMoney(qty * (Number(row.rate) || 0))}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  {groups.length > 0 && (
                    <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
                      <span className="font-semibold text-slate-700">Will create {groups.length} draft PO{groups.length === 1 ? "" : "s"}:</span>{" "}
                      {groups.map((g) => `${g.vendor} (${g.lines} line${g.lines === 1 ? "" : "s"}, ${fmtMoney(g.amount)} before GST)`).join(" · ")}
                      {partial ? " · the rest stays open on the requisition" : ""}
                    </div>
                  )}
                  {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
                </div>
                <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
                  <Button variant="secondary" onClick={close}>Cancel</Button>
                  <Button variant="success" disabled={busy || missing > 0 || !active.length} onClick={() => void convert()}>{busy ? "Creating…" : "Create purchase order(s)"}</Button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
