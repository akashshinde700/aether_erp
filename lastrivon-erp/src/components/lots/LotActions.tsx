"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRightLeft, Ban, CircleCheckBig, CircleX, LockOpen, Pencil, PauseCircle, SlidersHorizontal, Trash2 } from "lucide-react";
import { Button, Input, Select, Textarea, cn } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";
import { expiryFrom, listPreview } from "@/lib/lots";
import { LotDialog } from "./LotDialog";
import { EMPTY_SERIALS, SerialInput, resolveSerials, type SerialSpec } from "./SerialInput";
import { useLotApi } from "./useLotApi";

export type LotActionLot = {
  id: number; lotNo: string; status: string; itemCode: string; uom: string; qcRequired: boolean; serialMode: boolean;
  mfgDate: string | null; expiryDate: string | null; supplierLotNo: string | null; remarks: string | null; shelfLifeDays: number | null;
  receivedDay: string; qtyAvailable: number; expired: boolean; voidable: boolean; sourceNo: string | null; children: number;
  homeWarehouseId: number | null;
};
export type LotActionQc = { id: number; number: string; result: string; date: string };
export type LotActionBalance = { warehouseId: number; code: string; qty: number };
export type LotActionSerial = { id: number; serialNo: string; warehouseId: number | null };

type Kind = "release" | "reject" | "hold" | "recall" | "unhold" | "adjust" | "transfer" | "edit" | "void";

const day = (v: string | null | undefined) => (v ? v.slice(0, 10) : "");

