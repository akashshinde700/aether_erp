"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Boxes, LoaderCircle, PackageMinus, PackagePlus, Pencil, Trash2, Undo2 } from "lucide-react";
import { Badge, Button, Field, Input, Select } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { fmtDate, fmtMoney, fmtQty } from "@/lib/format";
import { callApi, errorText } from "./api";
import { Dialog } from "./CallActions";

export type SpareRow = {
  id: number; itemId: number; itemCode: string; itemName: string; uom: string; tracked: boolean; qty: number; rate: number;
  amount: number; gstRate: number; isChargeable: boolean; warehouseId: number | null; warehouse: string | null;
  issuedAt: string | null; stockRefNo: string | null; remarks: string | null;
  /** Serial-tracked item: its serial numbers go back on the lot allocation page, not automatically. */
  serialTracked?: boolean;
};

type ReturnResult = { lotsReturned?: { lotNo: string; qty: number }[] };

type ItemOption = { id: number; code: string; name: string; uom: string; saleRate: number; tracked: boolean };
type Store = { id: number; code: string; name: string };
type StockRow = { itemId: number; warehouseId: number; qty: number };

type Props = {
  callId: number;
  callNumber: string;
  spares: SpareRow[];
  /** May add / change spare lines (desk, or the assigned engineer). */
  canEdit: boolean;
  /** Service desk: prices, chargeability, issue and return. */
  isDesk: boolean;
  /** The call is billed on a live invoice. */
  billed: boolean;
  invoiceNumber: string | null;
  defaultChargeable: boolean;
  items: ItemOption[];
  stores: Store[];
  stock: StockRow[];
  today: string;
  openedDay: string;
  lotsToAllocate: boolean;
};

type Draft = { itemId: string; qty: string; rate: string; isChargeable: boolean; warehouseId: string; remarks: string };

