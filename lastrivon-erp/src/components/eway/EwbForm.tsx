"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarClock, CircleAlert, CircleCheck, Info, Lock, Plus, Trash2, TriangleAlert } from "lucide-react";
import { Button, Card, Input, Select, Textarea } from "@/components/ui";
import { fmtDateTime, fmtMoney } from "@/lib/format";
import { STATE_OPTIONS } from "@/lib/partyMaster";
import {
  DOC_TYPES_BY_SUB_TYPE, EWB_DOC_TYPES, EWB_SUB_SUPPLY_TYPES, EWB_SUPPLY_TYPES, EWB_TRANSACTION_TYPES, EWB_TRANS_MODES,
  EWB_VEHICLE_TYPES, SUB_TYPES_BY_SUPPLY, UQC_CODES, emptyFormItem, formToDoc, kmPerDay, optLabel, totalsFromItems,
  validUntilFrom, validateEwb, validityDays,
  type EwbFormData, type EwbFormItem, type EwbLocks, type EwbThresholds,
} from "@/lib/ewayBill";
import { sendJson } from "./download";

type Props = {
  mode: "create" | "edit";
  ewbId?: number;
  initial: EwbFormData;
  locks: EwbLocks;
  notices: string[];
  thresholds: EwbThresholds;
  ownGstin: string | null;
  refLabel: string;
  refHref: string | null;
  cancelHref: string;
  /** Server time, so server and browser validate alike. */
  nowIso: string;
};

const invalidCls = "ring-rose-400 focus:ring-rose-500";
const gstOf = (it: Pick<EwbFormItem, "cgstRate" | "sgstRate" | "igstRate">) => Math.round((it.igstRate + it.cgstRate + it.sgstRate) * 1000) / 1000;
const splitGst = (g: number, inter: boolean) =>
  inter ? { igstRate: g, cgstRate: 0, sgstRate: 0 } : { igstRate: 0, cgstRate: g / 2, sgstRate: g / 2 };

function Fld({ label, htmlFor, error, warning, hint, locked, children, className }: {
  label: string; htmlFor: string; error?: string; warning?: string; hint?: string; locked?: boolean; children: ReactNode; className?: string;
}) {
  return (
    <div className={className}>
      <label htmlFor={htmlFor} className="relative mb-1 flex items-center gap-1 text-xs font-medium text-slate-600">
        {label}
        {locked && <Lock className="h-3 w-3 text-slate-400" aria-hidden="true" />}
        {locked && <span className="sr-only">(from the source document)</span>}
      </label>
      {children}
      {error ? <p className="mt-1 text-[11px] text-rose-600">{error}</p>
        : warning ? <p className="mt-1 text-[11px] text-amber-700">{warning}</p>
          : hint ? <p className="mt-1 text-[11px] text-slate-400">{hint}</p> : null}
    </div>
  );
}

