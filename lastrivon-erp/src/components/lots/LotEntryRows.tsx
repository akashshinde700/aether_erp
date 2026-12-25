"use client";

import { Plus, Trash2 } from "lucide-react";
import { Button, Input, cn } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";
import { LOT_NO_RE, expiryFrom, findDuplicates, isWholeNumber, normalizeCode, round3 } from "@/lib/lots";
import { EMPTY_SERIALS, SerialInput, resolveSerials, type SerialSpec } from "./SerialInput";

export type LotItemInfo = { code: string; name?: string; uom: string; serialTracked: boolean; shelfLifeDays: number | null };

export type LotEntryDraft = {
  key: string; lotNo: string; supplierLotNo: string; useSupplierNo: boolean; qty: string; mfgDate: string; expiryDate: string;
  remarks: string; serials: SerialSpec;
};

let seq = 0;
export function newLotDraft(qty = "", mfgDate = ""): LotEntryDraft {
  seq += 1;
  return { key: `lot-${Date.now()}-${seq}`, lotNo: "", supplierLotNo: "", useSupplierNo: false, qty, mfgDate, expiryDate: "", remarks: "", serials: { ...EMPTY_SERIALS } };
}

const day = (v: string) => (v ? new Date(`${v}T00:00:00.000Z`) : null);

function effectiveLotNo(r: LotEntryDraft): string {
  return normalizeCode(r.useSupplierNo ? r.supplierLotNo : r.lotNo);
}

/** Per-row problems, the total and the cap check, mirroring the server rules so mistakes show inline. */
export function lotEntryCheck(rows: LotEntryDraft[], item: LotItemInfo, opts: { cap?: number | null; receiptDay: string }) {
  const receipt = day(opts.receiptDay);
  const lotNos = rows.map(effectiveLotNo).filter(Boolean);
  const dupLots = new Set(findDuplicates(lotNos));
  const problems = rows.map((r): string | null => {
    const qty = Number(r.qty);
    if (!r.qty.trim() || !Number.isFinite(qty) || qty <= 0) return "Enter a quantity greater than zero";
    if (item.serialTracked && !isWholeNumber(qty)) return `${item.code} is serial-tracked: enter whole units`;
    const lotNo = effectiveLotNo(r);
    if (r.useSupplierNo && !lotNo) return "Enter the supplier lot no to use it as the lot no";
    if (lotNo && !LOT_NO_RE.test(lotNo)) return "Lot no: letters, digits, space . _ / # - only (max 60)";
    if (lotNo && dupLots.has(lotNo)) return `Lot no ${lotNo} is entered twice`;
    const mfg = day(r.mfgDate);
    const exp = day(r.expiryDate);
    if (mfg && receipt && mfg.getTime() > receipt.getTime()) return `Mfg date cannot be after ${fmtDate(receipt)}`;
    const expiry = exp ?? expiryFrom(mfg, item.shelfLifeDays);
    if (item.shelfLifeDays && !mfg && !exp) return `${item.code} has a ${item.shelfLifeDays}-day shelf life: enter the mfg date or the expiry date`;
    if (mfg && exp && exp.getTime() <= mfg.getTime()) return "Expiry date must be after the mfg date";
    if (expiry && receipt && expiry.getTime() < receipt.getTime()) return `This lot expired on ${fmtDate(expiry)}, before ${fmtDate(receipt)}`;
    if (item.serialTracked) {
      const s = resolveSerials(r.serials, qty);
      if (s.problem) return s.problem;
    }
    return null;
  });
  const total = round3(rows.reduce((sum, r) => sum + (Number(r.qty) > 0 ? Number(r.qty) : 0), 0));
  const cap = opts.cap ?? null;
  const overCap = cap !== null && total > cap + 0.0005
    ? `These lots total ${fmtQty(total)} ${item.uom}, but only ${fmtQty(cap)} ${item.uom} can be put into lots here`
    : null;
  return { problems, total, overCap, ok: !overCap && problems.every((p) => p === null) && rows.length > 0 };
}

/** API payload for POST /lots/receive, /lots/opening and the output of /lots/produce. */
export function lotEntryPayload(rows: LotEntryDraft[], item: LotItemInfo) {
  return rows.map((r) => {
    const qty = Number(r.qty);
    const s = item.serialTracked ? resolveSerials(r.serials, qty) : { serialNos: [], autoSerials: false };
    return {
      lotNo: r.useSupplierNo ? r.supplierLotNo.trim() : r.lotNo.trim(),
      supplierLotNo: r.supplierLotNo.trim(),
      qty,
      mfgDate: r.mfgDate,
      expiryDate: r.expiryDate,
      remarks: r.remarks.trim(),
      serialNos: s.serialNos,
      autoSerials: s.autoSerials,
    };
  });
}