function SerialChecks({ serials, chosen, onChange, label }: { serials: LotActionSerial[]; chosen: number[]; onChange: (ids: number[]) => void; label: string }) {
  if (!serials.length) return <p className="text-xs text-slate-500">No serials of this lot are in stock in this warehouse.</p>;
  return (
    <fieldset>
      <legend className="mb-1 text-[11px] font-medium text-slate-600">{label} ({chosen.length} selected)</legend>
      <div className="flex max-h-40 flex-wrap gap-1 overflow-y-auto">
        {serials.map((s) => {
          const on = chosen.includes(s.id);
          return (
            <label key={s.id} className={cn("relative inline-flex cursor-pointer items-center rounded px-1.5 py-0.5 font-mono text-[11px] ring-1 focus-within:ring-2 focus-within:ring-indigo-300",
              on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-200 hover:bg-indigo-50")}>
              <input type="checkbox" className="sr-only" checked={on} onChange={() => onChange(on ? chosen.filter((x) => x !== s.id) : [...chosen, s.id])} />
              {s.serialNo}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/** Actions a lot's status allows (the server enforces the same machine and answers 409 otherwise). */
export function LotActions({ lot, qcOptions, balances, warehouses, serials, today }: {
  lot: LotActionLot; qcOptions: LotActionQc[]; balances: LotActionBalance[]; warehouses: { id: number; code: string }[];
  serials: LotActionSerial[]; today: string;
}) {
  const router = useRouter();
  const [kind, setKind] = useState<Kind | null>(null);
  const [reason, setReason] = useState("");
  const [qcId, setQcId] = useState("");
  const [downstream, setDownstream] = useState(false);
  const [direction, setDirection] = useState<"add" | "remove">("remove");
  const [qty, setQty] = useState("");
  const [whId, setWhId] = useState("");
  const [toWhId, setToWhId] = useState("");
  const [date, setDate] = useState(today);
  const [serialIds, setSerialIds] = useState<number[]>([]);
  const [newSerials, setNewSerials] = useState<SerialSpec>({ ...EMPTY_SERIALS });
  const [edit, setEdit] = useState({ supplierLotNo: "", mfgDate: "", expiryDate: "", remarks: "" });
  const [confirmVoid, setConfirmVoid] = useState("");
  const [tried, setTried] = useState(false);
  const { busy, error, setError, send } = useLotApi();

  const s = lot.status;
  const passQcs = qcOptions.filter((q) => q.result === "PASS");
  const stocked = balances.filter((b) => b.qty > 0);
  const can = {
    release: (s === "QUARANTINE" || s === "REJECTED") && !lot.expired,
    reject: ["QUARANTINE", "RELEASED", "ON_HOLD", "EXPIRED"].includes(s),
    hold: s === "RELEASED" || s === "QUARANTINE",
    recall: lot.children > 0 && ["CONSUMED", "ON_HOLD", "EXPIRED"].includes(s),
    unhold: s === "ON_HOLD",
    transfer: stocked.length > 0,
  };

  function open(k: Kind) {
    setKind(k);
    setTried(false);
    setError("");
    setReason("");
    setDownstream(k === "recall");
    setQty("");
    setDate(today);
    setSerialIds([]);
    setNewSerials({ ...EMPTY_SERIALS });
    setConfirmVoid("");
    const only = stocked.length === 1 ? String(stocked[0].warehouseId) : "";
    setWhId(only || (lot.homeWarehouseId ? String(lot.homeWarehouseId) : ""));
    setToWhId("");
    setDirection(lot.qtyAvailable > 0 ? "remove" : "add");
    if (k === "release") setQcId(passQcs[0] ? String(passQcs[0].id) : "");
    if (k === "reject") setQcId(qcOptions.find((q) => q.result === "FAIL") ? String(qcOptions.find((q) => q.result === "FAIL")!.id) : "");
    if (k === "edit") setEdit({ supplierLotNo: lot.supplierLotNo ?? "", mfgDate: day(lot.mfgDate), expiryDate: day(lot.expiryDate), remarks: lot.remarks ?? "" });
  }
  const close = () => { if (!busy) setKind(null); };

  const whSerials = (id: string) => serials.filter((x) => String(x.warehouseId) === id);
  const qtyN = Number(qty);

  // ── per-action validation (mirrors the server) ──
  let problem: string | null = null;
  if (kind === "release") {
    if (lot.qcRequired && !qcId) problem = passQcs.length ? "Select the passed quality check" : `Record a PASS quality check for ${lot.sourceNo ?? "this lot"} first`;
    else if (s === "REJECTED" && !qcId && !reason.trim()) problem = "Give a reason to release a rejected lot";
  } else if (kind === "reject" || kind === "hold" || kind === "recall" || kind === "unhold" || kind === "void") {
    if (!reason.trim()) problem = "Give the reason";
    else if (kind === "void" && confirmVoid.trim().toUpperCase() !== lot.lotNo.toUpperCase()) problem = `Type ${lot.lotNo} to confirm`;
  } else if (kind === "adjust") {
    const units = lot.serialMode && direction === "remove" ? serialIds.length : qtyN;
    if (!reason.trim()) problem = "Give the reason for the adjustment";
    else if (!(units > 0)) problem = lot.serialMode && direction === "remove" ? "Select the serials to remove" : "Enter a quantity greater than zero";
    else if (!whId) problem = "Pick the warehouse";
    else if (date > today) problem = "The date cannot be in the future";
    else if (direction === "remove" && units > (balances.find((b) => String(b.warehouseId) === whId)?.qty ?? 0) + 0.0005) problem = "More than the lot holds in this warehouse";
    else if (direction === "add" && lot.serialMode) problem = resolveSerials(newSerials, qtyN).problem;
  } else if (kind === "transfer") {
    const units = lot.serialMode ? serialIds.length : qtyN;
    if (!whId) problem = "Pick the warehouse to move from";
    else if (!toWhId || toWhId === whId) problem = "Pick a different destination warehouse";
    else if (!(units > 0)) problem = lot.serialMode ? "Select the serials to move" : "Enter a quantity greater than zero";
    else if (units > (balances.find((b) => String(b.warehouseId) === whId)?.qty ?? 0) + 0.0005) problem = "More than the lot holds in this warehouse";
    else if (date > today) problem = "The date cannot be in the future";
  } else if (kind === "edit") {
    if (edit.mfgDate && edit.mfgDate > lot.receivedDay) problem = `The mfg date cannot be after the receipt date (${fmtDate(lot.receivedDay)})`;
    else if (edit.mfgDate && edit.expiryDate && edit.expiryDate <= edit.mfgDate) problem = "The expiry date must be after the mfg date";
    else if (lot.shelfLifeDays && !edit.mfgDate && !edit.expiryDate) problem = `${lot.itemCode} has a shelf life: keep an mfg date or an expiry date`;
  }

  async function submit() {
    setTried(true);
    if (problem || !kind) return;
    const base = `/api/lots/${lot.id}`;
    let done: Record<string, unknown> | null = null;
    if (kind === "release") done = await send(`${base}/release`, { qualityCheckId: qcId || null, reason: reason.trim() });
    else if (kind === "reject") done = await send(`${base}/reject`, { qualityCheckId: qcId || null, reason: reason.trim() });
    else if (kind === "hold" || kind === "recall") done = await send(`${base}/hold`, { reason: reason.trim(), downstream: kind === "recall" || downstream });
    else if (kind === "unhold") done = await send(`${base}/unhold`, { reason: reason.trim() });
    else if (kind === "adjust") {
      const add = direction === "add";
      const serial = add && lot.serialMode ? resolveSerials(newSerials, qtyN) : null;
      done = await send(`${base}/adjust`, {
        qty: add ? qtyN : -(lot.serialMode ? serialIds.length : qtyN), reason: reason.trim(), warehouseId: Number(whId), date,
        serialNos: serial?.serialNos ?? [], autoSerials: serial?.autoSerials ?? false, serialIds: !add && lot.serialMode ? serialIds : [],
      });
    } else if (kind === "transfer") {
      done = await send(`${base}/transfer`, {
        fromWarehouseId: Number(whId), toWarehouseId: Number(toWhId), qty: lot.serialMode ? serialIds.length : qtyN, date, reason: reason.trim(),
        serialIds: lot.serialMode ? serialIds : [],
      });
    } else if (kind === "edit") done = await send(base, edit, "PUT");
    else if (kind === "void") {
      done = await send(`${base}/void`, { reason: reason.trim() });
      if (done) { router.push("/lots"); return; }
    }
    if (done) setKind(null);
  }

  const reasonField = (placeholder: string, required = true) => (
    <label className="block">
      <span className="mb-1 block text-[11px] font-medium text-slate-600">Reason{required ? " *" : ""}</span>
      <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={placeholder} />
    </label>
  );
  const shownError = error || (tried && problem) || "";
  const autoExpiry = kind === "edit" && !edit.expiryDate && edit.mfgDate ? expiryFrom(new Date(`${edit.mfgDate}T00:00:00.000Z`), lot.shelfLifeDays) : null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {can.release && <Button size="sm" variant="success" onClick={() => open("release")}><CircleCheckBig className="h-3.5 w-3.5" aria-hidden /> Release</Button>}
      {can.hold && <Button size="sm" variant="secondary" onClick={() => open("hold")}><PauseCircle className="h-3.5 w-3.5" aria-hidden /> Hold</Button>}
      {can.unhold && <Button size="sm" variant="secondary" onClick={() => open("unhold")}><LockOpen className="h-3.5 w-3.5" aria-hidden /> Unhold</Button>}
      {can.recall && <Button size="sm" variant="secondary" onClick={() => open("recall")}><Ban className="h-3.5 w-3.5" aria-hidden /> Recall downstream</Button>}
      {can.reject && <Button size="sm" variant="danger" onClick={() => open("reject")}><CircleX className="h-3.5 w-3.5" aria-hidden /> Reject</Button>}
      <Button size="sm" variant="secondary" onClick={() => open("adjust")}><SlidersHorizontal className="h-3.5 w-3.5" aria-hidden /> Adjust</Button>
      {can.transfer && <Button size="sm" variant="secondary" onClick={() => open("transfer")}><ArrowRightLeft className="h-3.5 w-3.5" aria-hidden /> Move</Button>}
      <Button size="sm" variant="ghost" onClick={() => open("edit")}><Pencil className="h-3.5 w-3.5" aria-hidden /> Edit</Button>
      {lot.voidable && <Button size="sm" variant="ghost" onClick={() => open("void")}><Trash2 className="h-3.5 w-3.5" aria-hidden /> Void</Button>}

      <LotDialog open={kind === "release"} onClose={close} onSubmit={submit} busy={busy} error={shownError} submitVariant="success" submitLabel="Release lot"
        title={`Release lot ${lot.lotNo}`} subtitle={s === "REJECTED" ? "Release after re-inspection" : "Make the lot available for issues and dispatches"}>
        <label className="block">
          <span className="mb-1 block text-[11px] font-medium text-slate-600">Quality check{lot.qcRequired ? " *" : ""}</span>
          <Select value={qcId} onChange={(e) => setQcId(e.target.value)}>
            <option value="">{lot.qcRequired ? "Select a passed check…" : "None"}</option>
            {qcOptions.map((q) => <option key={q.id} value={q.id} disabled={q.result !== "PASS"}>{q.number} · {q.result} · {fmtDate(q.date)}</option>)}
          </Select>
          {lot.qcRequired && !passQcs.length && (
            <span className="mt-1 block text-[11px] text-amber-700">{lot.itemCode} needs a passed check against {lot.sourceNo ?? "the lot's source"}. Record it in Quality, then release.</span>
          )}
        </label>
        {reasonField(s === "REJECTED" ? "Re-inspection result" : "Optional note", s === "REJECTED" && !qcId)}
      </LotDialog>

      <LotDialog open={kind === "reject"} onClose={close} onSubmit={submit} busy={busy} error={shownError} submitVariant="danger" submitLabel="Reject lot"
        title={`Reject lot ${lot.lotNo}`} subtitle="Rejected lots cannot be issued, consumed or dispatched">
        {qcOptions.length > 0 && (
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">Quality check</span>
            <Select value={qcId} onChange={(e) => setQcId(e.target.value)}>
              <option value="">None</option>
              {qcOptions.map((q) => <option key={q.id} value={q.id}>{q.number} · {q.result} · {fmtDate(q.date)}</option>)}
            </Select>
          </label>
        )}
        {reasonField("e.g. Hardness out of spec; return to supplier")}
        <p className="text-[11px] text-slate-500">Return the stock to the supplier or scrap it with an adjustment. A passed re-inspection can release it again.</p>
      </LotDialog>

      <LotDialog open={kind === "hold" || kind === "recall"} onClose={close} onSubmit={submit} busy={busy} error={shownError} submitLabel={kind === "recall" ? "Hold downstream lots" : "Put on hold"}
        title={kind === "recall" ? `Recall lots made from ${lot.lotNo}` : `Hold lot ${lot.lotNo}`}
        subtitle={kind === "recall" ? `${lot.children} lot${lot.children === 1 ? "" : "s"} were made from this lot` : "Blocks issues, consumption and dispatch until it is taken off hold"}>
        {reasonField("e.g. Supplier recall notice; MTC mismatch")}
        {kind === "hold" && lot.children > 0 && (
          <label className="flex items-start gap-2 text-xs text-slate-700">
            <input type="checkbox" checked={downstream} onChange={(e) => setDownstream(e.target.checked)} className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
            <span>Also hold every lot made from this lot ({lot.children} direct, plus anything made from those) — a downstream recall.</span>
          </label>
        )}
      </LotDialog>

      <LotDialog open={kind === "unhold"} onClose={close} onSubmit={submit} busy={busy} error={shownError} submitLabel="Take off hold"
        title={`Take lot ${lot.lotNo} off hold`} subtitle="It goes back to the status it had before the hold">
        {reasonField("e.g. Investigation closed, material OK")}
      </LotDialog>

      <LotDialog open={kind === "adjust"} onClose={close} onSubmit={submit} busy={busy} error={shownError} submitLabel="Save adjustment"
        title={`Adjust lot ${lot.lotNo}`} subtitle="Corrects the lot balance only; the stock ledger is not changed">
        <div role="radiogroup" aria-label="Adjustment direction" className="inline-flex rounded-md bg-slate-100 p-0.5">
          {(["remove", "add"] as const).map((d) => (
            <label key={d} className={cn("relative cursor-pointer rounded px-3 py-1 text-xs font-medium focus-within:ring-2 focus-within:ring-indigo-300", direction === d ? "bg-white text-slate-900 shadow" : "text-slate-600")}>
              <input type="radio" className="sr-only" name="adjust-direction" checked={direction === d} onChange={() => { setDirection(d); setSerialIds([]); }} />
              {d === "remove" ? "Remove (scrap / loss)" : "Add (found / correction)"}
            </label>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">Warehouse *</span>
            <Select value={whId} onChange={(e) => { setWhId(e.target.value); setSerialIds([]); }}>
              <option value="">Select…</option>
              {(direction === "remove" ? stocked.map((b) => ({ id: b.warehouseId, code: `${b.code} (${fmtQty(b.qty)} ${lot.uom})` })) : warehouses).map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}
            </Select>
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">Date *</span>
            <Input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
          </label>
          {!(lot.serialMode && direction === "remove") && (
            <label className="block">
              <span className="mb-1 block text-[11px] font-medium text-slate-600">Quantity ({lot.uom}) *</span>
              <Input type="number" min="0" step={lot.serialMode ? "1" : "any"} value={qty} onChange={(e) => setQty(e.target.value)} />
            </label>
          )}
        </div>
        {lot.serialMode && direction === "remove" && whId && <SerialChecks serials={whSerials(whId)} chosen={serialIds} onChange={setSerialIds} label="Serials to scrap" />}
        {lot.serialMode && direction === "add" && <SerialInput value={newSerials} onChange={setNewSerials} needed={qtyN > 0 ? qtyN : 0} label="New serial numbers" />}
        {reasonField(direction === "remove" ? "e.g. Scrapped after damage in handling" : "e.g. Physical count found extra")}
      </LotDialog>

      <LotDialog open={kind === "transfer"} onClose={close} onSubmit={submit} busy={busy} error={shownError} submitLabel="Move"
        title={`Move lot ${lot.lotNo}`} subtitle="Records where the lot's stock sits; post the stock transfer itself in Inventory">
        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">From *</span>
            <Select value={whId} onChange={(e) => { setWhId(e.target.value); setSerialIds([]); }}>
              <option value="">Select…</option>
              {stocked.map((b) => <option key={b.warehouseId} value={b.warehouseId}>{b.code} ({fmtQty(b.qty)} {lot.uom})</option>)}
            </Select>
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">To *</span>
            <Select value={toWhId} onChange={(e) => setToWhId(e.target.value)}>
              <option value="">Select…</option>
              {warehouses.filter((w) => String(w.id) !== whId).map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}
            </Select>
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">Date *</span>
            <Input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
          </label>
          {!lot.serialMode && (
            <label className="block">
              <span className="mb-1 block text-[11px] font-medium text-slate-600">Quantity ({lot.uom}) *</span>
              <Input type="number" min="0" step="any" value={qty} onChange={(e) => setQty(e.target.value)} />
            </label>
          )}
        </div>
        {lot.serialMode && whId && <SerialChecks serials={whSerials(whId)} chosen={serialIds} onChange={setSerialIds} label="Serials to move" />}
        {reasonField("Optional note", false)}
      </LotDialog>

      <LotDialog open={kind === "edit"} onClose={close} onSubmit={submit} busy={busy} error={shownError} submitLabel="Save details"
        title={`Edit lot ${lot.lotNo}`} subtitle="Lot number and quantities cannot be changed here">
        <div className="grid grid-cols-2 gap-2">
          <label className="col-span-2 block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">Supplier lot / heat no</span>
            <Input value={edit.supplierLotNo} onChange={(e) => setEdit({ ...edit, supplierLotNo: e.target.value })} className="font-mono uppercase" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">Mfg date</span>
            <Input type="date" value={edit.mfgDate} max={lot.receivedDay} onChange={(e) => setEdit({ ...edit, mfgDate: e.target.value })} />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">Expiry date</span>
            <Input type="date" value={edit.expiryDate} onChange={(e) => setEdit({ ...edit, expiryDate: e.target.value })} />
            {autoExpiry && <span className="mt-1 block text-[10px] text-slate-400">Blank: {fmtDate(autoExpiry)} (mfg + {lot.shelfLifeDays} days)</span>}
          </label>
          <label className="col-span-2 block">
            <span className="mb-1 block text-[11px] font-medium text-slate-600">Remarks</span>
            <Textarea rows={2} value={edit.remarks} onChange={(e) => setEdit({ ...edit, remarks: e.target.value })} />
          </label>
        </div>
        {s === "EXPIRED" && <p className="text-[11px] text-slate-500">Moving the expiry date past today brings an expired lot back to use (re-validation).</p>}
      </LotDialog>

      <LotDialog open={kind === "void"} onClose={close} onSubmit={submit} busy={busy} error={shownError} submitVariant="danger" submitLabel="Void lot"
        title={`Void lot ${lot.lotNo}`} subtitle="For a lot recorded by mistake: deletes the lot, its serials and its receipt rows. This cannot be undone.">
        {reasonField("e.g. Recorded against the wrong GRN line")}
        <label className="block">
          <span className="mb-1 block text-[11px] font-medium text-slate-600">Type {lot.lotNo} to confirm *</span>
          <Input value={confirmVoid} onChange={(e) => setConfirmVoid(e.target.value)} className="font-mono uppercase" autoComplete="off" />
        </label>
        {serials.length > 0 && <p className="text-[11px] text-slate-500">Serials removed with it: {listPreview(serials.map((x) => x.serialNo), 6)}</p>}
      </LotDialog>
    </div>
  );
}