export function EwbForm({ mode, ewbId, initial, locks, notices, thresholds, ownGstin, refLabel, refHref, cancelHref, nowIso }: Props) {
  const router = useRouter();
  const [f, setF] = useState<EwbFormData>(initial);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState(mode === "edit" || initial.refType !== "OTHER");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const now = useMemo(() => new Date(nowIso), [nowIso]);
  const other = initial.refType === "OTHER";
  const valuesEditable = !locks.values;

  const interSupply = Boolean(f.fromStateCode && f.toStateCode && f.fromStateCode !== f.toStateCode);
  // Re-split GST between IGST and CGST + SGST when the place of supply flips (editable values only).
  const lastInter = useRef(interSupply);
  useEffect(() => {
    if (!valuesEditable || lastInter.current === interSupply) return;
    lastInter.current = interSupply;
    setF((s) => ({ ...s, items: s.items.map((it) => ({ ...it, ...splitGst(gstOf(it), interSupply) })) }));
  }, [interSupply, valuesEditable]);

  const values = valuesEditable
    ? totalsFromItems(f.items, f.otherValue)
    : { taxableValue: f.taxableValue, cgst: f.cgst, sgst: f.sgst, igst: f.igst, cess: f.cess, otherValue: f.otherValue, totalValue: f.totalValue };
  const doc = { ...formToDoc(f), ...values };
  const check = validateEwb(doc, { now, thresholds, ownGstin });
  const req = check.requirement;

  const byField = new Map<string, { error?: string; warning?: string }>();
  for (const e of check.errors) { const cur = byField.get(e.field) ?? {}; if (!cur.error) byField.set(e.field, { ...cur, error: e.message }); }
  for (const w of check.warnings) { const cur = byField.get(w.field) ?? {}; if (!cur.warning) byField.set(w.field, { ...cur, warning: w.message }); }
  const shown = (k: string) => showAll || touched[k];
  const errOf = (k: string) => (shown(k) ? byField.get(k)?.error : undefined);
  const warnOf = (k: string) => (shown(k) ? byField.get(k)?.warning : undefined);

  const setAny = (k: string, v: unknown) => setF((s) => ({ ...s, [k]: v }) as EwbFormData);
  const touch = (k: string) => setTouched((t) => (t[k] ? t : { ...t, [k]: true }));
  const setItem = (i: number, patch: Partial<EwbFormItem>) =>
    setF((s) => ({ ...s, items: s.items.map((it, j) => (j === i ? { ...it, ...patch } : it)) }));

  function text(k: keyof EwbFormData & string, o: { locked?: boolean; max?: number; upper?: boolean; placeholder?: string; inputMode?: "numeric" | "text" } = {}) {
    const bad = errOf(k);
    return (
      <Input
        id={`ewb-${k}`} value={String(f[k] ?? "")} disabled={o.locked} maxLength={o.max} placeholder={o.placeholder} inputMode={o.inputMode}
        aria-invalid={bad ? true : undefined} className={bad ? invalidCls : undefined}
        onChange={(e) => setAny(k, o.upper ? e.target.value.toUpperCase() : e.target.value)} onBlur={() => touch(k)}
      />
    );
  }

  function stateSelect(k: "fromStateCode" | "toStateCode" | "actFromStateCode" | "actToStateCode", locked?: boolean, empty = "Select state") {
    const bad = errOf(k);
    return (
      <Select
        id={`ewb-${k}`} value={f[k] ?? ""} disabled={locked} aria-invalid={bad ? true : undefined} className={bad ? invalidCls : undefined}
        onChange={(e) => setAny(k, e.target.value ? Number(e.target.value) : null)} onBlur={() => touch(k)}
      >
        <option value="">{empty}</option>
        {STATE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </Select>
    );
  }

  function changeSupply(v: EwbFormData["supplyType"]) {
    setF((s) => {
      const subs = SUB_TYPES_BY_SUPPLY[v];
      const sub = subs.includes(s.subSupplyType) ? s.subSupplyType : subs[0];
      const docs = DOC_TYPES_BY_SUB_TYPE[sub];
      return { ...s, supplyType: v, subSupplyType: sub, docType: docs.includes(s.docType) || !docs.length ? s.docType : docs[0] };
    });
  }
  function changeSub(v: EwbFormData["subSupplyType"]) {
    setF((s) => {
      const docs = DOC_TYPES_BY_SUB_TYPE[v];
      const docType = locks.doc || docs.includes(s.docType) || !docs.length ? s.docType : docs[0];
      return { ...s, subSupplyType: v, docType };
    });
  }

  function focusField(field: string) {
    setShowAll(true);
    const el = document.getElementById(`ewb-${field}`) ?? document.getElementById(`ewb-${field.split(".")[0]}`);
    el?.focus();
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setShowAll(true);
    setBusy(true);
    setError("");
    try {
      const payload = { ...f, ...values };
      const res = mode === "create"
        ? await sendJson<{ id: number }>("/api/eway-bills", "POST", payload)
        : await sendJson<{ id: number }>(`/api/eway-bills/${ewbId}`, "PUT", payload);
      router.push(`/eway-bills/${res.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the e-way bill");
      setBusy(false);
    }
  }

  const showActFrom = f.transactionType === "BILL_FROM_DISPATCH_FROM" || f.transactionType === "COMBINATION";
  const showActTo = f.transactionType === "BILL_TO_SHIP_TO" || f.transactionType === "COMBINATION";
  const partB = check.partB;
  const perDay = kmPerDay({ vehicleType: f.vehicleType, transMode: f.transMode });
  const validPreview = partB && f.distanceKm ? validUntilFrom(now, f.distanceKm, { vehicleType: f.vehicleType, transMode: f.transMode }) : null;
  const subOptions = EWB_SUB_SUPPLY_TYPES.filter((o) => SUB_TYPES_BY_SUPPLY[f.supplyType].includes(o.value));
  const docHint = DOC_TYPES_BY_SUB_TYPE[f.subSupplyType]?.map((d) => optLabel(EWB_DOC_TYPES, d).toLowerCase()).join(" or ");

  return (
    <form onSubmit={save} className="grid gap-5 lg:grid-cols-3" noValidate>
      <div className="space-y-5 lg:col-span-2">
        {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}

        <Card title="Source">
          <p className="text-sm text-slate-700">
            {refHref ? <Link href={refHref} className="font-medium text-indigo-700 hover:underline">{refLabel}</Link> : <span className="font-medium">{refLabel}</span>}
            {!other && <span className="text-slate-500"> · document numbers, quantities{locks.values ? " and values" : ""} come from it and are locked</span>}
          </p>
          {notices.length > 0 && (
            <ul className="mt-3 space-y-1.5">
              {notices.map((n, i) => (
                <li key={i} className="flex gap-2 rounded-md bg-sky-50 px-3 py-2 text-xs text-sky-900 ring-1 ring-sky-100">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" /> {n}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Part A · document and reason">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Fld label="Supply type" htmlFor="ewb-supplyType" locked={locks.doc}>
              <Select id="ewb-supplyType" value={f.supplyType} disabled={locks.doc} onChange={(e) => changeSupply(e.target.value as EwbFormData["supplyType"])}>
                {EWB_SUPPLY_TYPES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </Fld>
            <Fld label="Reason for transportation" htmlFor="ewb-subSupplyType" error={errOf("subSupplyType")} className="sm:col-span-1 lg:col-span-2">
              <Select id="ewb-subSupplyType" value={f.subSupplyType} onChange={(e) => changeSub(e.target.value as EwbFormData["subSupplyType"])}
                aria-invalid={errOf("subSupplyType") ? true : undefined} className={errOf("subSupplyType") ? invalidCls : undefined}>
                {subOptions.map((o) => <option key={o.value} value={o.value}>{o.code} · {o.label}</option>)}
              </Select>
            </Fld>
            {f.subSupplyType === "OTHERS" ? (
              <Fld label="Reason (Others)" htmlFor="ewb-subSupplyDesc" error={errOf("subSupplyDesc")} hint="Up to 20 characters">
                {text("subSupplyDesc", { max: 20, placeholder: "e.g. Repair" })}
              </Fld>
            ) : <div className="hidden lg:block" />}
            <Fld label="Document type" htmlFor="ewb-docType" locked={locks.doc} error={errOf("docType")} hint={docHint ? `Allowed: ${docHint}` : undefined}>
              <Select id="ewb-docType" value={f.docType} disabled={locks.doc} onChange={(e) => setAny("docType", e.target.value)}
                aria-invalid={errOf("docType") ? true : undefined} className={errOf("docType") ? invalidCls : undefined}>
                {EWB_DOC_TYPES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </Fld>
            <Fld label="Document no." htmlFor="ewb-docNo" locked={locks.doc} error={errOf("docNo")}>
              {text("docNo", { locked: locks.doc, max: 16 })}
            </Fld>
            <Fld label="Document date" htmlFor="ewb-docDate" locked={locks.doc} error={errOf("docDate")} warning={warnOf("docDate")}>
              <Input id="ewb-docDate" type="date" value={f.docDate} disabled={locks.doc} onChange={(e) => setAny("docDate", e.target.value)} onBlur={() => touch("docDate")}
                aria-invalid={errOf("docDate") ? true : undefined} className={errOf("docDate") ? invalidCls : undefined} />
            </Fld>
            <Fld label="Transaction type" htmlFor="ewb-transactionType" warning={warnOf("transactionType")}>
              <Select id="ewb-transactionType" value={f.transactionType} onChange={(e) => setAny("transactionType", e.target.value)}>
                {EWB_TRANSACTION_TYPES.map((o) => <option key={o.value} value={o.value}>{o.code} · {o.label}</option>)}
              </Select>
            </Fld>
          </div>
        </Card>

        <div className="grid gap-5 xl:grid-cols-2">
          <Card title="From (consignor)">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Fld label="GSTIN" htmlFor="ewb-fromGstin" locked={locks.fromGstin} error={errOf("fromGstin")} warning={warnOf("fromGstin")}
                hint={f.supplyType === "INWARD" ? 'Type "URP" for an unregistered supplier' : undefined}>
                {text("fromGstin", { locked: locks.fromGstin, max: 15, upper: true })}
              </Fld>
              <Fld label="Trade name" htmlFor="ewb-fromName" error={errOf("fromName")}>{text("fromName", { max: 100 })}</Fld>
              <Fld label="Address line 1" htmlFor="ewb-fromAddress1" className="sm:col-span-2">{text("fromAddress1", { max: 120 })}</Fld>
              <Fld label="Address line 2" htmlFor="ewb-fromAddress2" className="sm:col-span-2">{text("fromAddress2", { max: 120 })}</Fld>
              <Fld label="Place" htmlFor="ewb-fromPlace">{text("fromPlace", { max: 50 })}</Fld>
              <Fld label="PIN code" htmlFor="ewb-fromPincode" error={errOf("fromPincode")} warning={warnOf("fromPincode")}>
                {text("fromPincode", { max: 6, inputMode: "numeric" })}
              </Fld>
              <Fld label="State" htmlFor="ewb-fromStateCode" locked={locks.fromStateCode} error={errOf("fromStateCode")}>
                {stateSelect("fromStateCode", locks.fromStateCode)}
              </Fld>
              {showActFrom && (
                <Fld label="Dispatched from (state)" htmlFor="ewb-actFromStateCode" error={errOf("actFromStateCode")}>
                  {stateSelect("actFromStateCode", false, "Same as above")}
                </Fld>
              )}
            </div>
          </Card>

          <Card title="To (consignee)">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Fld label="GSTIN" htmlFor="ewb-toGstin" locked={locks.toGstin} error={errOf("toGstin")} warning={warnOf("toGstin")}
                hint={f.supplyType === "OUTWARD" ? 'Type "URP" for an unregistered recipient' : undefined}>
                {text("toGstin", { locked: locks.toGstin, max: 15, upper: true })}
              </Fld>
              <Fld label="Trade name" htmlFor="ewb-toName" error={errOf("toName")}>{text("toName", { max: 100 })}</Fld>
              <Fld label={showActTo ? "Ship-to address line 1" : "Address line 1"} htmlFor="ewb-toAddress1" className="sm:col-span-2">{text("toAddress1", { max: 120 })}</Fld>
              <Fld label="Address line 2" htmlFor="ewb-toAddress2" className="sm:col-span-2">{text("toAddress2", { max: 120 })}</Fld>
              <Fld label="Place" htmlFor="ewb-toPlace">{text("toPlace", { max: 50 })}</Fld>
              <Fld label="PIN code" htmlFor="ewb-toPincode" error={errOf("toPincode")} warning={warnOf("toPincode")}>
                {text("toPincode", { max: 6, inputMode: "numeric" })}
              </Fld>
              <Fld label="State (place of supply)" htmlFor="ewb-toStateCode" locked={locks.toStateCode} error={errOf("toStateCode")}>
                {stateSelect("toStateCode", locks.toStateCode)}
              </Fld>
              {showActTo && (
                <Fld label="Shipped to (state)" htmlFor="ewb-actToStateCode" error={errOf("actToStateCode")}>
                  {stateSelect("actToStateCode", false, "Same as above")}
                </Fld>
              )}
            </div>
          </Card>
        </div>

        <Card title={`Items (${f.items.length})`} actions={other ? (
          <Button size="sm" variant="secondary" onClick={() => setF((s) => ({ ...s, items: [...s.items, { ...emptyFormItem(), ...splitGst(0, interSupply) }] }))}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add item
          </Button>
        ) : undefined}>
          {errOf("items") && <p className="mb-2 text-xs text-rose-600">{errOf("items")}</p>}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-2 py-2">#</th>
                  <th className="px-2 py-2">Product</th>
                  <th className="px-2 py-2">Description</th>
                  <th className="px-2 py-2">HSN</th>
                  <th className="px-2 py-2 text-right">Qty</th>
                  <th className="px-2 py-2">Unit</th>
                  <th className="px-2 py-2 text-right">Taxable ₹</th>
                  <th className="px-2 py-2 text-right">GST %</th>
                  <th className="px-2 py-2 text-right">Cess %</th>
                  <th className="px-2 py-2 text-right">Tax ₹</th>
                  {other && <th className="relative px-2 py-2"><span className="sr-only">Remove</span></th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {f.items.map((it, i) => {
                  const k = (c: string) => `items.${i}.${c}`;
                  const tax = Math.round(it.taxableValue * (gstOf(it) + it.cessRate)) / 100;
                  const hsnLocked = !other && Boolean(initial.items[i]?.hsnCode);
                  const issue = errOf(k("productName")) ?? errOf(k("hsnCode")) ?? errOf(k("qty")) ?? errOf(k("taxableValue")) ?? errOf(k("cgstRate")) ?? errOf(k("igstRate"))
                    ?? warnOf(k("uom")) ?? warnOf(k("qty")) ?? warnOf(k("cgstRate")) ?? warnOf(k("igstRate"));
                  return (
                    <tr key={i} className="align-top">
                      <td className="px-2 py-2 text-slate-400">{i + 1}</td>
                      <td className="px-2 py-1.5">
                        <Input id={`ewb-${k("productName")}`} value={it.productName} maxLength={100} onChange={(e) => setItem(i, { productName: e.target.value })}
                          onBlur={() => touch(k("productName"))} aria-label={`Item ${i + 1} product`} className={errOf(k("productName")) ? invalidCls : undefined} />
                        {issue && <p className={`mt-1 text-[11px] ${errOf(k("productName")) ?? errOf(k("hsnCode")) ?? errOf(k("qty")) ?? errOf(k("taxableValue")) ?? errOf(k("cgstRate")) ?? errOf(k("igstRate")) ? "text-rose-600" : "text-amber-700"}`}>{issue}</p>}
                      </td>
                      <td className="px-2 py-1.5">
                        <Input value={it.description} maxLength={100} onChange={(e) => setItem(i, { description: e.target.value })} aria-label={`Item ${i + 1} description`} />
                      </td>
                      <td className="w-24 px-2 py-1.5">
                        <Input id={`ewb-${k("hsnCode")}`} value={it.hsnCode} maxLength={8} inputMode="numeric" disabled={hsnLocked}
                          onChange={(e) => setItem(i, { hsnCode: e.target.value.replace(/\D/g, "") })} onBlur={() => touch(k("hsnCode"))}
                          aria-label={`Item ${i + 1} HSN code`} className={errOf(k("hsnCode")) ? invalidCls : undefined} />
                      </td>
                      <td className="w-24 px-2 py-1.5 text-right">
                        {other ? (
                          <Input id={`ewb-${k("qty")}`} type="number" step="any" min={0} value={it.qty} className="text-right"
                            onChange={(e) => setItem(i, { qty: e.target.value === "" ? 0 : Number(e.target.value) })} aria-label={`Item ${i + 1} quantity`} />
                        ) : <span className="tabular-nums">{it.qty.toLocaleString("en-IN", { maximumFractionDigits: 3 })}</span>}
                      </td>
                      <td className="w-20 px-2 py-1.5">
                        <Input id={`ewb-${k("uom")}`} value={it.uom} list="ewb-uqc" maxLength={10} onChange={(e) => setItem(i, { uom: e.target.value.toUpperCase() })}
                          aria-label={`Item ${i + 1} unit`} className={warnOf(k("uom")) ? "ring-amber-400" : undefined} />
                      </td>
                      <td className="w-32 px-2 py-1.5 text-right">
                        {valuesEditable ? (
                          <Input id={`ewb-${k("taxableValue")}`} type="number" step="0.01" min={0} value={it.taxableValue} className="text-right"
                            onChange={(e) => setItem(i, { taxableValue: e.target.value === "" ? 0 : Number(e.target.value) })} aria-label={`Item ${i + 1} taxable value`} />
                        ) : <span className="tabular-nums">{fmtMoney(it.taxableValue)}</span>}
                      </td>
                      <td className="w-24 px-2 py-1.5 text-right">
                        {valuesEditable ? (
                          <Input id={`ewb-${k("cgstRate")}`} type="number" step="any" min={0} value={gstOf(it)} className="text-right"
                            onChange={(e) => setItem(i, splitGst(e.target.value === "" ? 0 : Number(e.target.value), interSupply))} aria-label={`Item ${i + 1} GST rate`} />
                        ) : <span className="tabular-nums">{gstOf(it)}%</span>}
                        <span className="mt-0.5 block text-[10px] text-slate-400">
                          {it.igstRate > 0 ? `IGST ${it.igstRate}` : it.cgstRate > 0 ? `C ${it.cgstRate} + S ${it.sgstRate}` : "nil"}
                        </span>
                      </td>
                      <td className="w-20 px-2 py-1.5 text-right">
                        {valuesEditable ? (
                          <Input type="number" step="any" min={0} value={it.cessRate} className="text-right"
                            onChange={(e) => setItem(i, { cessRate: e.target.value === "" ? 0 : Number(e.target.value) })} aria-label={`Item ${i + 1} cess rate`} />
                        ) : <span className="tabular-nums">{it.cessRate}%</span>}
                      </td>
                      <td className="px-2 py-2 text-right tabular-nums text-slate-600">{fmtMoney(tax)}</td>
                      {other && (
                        <td className="px-1 py-1.5">
                          <button type="button" disabled={f.items.length <= 1} onClick={() => setF((s) => ({ ...s, items: s.items.filter((_, j) => j !== i) }))}
                            className="grid h-8 w-8 place-items-center rounded-md text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40" aria-label={`Remove item ${i + 1}`}>
                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <datalist id="ewb-uqc">{UQC_CODES.map((u) => <option key={u} value={u} />)}</datalist>
          </div>
          {!other && !locks.values && <p className="mt-2 text-xs text-amber-700">Values are estimates: confirm the taxable value and GST rate of each item.</p>}
        </Card>

        <Card title="Part B · transport">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Fld label="Approx. distance (km)" htmlFor="ewb-distanceKm" error={errOf("distanceKm")} hint="The portal checks it against the PIN-to-PIN distance">
              <Input id="ewb-distanceKm" type="number" min={1} max={4000} step={1} value={f.distanceKm ?? ""} inputMode="numeric"
                onChange={(e) => setAny("distanceKm", e.target.value === "" ? null : Math.round(Number(e.target.value)))} onBlur={() => touch("distanceKm")}
                aria-invalid={errOf("distanceKm") ? true : undefined} className={errOf("distanceKm") ? invalidCls : undefined} />
            </Fld>
            <Fld label="Transporter ID" htmlFor="ewb-transporterId" error={errOf("transporterId")} hint="GSTIN or TRANSIN">
              {text("transporterId", { max: 15, upper: true })}
            </Fld>
            <Fld label="Transporter name" htmlFor="ewb-transporterName" className="lg:col-span-2">{text("transporterName", { max: 100 })}</Fld>
            <Fld label="Mode" htmlFor="ewb-transMode" error={errOf("transMode")} warning={warnOf("transMode")}>
              <Select id="ewb-transMode" value={f.transMode} onChange={(e) => setAny("transMode", e.target.value)}>
                <option value="">Not yet (Part-A only)</option>
                {EWB_TRANS_MODES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </Fld>
            {(f.transMode === "ROAD" || (f.transMode && f.vehicleNo)) && (
              <Fld label="Vehicle no." htmlFor="ewb-vehicleNo" error={errOf("vehicleNo")} hint="e.g. MH12AB1234 or a TR... temporary number">
                {text("vehicleNo", { max: 15, upper: true, placeholder: "MH12AB1234" })}
              </Fld>
            )}
            {f.transMode === "ROAD" && (
              <Fld label="Vehicle type" htmlFor="ewb-vehicleType" warning={warnOf("vehicleType")}>
                <Select id="ewb-vehicleType" value={f.vehicleType} onChange={(e) => setAny("vehicleType", e.target.value)}>
                  {EWB_VEHICLE_TYPES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              </Fld>
            )}
            {f.transMode && (
              <>
                <Fld label={f.transMode === "ROAD" ? "LR no. (optional)" : f.transMode === "RAIL" ? "RR no." : f.transMode === "AIR" ? "Airway bill no." : "Bill of lading no."}
                  htmlFor="ewb-transDocNo" error={errOf("transDocNo")}>
                  {text("transDocNo", { max: 15 })}
                </Fld>
                <Fld label="Transport doc date" htmlFor="ewb-transDocDate" error={errOf("transDocDate")}>
                  <Input id="ewb-transDocDate" type="date" value={f.transDocDate} onChange={(e) => setAny("transDocDate", e.target.value)} onBlur={() => touch("transDocDate")}
                    aria-invalid={errOf("transDocDate") ? true : undefined} className={errOf("transDocDate") ? invalidCls : undefined} />
                </Fld>
              </>
            )}
          </div>
        </Card>

        <Card title="Notes">
          <div className="relative">
            <label htmlFor="ewb-notes" className="sr-only">Notes</label>
            <Textarea id="ewb-notes" value={f.notes} maxLength={1000} onChange={(e) => setAny("notes", e.target.value)} placeholder="Internal notes (not sent to the portal)" />
          </div>
        </Card>
      </div>

      <aside className="space-y-4 self-start lg:sticky lg:top-4">
        <Card title="Is an e-way bill needed?">
          <p className={`flex gap-2 text-sm ${req.required ? "text-slate-800" : "text-slate-600"}`}>
            {req.required
              ? <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" aria-hidden="true" />
              : <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />}
            <span>{req.message}</span>
          </p>
          <p className="mt-2 text-xs text-slate-500">
            {req.interState ? "Inter-state movement" : "Movement within the state"} · limit {fmtMoney(req.threshold)} (value includes GST)
          </p>
        </Card>

        <Card title="Values">
          <dl className="space-y-1 text-sm">
            {([["Taxable value", values.taxableValue], ["CGST", values.cgst], ["SGST", values.sgst], ["IGST", values.igst], ["Cess", values.cess]] as const).map(([l, v]) => (
              <div key={l} className="flex justify-between text-slate-600"><dt>{l}</dt><dd className="tabular-nums">{fmtMoney(v)}</dd></div>
            ))}
            <div className="flex items-center justify-between gap-2 text-slate-600">
              <dt><label htmlFor="ewb-otherValue">Other / round-off</label></dt>
              <dd>
                {valuesEditable ? (
                  <Input id="ewb-otherValue" type="number" step="0.01" value={f.otherValue} className="w-28 text-right"
                    onChange={(e) => setAny("otherValue", e.target.value === "" ? 0 : Number(e.target.value))} />
                ) : <span className="tabular-nums">{fmtMoney(values.otherValue)}</span>}
              </dd>
            </div>
            <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
              <dt>Total value</dt><dd className="tabular-nums">{fmtMoney(values.totalValue)}</dd>
            </div>
          </dl>
          {(errOf("totalValue") || errOf("taxableValue")) && <p className="mt-2 text-xs text-rose-600">{errOf("totalValue") ?? errOf("taxableValue")}</p>}
        </Card>

        <Card title="Validity">
          <p className="flex gap-2 text-sm text-slate-700">
            <CalendarClock className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
            {validPreview
              ? <span>{validityDays(f.distanceKm, perDay)} day{validityDays(f.distanceKm, perDay) === 1 ? "" : "s"} for {f.distanceKm} km ({perDay} km a day). If generated now: valid until <b>{fmtDateTime(validPreview)}</b>.</span>
              : partB ? <span>Enter the distance to see the validity.</span>
                : <span>Validity starts when Part-B (vehicle or transport document) is entered.</span>}
          </p>
        </Card>

        <Card title="Portal checks">
          {check.errors.length === 0 && check.warnings.length === 0 ? (
            <p className="flex items-center gap-2 text-sm text-emerald-700"><CircleCheck className="h-4 w-4" aria-hidden="true" /> Ready for the portal.</p>
          ) : (
            <ul className="max-h-72 space-y-1 overflow-y-auto text-xs">
              {check.errors.map((e, i) => (
                <li key={`e${i}`}>
                  <button type="button" onClick={() => focusField(e.field)} className="flex w-full gap-1.5 rounded px-1 py-0.5 text-left text-rose-700 hover:bg-rose-50">
                    <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" /> {e.message}
                  </button>
                </li>
              ))}
              {check.warnings.map((w, i) => (
                <li key={`w${i}`}>
                  <button type="button" onClick={() => focusField(w.field)} className="flex w-full gap-1.5 rounded px-1 py-0.5 text-left text-amber-800 hover:bg-amber-50">
                    <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" /> {w.message}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {check.errors.length > 0 && <p className="mt-2 text-[11px] text-slate-500">A draft can be saved with open issues; fix them before generating.</p>}
        </Card>

        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy} className="flex-1 justify-center">{busy ? "Saving…" : mode === "create" ? "Save draft" : "Save changes"}</Button>
          <Link href={cancelHref} className="inline-flex items-center rounded-md px-3.5 py-2 text-sm font-medium text-slate-600 ring-1 ring-slate-300 hover:bg-slate-50">Cancel</Link>
        </div>
      </aside>
    </form>
  );
}