/** Spare parts on a call: request lines, price them, issue them from stores (stock out), return unused ones. */
export function SparesPanel(p: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft>({ itemId: "", qty: "1", rate: "", isChargeable: p.defaultChargeable, warehouseId: "", remarks: "" });
  const [editId, setEditId] = useState<number | null>(null);
  const [edit, setEdit] = useState<Draft | null>(null);
  const [issueOpen, setIssueOpen] = useState(false);
  const [issueDate, setIssueDate] = useState(p.today);
  const [issueStores, setIssueStores] = useState<Record<number, string>>({});
  const [returning, setReturning] = useState<SpareRow | null>(null);
  const [returnDate, setReturnDate] = useState(p.today);
  const [returnReason, setReturnReason] = useState("");
  const [notice, setNotice] = useState("");

  const itemById = useMemo(() => new Map(p.items.map((i) => [i.id, i])), [p.items]);
  const stockOf = (itemId: number, warehouseId: number) => p.stock.find((s) => s.itemId === itemId && s.warehouseId === warehouseId)?.qty ?? 0;
  const totalStock = (itemId: number) => p.stock.filter((s) => s.itemId === itemId).reduce((a, s) => a + s.qty, 0);
  const itemOptions = p.items.map((i) => ({
    value: i.id, label: `${i.code} · ${i.name}`,
    sub: `${fmtQty(totalStock(i.id))} ${i.uom} in stock${i.saleRate ? ` · ${fmtMoney(i.saleRate)}` : ""}`,
  }));
  const waiting = p.spares.filter((s) => !s.issuedAt);
  const chargeableTotal = p.spares.filter((s) => s.isChargeable).reduce((a, s) => a + s.amount, 0);

  async function send(key: string, url: string, method: "POST" | "PUT" | "DELETE", body?: Record<string, unknown>) {
    setBusy(key);
    setError("");
    setNotice("");
    try {
      const data = await callApi(url, method, body);
      router.refresh();
      return data;
    } catch (e) {
      setError(errorText(e));
      return null;
    } finally {
      setBusy("");
    }
  }

  async function add() {
    if (!draft.itemId) { setError("Pick the spare part"); return; }
    if (!(Number(draft.qty) > 0)) { setError("Enter a quantity greater than zero"); return; }
    const body: Record<string, unknown> = { itemId: draft.itemId, qty: draft.qty, warehouseId: draft.warehouseId || null, remarks: draft.remarks };
    if (p.isDesk) {
      if (draft.rate !== "") body.rate = draft.rate;
      body.isChargeable = draft.isChargeable;
    }
    if (await send("add", `/api/service-calls/${p.callId}/spares`, "POST", body)) {
      setDraft({ itemId: "", qty: "1", rate: "", isChargeable: p.defaultChargeable, warehouseId: "", remarks: "" });
      setAdding(false);
    }
  }

  async function saveEdit(s: SpareRow) {
    if (!edit) return;
    const body: Record<string, unknown> = { remarks: edit.remarks };
    if (!s.issuedAt) {
      if (!(Number(edit.qty) > 0)) { setError("Enter a quantity greater than zero"); return; }
      body.qty = edit.qty;
      body.warehouseId = edit.warehouseId || null;
    }
    if (p.isDesk) { body.rate = edit.rate || 0; body.isChargeable = edit.isChargeable; }
    if (await send(`edit${s.id}`, `/api/service-calls/${p.callId}/spares/${s.id}`, "PUT", body)) { setEditId(null); setEdit(null); }
  }

  async function remove(s: SpareRow) {
    if (!window.confirm(`Remove ${s.itemCode} (${fmtQty(s.qty)} ${s.uom}) from ${p.callNumber}?`)) return;
    await send(`del${s.id}`, `/api/service-calls/${p.callId}/spares/${s.id}`, "DELETE");
  }

  function openIssue() {
    const picks: Record<number, string> = {};
    for (const s of waiting) {
      if (s.warehouseId) { picks[s.id] = String(s.warehouseId); continue; }
      const best = [...p.stores].sort((a, b) => stockOf(s.itemId, b.id) - stockOf(s.itemId, a.id))[0];
      picks[s.id] = best && stockOf(s.itemId, best.id) > 0 ? String(best.id) : "";
    }
    setIssueStores(picks);
    setIssueDate(p.today);
    setError("");
    setIssueOpen(true);
  }

  const issueProblems = waiting.map((s) => {
    const wh = Number(issueStores[s.id] || 0);
    if (!wh) return `Pick the store for ${s.itemCode}`;
    const avail = stockOf(s.itemId, wh);
    return avail + 0.0005 < s.qty ? `${s.itemCode}: only ${fmtQty(avail)} ${s.uom} in that store` : null;
  }).filter((x): x is string => Boolean(x));

  async function issue() {
    const lines = waiting.map((s) => ({ partId: s.id, warehouseId: issueStores[s.id] || null }));
    if (await send("issue", `/api/service-calls/${p.callId}/spares/issue`, "POST", { lines, date: issueDate })) setIssueOpen(false);
  }

  async function doReturn() {
    if (!returning) return;
    const s = returning;
    const data = await send("return", `/api/service-calls/${p.callId}/spares/${s.id}/return`, "POST", { date: returnDate, reason: returnReason.trim() }) as ReturnResult | null;
    if (data) {
      setReturning(null);
      setReturnReason("");
      const lots = data.lotsReturned ?? [];
      setNotice(`${fmtQty(s.qty)} ${s.uom} of ${s.itemCode} returned to stores${lots.length ? ` · back to lot${lots.length === 1 ? "" : "s"} ${lots.map((l) => `${l.lotNo} (${fmtQty(l.qty)} ${s.uom})`).join(", ")}` : ""}.`);
    }
  }

  const lineEditable = (s: SpareRow) => p.canEdit && (!s.issuedAt ? true : p.isDesk && !(p.billed && s.isChargeable));

  return (
    <div>
      {p.spares.length === 0 ? (
        <p className="rounded-lg bg-slate-50 px-3 py-4 text-center text-sm text-slate-500 ring-1 ring-slate-200">
          No spares on this call.{p.canEdit ? " Add the parts used or needed; stores issues them against the call." : ""}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-slate-500">
                <th className="py-2 pr-3">Spare</th><th className="py-2 pr-3 text-right">Qty</th><th className="py-2 pr-3 text-right">Rate</th>
                <th className="py-2 pr-3 text-right">Amount</th><th className="py-2 pr-3">Billing</th><th className="py-2 pr-3">Stores</th><th className="py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {p.spares.map((s) => editId === s.id && edit ? (
                <tr key={s.id} className="bg-indigo-50/40 align-top">
                  <td className="py-2 pr-3"><span className="font-medium text-slate-800">{s.itemCode}</span><span className="block text-xs text-slate-500">{s.itemName}</span></td>
                  <td className="py-2 pr-3"><Input type="number" min={0} step="0.001" value={edit.qty} disabled={Boolean(s.issuedAt)} onChange={(e) => setEdit({ ...edit, qty: e.target.value })} className="w-24 text-right" aria-label="Quantity" /></td>
                  <td className="py-2 pr-3"><Input type="number" min={0} step="0.01" value={edit.rate} disabled={!p.isDesk} onChange={(e) => setEdit({ ...edit, rate: e.target.value })} className="w-28 text-right" aria-label="Rate" /></td>
                  <td className="py-2 pr-3 text-right tabular-nums">{fmtMoney((Number(edit.qty) || 0) * (Number(edit.rate) || 0))}</td>
                  <td className="py-2 pr-3">
                    <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" className="h-4 w-4 rounded border-slate-300" checked={edit.isChargeable} disabled={!p.isDesk || p.billed} onChange={(e) => setEdit({ ...edit, isChargeable: e.target.checked })} /> Chargeable</label>
                  </td>
                  <td className="py-2 pr-3">
                    <Select value={edit.warehouseId} disabled={Boolean(s.issuedAt)} onChange={(e) => setEdit({ ...edit, warehouseId: e.target.value })} aria-label="Store">
                      <option value="">Choose at issue</option>
                      {p.stores.map((w) => <option key={w.id} value={w.id}>{`${w.code} (${fmtQty(stockOf(s.itemId, w.id))})`}</option>)}
                    </Select>
                  </td>
                  <td className="whitespace-nowrap py-2 text-right">
                    <Button size="sm" onClick={() => void saveEdit(s)} disabled={busy !== ""}>{busy === `edit${s.id}` && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}Save</Button>
                    <Button size="sm" variant="ghost" onClick={() => { setEditId(null); setEdit(null); }} disabled={busy !== ""}>Back</Button>
                  </td>
                </tr>
              ) : (
                <tr key={s.id} className="align-top">
                  <td className="py-2 pr-3">
                    <span className="font-medium text-slate-800">{s.itemCode}</span>
                    <span className="block text-xs text-slate-500">{s.itemName}{s.remarks ? ` · ${s.remarks}` : ""}</span>
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{fmtQty(s.qty)} {s.uom}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{s.rate ? fmtMoney(s.rate) : <span className="text-amber-700">not set</span>}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{s.isChargeable ? fmtMoney(s.amount) : <span className="text-slate-400 line-through">{fmtMoney(s.amount)}</span>}</td>
                  <td className="py-2 pr-3">{s.isChargeable ? <Badge status="PENDING" label="Chargeable" /> : <Badge status="ACTIVE" label="No charge" />}</td>
                  <td className="py-2 pr-3 text-xs">
                    {s.issuedAt
                      ? <span className="text-emerald-700">Issued {fmtDate(s.issuedAt)}{s.warehouse ? ` from ${s.warehouse.split(" · ")[0]}` : ""}</span>
                      : <span className="text-amber-700">Waiting{s.warehouse ? ` · ${s.warehouse.split(" · ")[0]}` : ""}</span>}
                  </td>
                  <td className="whitespace-nowrap py-2 text-right">
                    {lineEditable(s) && (
                      <button type="button" className="relative rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700" title="Edit line" disabled={busy !== ""}
                        onClick={() => { setEditId(s.id); setEdit({ itemId: String(s.itemId), qty: String(s.qty), rate: String(s.rate), isChargeable: s.isChargeable, warehouseId: s.warehouseId ? String(s.warehouseId) : "", remarks: s.remarks ?? "" }); }}>
                        <Pencil className="h-4 w-4" aria-hidden="true" /><span className="sr-only">Edit line</span>
                      </button>
                    )}
                    {p.canEdit && !s.issuedAt && (
                      <button type="button" className="relative rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600" title="Remove line" disabled={busy !== ""} onClick={() => void remove(s)}>
                        {busy === `del${s.id}` ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Trash2 className="h-4 w-4" aria-hidden="true" />}<span className="sr-only">Remove line</span>
                      </button>
                    )}
                    {p.canEdit && p.isDesk && s.issuedAt && !(p.billed && s.isChargeable) && (
                      <button type="button" className="relative rounded p-1 text-slate-400 hover:bg-amber-50 hover:text-amber-700" title="Return unused to stores" disabled={busy !== ""}
                        onClick={() => { setError(""); setReturnDate(p.today); setReturning(s); }}>
                        <Undo2 className="h-4 w-4" aria-hidden="true" /><span className="sr-only">Return to stores</span>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="text-xs font-medium text-slate-600"><td className="pt-2" colSpan={3}>Chargeable spares</td><td className="pt-2 pr-3 text-right tabular-nums">{fmtMoney(chargeableTotal)}</td><td colSpan={3} /></tr>
            </tfoot>
          </table>
        </div>
      )}

      {p.billed && p.invoiceNumber && <p className="mt-2 text-xs text-slate-500">Chargeable spares are billed on {p.invoiceNumber}; changes need that invoice cancelled first.</p>}
      {error && !issueOpen && !returning && <p role="alert" className="mt-2 text-xs font-medium text-rose-600">{error}</p>}
      {notice && !error && <p role="status" className="mt-2 text-xs font-medium text-emerald-700">{notice}</p>}

      <div className="mt-3 flex flex-wrap gap-2">
        {p.canEdit && !adding && <Button variant="secondary" size="sm" onClick={() => { setError(""); setAdding(true); }}><PackagePlus className="h-4 w-4" aria-hidden="true" /> Add spare</Button>}
        {p.canEdit && p.isDesk && waiting.length > 0 && <Button size="sm" onClick={openIssue} disabled={busy !== ""}><PackageMinus className="h-4 w-4" aria-hidden="true" /> Issue from stores ({waiting.length})</Button>}
        {!p.isDesk && waiting.length > 0 && <span className="self-center text-xs text-slate-500">{waiting.length} line(s) waiting for stores to issue</span>}
        {p.lotsToAllocate && (
          // The "Lots & serials" section below the spares shows what each tracked spare drew from and allocates the rest.
          <a href="#lots" className="inline-flex items-center gap-1.5 self-center rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50">
            <Boxes className="h-4 w-4" aria-hidden="true" /> Lots &amp; serials below
          </a>
        )}
      </div>

      {adding && (
        <div className="mt-3 space-y-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200" onKeyDown={(e) => { if (e.key === "Escape" && !busy) setAdding(false); }}>
          <div className="grid gap-3 sm:grid-cols-6">
            <Field label="Spare part *" className="sm:col-span-3">
              <SearchSelect label="Spare part" value={draft.itemId} options={itemOptions} placeholder="Search item code or name"
                onChange={(v) => { const it = itemById.get(Number(v)); setDraft({ ...draft, itemId: v, rate: it?.saleRate ? String(it.saleRate) : draft.rate }); }} />
            </Field>
            <Field label="Qty *"><Input type="number" min={0} step="0.001" value={draft.qty} onChange={(e) => setDraft({ ...draft, qty: e.target.value })} /></Field>
            {p.isDesk && <Field label="Rate (₹)" hint="Default: sale rate"><Input type="number" min={0} step="0.01" value={draft.rate} onChange={(e) => setDraft({ ...draft, rate: e.target.value })} /></Field>}
            <Field label="Store">
              <Select value={draft.warehouseId} onChange={(e) => setDraft({ ...draft, warehouseId: e.target.value })}>
                <option value="">Choose at issue</option>
                {p.stores.map((w) => <option key={w.id} value={w.id}>{draft.itemId ? `${w.code} (${fmtQty(stockOf(Number(draft.itemId), w.id))})` : w.code}</option>)}
              </Select>
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Remarks"><Input value={draft.remarks} maxLength={300} onChange={(e) => setDraft({ ...draft, remarks: e.target.value })} placeholder="e.g. Replaced worn stud bolts" /></Field>
            {p.isDesk && (
              <label className="flex items-center gap-2 self-end pb-2 text-sm text-slate-700">
                <input type="checkbox" className="h-4 w-4 rounded border-slate-300" checked={draft.isChargeable} disabled={p.billed} onChange={(e) => setDraft({ ...draft, isChargeable: e.target.checked })} />
                Chargeable to the customer {p.defaultChargeable ? "" : "(covered by default)"}
              </label>
            )}
          </div>
          {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 ring-1 ring-rose-200">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setAdding(false)} disabled={busy !== ""}>Back</Button>
            <Button size="sm" onClick={() => void add()} disabled={busy !== ""}>{busy === "add" && <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />} Add spare</Button>
          </div>
        </div>
      )}

      {issueOpen && (
        <Dialog wide title={`Issue spares for ${p.callNumber}`} onClose={() => { if (!busy) setIssueOpen(false); }} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={() => setIssueOpen(false)} disabled={busy !== ""}>Back</Button>
            <Button onClick={() => void issue()} disabled={busy !== "" || issueProblems.length > 0}>
              {busy === "issue" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <PackageMinus className="h-4 w-4" aria-hidden="true" />} Issue {waiting.length} line(s)
            </Button>
          </>}>
          <p>Stock goes out of the chosen store against {p.callNumber} and the cost of the spares is booked. Unused parts can be returned later.</p>
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500"><tr><th className="px-3 py-2">Spare</th><th className="px-3 py-2 text-right">Qty</th><th className="px-3 py-2">From store</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {waiting.map((s) => {
                  const wh = Number(issueStores[s.id] || 0);
                  const short = wh > 0 && stockOf(s.itemId, wh) + 0.0005 < s.qty;
                  return (
                    <tr key={s.id}>
                      <td className="px-3 py-2"><b className="font-medium text-slate-800">{s.itemCode}</b> <span className="text-slate-500">{s.itemName}</span>{s.tracked && <span className="ml-1 text-[11px] text-indigo-600">lot / serial tracked</span>}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{fmtQty(s.qty)} {s.uom}</td>
                      <td className="px-3 py-2">
                        <Select value={issueStores[s.id] ?? ""} onChange={(e) => setIssueStores({ ...issueStores, [s.id]: e.target.value })} aria-label={`Store for ${s.itemCode}`}>
                          <option value="">Pick a store</option>
                          {p.stores.map((w) => <option key={w.id} value={w.id}>{`${w.code} · ${fmtQty(stockOf(s.itemId, w.id))} ${s.uom} available`}</option>)}
                        </Select>
                        {short && <span className="mt-1 block text-[11px] font-medium text-rose-600">Not enough stock in this store</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Field label="Issue date"><Input type="date" value={issueDate} min={p.openedDay} max={p.today} onChange={(e) => setIssueDate(e.target.value)} /></Field>
          {issueProblems.length > 0 && <ul className="list-inside list-disc text-xs text-amber-800">{issueProblems.map((x) => <li key={x}>{x}</li>)}</ul>}
        </Dialog>
      )}

      {returning && (
        <Dialog title={`Return ${returning.itemCode} to stores`} onClose={() => { if (!busy) setReturning(null); }} busy={busy !== ""} error={error}
          footer={<>
            <Button variant="ghost" onClick={() => setReturning(null)} disabled={busy !== ""}>Back</Button>
            <Button onClick={() => void doReturn()} disabled={busy !== ""}>{busy === "return" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Undo2 className="h-4 w-4" aria-hidden="true" />} Return {fmtQty(returning.qty)} {returning.uom}</Button>
          </>}>
          <p>{fmtQty(returning.qty)} {returning.uom} go back into {returning.warehouse ?? "the store it came from"} and the cost booked at issue is reversed.</p>
          {returning.tracked && (returning.serialTracked ? (
            <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-amber-200">
              Serial-tracked part: if its serial numbers are allocated to this call, return them to the lot on the{" "}
              <Link href={`/lots/allocate?refType=SERVICE&refId=${p.callId}`} className="font-medium underline">lot allocation page</Link> first.
            </p>
          ) : (
            <p className="text-xs text-slate-600">Lots allocated to this call beyond what stays issued go back to their lots automatically (latest allocation first).</p>
          ))}
          <p className="text-xs text-slate-500">The line then waits for stores again — remove it if the part is not needed, so the call can be closed.</p>
          <Field label="Return date"><Input type="date" value={returnDate} min={returning.issuedAt?.slice(0, 10)} max={p.today} onChange={(e) => setReturnDate(e.target.value)} /></Field>
          <Field label="Reason (optional)"><Input value={returnReason} maxLength={300} onChange={(e) => setReturnReason(e.target.value)} placeholder="e.g. Not needed — gasket alone fixed the leak" /></Field>
        </Dialog>
      )}
    </div>
  );
}