/** Editable lot rows: lot no (or auto), supplier lot / heat no, qty, mfg and expiry dates, serials. */
export function LotEntryRows({
  rows, onChange, item, cap, receiptDay, lotNoHint, showErrors, allowAdd = true, supplierLabel = "Supplier lot / heat no", mfgMaxLabel,
}: {
  rows: LotEntryDraft[];
  onChange: (rows: LotEntryDraft[]) => void;
  item: LotItemInfo;
  cap?: number | null;
  receiptDay: string;
  lotNoHint: string;
  showErrors: boolean;
  allowAdd?: boolean;
  supplierLabel?: string | null;
  mfgMaxLabel?: string;
}) {
  const check = lotEntryCheck(rows, item, { cap, receiptDay });
  const set = (key: string, patch: Partial<LotEntryDraft>) => onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const left = cap !== null && cap !== undefined ? round3(cap - check.total) : null;

  return (
    <div className="space-y-3">
      {rows.map((r, i) => {
        const mfg = day(r.mfgDate);
        const autoExpiry = !r.expiryDate ? expiryFrom(mfg, item.shelfLifeDays) : null;
        const problem = check.problems[i];
        const qty = Number(r.qty);
        return (
          <div key={r.key} className={cn("rounded-lg p-3 ring-1", showErrors && problem ? "ring-rose-300 bg-rose-50/30" : "ring-slate-200 bg-white")}>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">Lot {i + 1}</span>
              {rows.length > 1 && (
                <button type="button" onClick={() => onChange(rows.filter((x) => x.key !== r.key))}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-rose-50 hover:text-rose-700 focus:outline-none focus:ring-2 focus:ring-rose-300"
                  aria-label={`Remove lot ${i + 1}`}>
                  <Trash2 className="h-3.5 w-3.5" aria-hidden /> Remove
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <label className="col-span-2 block sm:col-span-1">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Lot no</span>
                <Input value={r.useSupplierNo ? r.supplierLotNo : r.lotNo} disabled={r.useSupplierNo} placeholder={lotNoHint}
                  onChange={(e) => set(r.key, { lotNo: e.target.value })} className="font-mono uppercase" />
              </label>
              {supplierLabel && (
                <div className="col-span-2 sm:col-span-1">
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-600">{supplierLabel}</span>
                    <Input value={r.supplierLotNo} placeholder="Optional" onChange={(e) => set(r.key, { supplierLotNo: e.target.value })} className="font-mono uppercase" />
                  </label>
                  <label className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-500">
                    <input type="checkbox" checked={r.useSupplierNo} onChange={(e) => set(r.key, { useSupplierNo: e.target.checked })}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
                    Use it as our lot no
                  </label>
                </div>
              )}
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Quantity ({item.uom || "qty"}) *</span>
                <Input type="number" min="0" step={item.serialTracked ? "1" : "any"} inputMode="decimal" value={r.qty} required
                  onChange={(e) => set(r.key, { qty: e.target.value })} />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Mfg date{item.shelfLifeDays ? " *" : ""}</span>
                <Input type="date" value={r.mfgDate} max={receiptDay} onChange={(e) => set(r.key, { mfgDate: e.target.value })} />
                {mfgMaxLabel && <span className="mt-1 block text-[10px] text-slate-400">{mfgMaxLabel}</span>}
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Expiry date</span>
                <Input type="date" value={r.expiryDate} onChange={(e) => set(r.key, { expiryDate: e.target.value })} />
                <span className="mt-1 block text-[10px] text-slate-400">
                  {autoExpiry ? `Auto: ${fmtDate(autoExpiry)} (mfg + ${item.shelfLifeDays} days)` : item.shelfLifeDays ? `Shelf life ${item.shelfLifeDays} days` : "Leave blank if it does not expire"}
                </span>
              </label>
              <label className="col-span-2 block sm:col-span-3">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Remarks</span>
                <Input value={r.remarks} placeholder="Optional, e.g. MTC no, bin" onChange={(e) => set(r.key, { remarks: e.target.value })} />
              </label>
            </div>
            {item.serialTracked && (
              <div className="mt-2">
                <SerialInput value={r.serials} onChange={(serials) => set(r.key, { serials })} needed={Number.isFinite(qty) && qty > 0 ? qty : 0} />
              </div>
            )}
            {showErrors && problem && <p className="mt-2 text-[11px] font-medium text-rose-700" role="alert">{problem}</p>}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {allowAdd ? (
          <Button size="sm" variant="secondary" onClick={() => onChange([...rows, newLotDraft(left && left > 0 ? String(left) : "", rows[rows.length - 1]?.mfgDate ?? "")])}>
            <Plus className="h-3.5 w-3.5" aria-hidden /> Split into another lot
          </Button>
        ) : <span />}
        <span className={cn("text-xs tabular-nums", check.overCap ? "font-semibold text-rose-700" : "text-slate-500")} aria-live="polite">
          Total {fmtQty(check.total)} {item.uom}
          {cap !== null && cap !== undefined && <> of {fmtQty(cap)} {item.uom}{left !== null && left > 0 ? ` · ${fmtQty(left)} ${item.uom} left` : ""}</>}
        </span>
      </div>
      {check.overCap && <p className="text-[11px] font-medium text-rose-700" role="alert">{check.overCap}</p>}
    </div>
  );
}
