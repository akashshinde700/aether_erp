"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Info, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { Button, Field, Input, PageHeader, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { takeCreatePreset } from "@/lib/createPreset";
import { fmtQty, todayISO } from "@/lib/format";
import { WAREHOUSE_KIND_LABELS, type WarehouseKindKey } from "@/lib/warehouseKindMeta";
import {
  TRANSFER_LINE_NOTES_MAX,
  TRANSFER_MAX_LINES,
  TRANSFER_MSG,
  TRANSFER_REASON_MAX,
  TRANSFER_REASON_MIN,
  gstinPairError,
  kindPairError,
  reasonRequiredMessage,
  transferNeedsReason,
  transferNeedsSignoff,
} from "../_meta";

export type TransferWarehouseOpt = {
  id: number;
  code: string;
  name: string;
  kind: WarehouseKindKey;
  /** The store's own GSTIN, else the company's (for the GST-registration rule). */
  gstin: string | null;
};
export type TransferItemOpt = {
  id: number;
  code: string;
  name: string;
  uom: string | null;
  /** Lot / serial-tracked items move from the lot screen; inactive items only while they have stock. */
  tracked: "LOT" | "SERIAL" | null;
  isActive: boolean;
};
export type TransferPick = { id: number; label: string; projectId?: number | null };
export type TransferFormValues = {
  fromWarehouseId: string;
  toWarehouseId: string;
  date: string;
  reason: string;
  projectId: string;
  jobcardId: string;
  lines: { itemId: string; qty: string; notes: string }[];
};

type Line = TransferFormValues["lines"][number];

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const blankLine = (itemId = "", qty = ""): Line => ({ itemId, qty, notes: "" });
const MISSING_QTY = "Enter a quantity";
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const kindLabel = (k: WarehouseKindKey) => WAREHOUSE_KIND_LABELS[k] ?? k;

/**
 * Create / edit form of a stock transfer. Shows, per line, the stock in the source store, what is
 * reserved there for other documents and the balance left after the move, and applies the same
 * rules as the API inline (different stores, no shop floor, reason for QC-hold moves, GST
 * registration, no future date, one line per item, lot items through the lot screen). "Save and
 * post" saves the draft and posts it; if posting fails the draft stays and opens with the message.
 * In create mode it accepts a one-shot preset (lib/createPreset) left by another screen.
 */
export function TransferForm({
  mode, transferId, number, initial, warehouses, items, balances, pinned, projects, jobcards, canSignoff,
}: {
  mode: "create" | "edit";
  transferId?: number;
  number?: string;
  initial: TransferFormValues;
  warehouses: TransferWarehouseOpt[];
  items: TransferItemOpt[];
  /** On-hand quantity by `${warehouseId}:${itemId}` (missing = 0). */
  balances: Record<string, number>;
  /** Open reservations pinned to a store, by `${warehouseId}:${itemId}`. */
  pinned: Record<string, number>;
  projects: TransferPick[];
  jobcards: TransferPick[];
  canSignoff: boolean;
}) {
  const router = useRouter();
  const [fromId, setFromId] = useState(initial.fromWarehouseId);
  const [toId, setToId] = useState(initial.toWarehouseId);
  const [date, setDate] = useState(initial.date || todayISO());
  const [reason, setReason] = useState(initial.reason);
  const [projectId, setProjectId] = useState(initial.projectId);
  const [jobcardId, setJobcardId] = useState(initial.jobcardId);
  const [lines, setLines] = useState<Line[]>(initial.lines.length ? initial.lines : [blankLine()]);
  const [tried, setTried] = useState(false);
  /** The last submit asked to post (stock shortages block posting, not saving the draft). */
  const [triedPost, setTriedPost] = useState(false);
  const [busy, setBusy] = useState<"" | "save" | "post">("");
  const [error, setError] = useState("");

  // One-shot hand-off from another screen (e.g. a material requirement short in one store).
  useEffect(() => {
    if (mode !== "create") return;
    const p = takeCreatePreset("/stock-transfers/new");
    if (!p) return;
    /* eslint-disable react-hooks/set-state-in-effect -- applying a one-shot preset once on mount */
    if (p.fromWarehouseId) setFromId(str(p.fromWarehouseId));
    if (p.toWarehouseId) setToId(str(p.toWarehouseId));
    if (p.reason) setReason(str(p.reason).slice(0, TRANSFER_REASON_MAX));
    if (p.projectId) setProjectId(str(p.projectId));
    if (p.jobcardId) setJobcardId(str(p.jobcardId));
    if (Array.isArray(p.lines) && p.lines.length) {
      setLines(p.lines.slice(0, TRANSFER_MAX_LINES).map((l) => {
        const o = (l ?? {}) as Record<string, unknown>;
        return { itemId: str(o.itemId), qty: str(o.qty), notes: str(o.notes).slice(0, TRANSFER_LINE_NOTES_MAX) };
      }));
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [mode]);

  const whById = useMemo(() => new Map(warehouses.map((w) => [String(w.id), w])), [warehouses]);
  const itemById = useMemo(() => new Map(items.map((i) => [String(i.id), i])), [items]);
  const from = whById.get(fromId) ?? null;
  const to = whById.get(toId) ?? null;

  const warehouseOptions = useMemo<SearchSelectOption[]>(
    () => warehouses.map((w) => ({
      value: w.id,
      label: `${w.code} · ${w.name}`,
      sub: kindLabel(w.kind),
      disabled: w.kind === "WIP",
    })),
    [warehouses],
  );
  const itemOptions = useMemo<SearchSelectOption[]>(() => items.map((it) => {
    const onHand = fromId ? balances[`${fromId}:${it.id}`] ?? 0 : null;
    const sub = it.tracked
      ? `${it.tracked === "LOT" ? "Lot" : "Serial"}-tracked: use the lot screen`
      : onHand === null ? undefined : `${fmtQty(onHand)}${it.uom ? ` ${it.uom}` : ""} in ${from?.code ?? "source"}${it.isActive ? "" : " · inactive"}`;
    return { value: it.id, label: `${it.code} · ${it.name}`, sub, disabled: Boolean(it.tracked) };
  }), [items, balances, fromId, from?.code]);
  const projectOptions = useMemo<SearchSelectOption[]>(() => projects.map((p) => ({ value: p.id, label: p.label })), [projects]);
  const jobcardOptions = useMemo<SearchSelectOption[]>(() => jobcards.map((j) => ({ value: j.id, label: j.label })), [jobcards]);

  /* ── header rules (same as the API) ── */
  const headerErrors: string[] = [];
  if (!fromId) headerErrors.push("Select the source store");
  if (!toId) headerErrors.push("Select the destination store");
  if (fromId && toId && fromId === toId) headerErrors.push(TRANSFER_MSG.same);
  if (from && to) {
    const kindErr = kindPairError(from.kind, to.kind);
    if (kindErr) headerErrors.push(kindErr);
    const gstErr = gstinPairError(from, to);
    if (gstErr) headerErrors.push(gstErr);
    if (transferNeedsReason(from.kind, to.kind) && reason.trim().length < TRANSFER_REASON_MIN) {
      headerErrors.push(reasonRequiredMessage(from.kind, to.kind));
    }
  } else if (from && from.kind === "WIP") headerErrors.push(TRANSFER_MSG.wipFrom);
  else if (to && to.kind === "WIP") headerErrors.push(TRANSFER_MSG.wipTo);
  if (from && transferNeedsSignoff(from.kind) && !canSignoff) {
    headerErrors.push(`You need the QC sign-off right to move stock out of the ${kindLabel(from.kind).toLowerCase()}`);
  }
  if (!date) headerErrors.push("Enter the transfer date");
  else if (date > todayISO()) headerErrors.push(TRANSFER_MSG.future);
  const jc = jobcards.find((j) => String(j.id) === jobcardId) ?? null;
  if (jc?.projectId && projectId && String(jc.projectId) !== projectId) {
    headerErrors.push("The work order belongs to another project — pick that project or none");
  }

  /* ── lines: stock in the source, reserved there, after; inline errors ── */
  const rows = useMemo(() => {
    const seen = new Map<string, number>();
    return lines.map((l, i) => {
      const it = itemById.get(l.itemId) ?? null;
      const key = `${fromId}:${l.itemId}`;
      const onHand = fromId && l.itemId ? balances[key] ?? 0 : 0;
      const reserved = fromId && l.itemId ? pinned[key] ?? 0 : 0;
      const toHand = toId && l.itemId ? balances[`${toId}:${l.itemId}`] ?? 0 : 0;
      const raw = l.qty.trim() === "" ? null : Number(l.qty);
      let err = "";
      let warn = "";
      if (raw !== null && (!Number.isFinite(raw) || raw <= 0)) err = "Enter a quantity greater than zero";
      const qtyNum = raw !== null && Number.isFinite(raw) && raw > 0 ? r3(raw) : null;
      const after = qtyNum === null ? null : r3(onHand - qtyNum);
      if (!err && it?.tracked) err = it.tracked === "LOT" ? TRANSFER_MSG.lotTracked : TRANSFER_MSG.serialTracked;
      // A draft may wait for stock (the API accepts it and the draft shows the shortage); posting needs it.
      const short = !err && after !== null && after < 0 && Boolean(fromId);
      if (short) warn = `Only ${fmtQty(onHand)} in ${from?.code ?? "the source"} now: the draft can be saved, posting needs the stock`;
      if (!err && !short && qtyNum !== null && reserved > 0 && qtyNum > r3(onHand - reserved)) {
        warn = `${fmtQty(reserved)} of the stock here is reserved for other documents: only ${fmtQty(Math.max(0, r3(onHand - reserved)))} is free to move`;
      }
      if (!err && l.itemId && raw === null) err = MISSING_QTY;
      if (!err && l.itemId && seen.has(l.itemId)) err = `Same item as line ${(seen.get(l.itemId) ?? 0) + 1}`;
      if (l.itemId && !seen.has(l.itemId)) seen.set(l.itemId, i);
      return { ...l, item: it, onHand, reserved, toHand, qtyNum, after, err, warn, short };
    });
  }, [lines, itemById, balances, pinned, fromId, toId, from?.code]);

  const effective = rows.filter((r) => r.itemId && r.qtyNum !== null);
  const lineErrors = rows.some((r) => r.err);
  const shortLines = rows.some((r) => r.short && !r.err);
  const nothing = effective.length ? "" : TRANSFER_MSG.noLines;
  const blocking = headerErrors.length > 0 || lineErrors || Boolean(nothing);
  const blockingPost = blocking || shortLines;
  const signoff = Boolean(from && transferNeedsSignoff(from.kind));
  const reasonNeeded = Boolean(from && to && transferNeedsReason(from.kind, to.kind));
  const totalQty = r3(effective.reduce((s, r) => s + (r.qtyNum ?? 0), 0));

  function setLine(i: number, patch: Partial<Line>) {
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }

  function chooseJobcard(v: string) {
    setJobcardId(v);
    const picked = jobcards.find((j) => String(j.id) === v);
    if (picked?.projectId && !projectId) setProjectId(String(picked.projectId));
  }

  async function submit(andPost: boolean) {
    setTried(true);
    setTriedPost(andPost);
    setError("");
    if ((andPost ? blockingPost : blocking) || busy) return;
    if (andPost && !window.confirm(`Post this transfer now? ${fmtQty(totalQty)} units leave ${from?.code} and enter ${to?.code} on ${date}. Only a cancel (reversal) can undo it.`)) return;
    setBusy(andPost ? "post" : "save");
    try {
      const payload = {
        fromWarehouseId: Number(fromId),
        toWarehouseId: Number(toId),
        date,
        reason: reason.trim(),
        projectId: projectId ? Number(projectId) : null,
        jobcardId: jobcardId ? Number(jobcardId) : null,
        lines: effective.map((r) => ({ itemId: Number(r.itemId), qty: r.qtyNum, notes: r.notes.trim() || undefined })),
      };
      const res = await fetch(mode === "edit" ? `/api/stock-transfers/${transferId}` : "/api/stock-transfers", {
        method: mode === "edit" ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      const id = Number(data.id ?? transferId);
      let notice = "";
      if (andPost) {
        const posted = await fetch(`/api/stock-transfers/${id}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        if (!posted.ok) {
          const pd = await posted.json().catch(() => ({}));
          notice = `?notice=${encodeURIComponent(`Saved as a draft; posting failed: ${pd.error || "unknown error"}`)}`;
        }
      }
      router.push(`/stock-transfers/${id}${notice}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
      setBusy("");
    }
  }

  const title = mode === "edit" ? `Edit Transfer ${number ?? ""}`.trim() : "New Stock Transfer";
  const postLabel = signoff && !canSignoff ? null : "Save and post";

  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit(false); }} noValidate>
      <PageHeader title={title}
        subtitle="Moves stock between two stores on one date. A draft changes nothing until it is posted; no journal is posted (stock value stays in the Stock account)."
        actions={
          <>
            <Button variant="secondary" onClick={() => router.push(mode === "edit" && transferId ? `/stock-transfers/${transferId}` : "/stock-transfers")}>Cancel</Button>
            <Button type="submit" variant={postLabel ? "secondary" : "primary"} disabled={Boolean(busy)}>{busy === "save" ? "Saving…" : "Save draft"}</Button>
            {postLabel && (
              <Button variant="primary" disabled={Boolean(busy)} onClick={() => void submit(true)}>
                {busy === "post" ? "Posting…" : postLabel}
              </Button>
            )}
          </>
        } />
      {error && <p role="alert" className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {signoff && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-amber-200">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>
            Stock leaves the {from ? kindLabel(from.kind).toLowerCase() : "blocked store"}: only a QC sign-off holder may save and post this transfer.
            {canSignoff ? " You hold the right; give the inspection result as the reason." : " You do not hold it — ask a QC sign-off holder to raise the release."}
          </p>
        </div>
      )}
      <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:p-6">
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="From store" hint={from ? `${kindLabel(from.kind)}${from.gstin ? ` · GSTIN ${from.gstin}` : ""}` : "Where the stock is now"}>
            <SearchSelect value={fromId} options={warehouseOptions} label="From store" placeholder="Select…" required
              onChange={(v) => setFromId(v)} aria-invalid={tried && !fromId ? true : undefined} />
          </Field>
          <Field label="To store" hint={to ? `${kindLabel(to.kind)}${to.gstin ? ` · GSTIN ${to.gstin}` : ""}` : "Where it goes"}>
            <div className="flex items-center gap-2">
              <ArrowRight className="hidden h-4 w-4 shrink-0 text-slate-400 sm:block" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <SearchSelect value={toId} options={warehouseOptions} label="To store" placeholder="Select…" required
                  onChange={(v) => setToId(v)} aria-invalid={tried && !toId ? true : undefined} />
              </div>
            </div>
          </Field>
          <Field label="Date" hint="Stock moves on this date; never in the future">
            <Input type="date" value={date} required max={todayISO()} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label={reasonNeeded ? "Reason *" : "Reason"} className="sm:col-span-2 lg:col-span-1"
            hint={reasonNeeded ? "Required for QC-hold and rejection-store moves" : "Optional: why the stock moves"}>
            <Textarea value={reason} maxLength={TRANSFER_REASON_MAX} rows={2} onChange={(e) => setReason(e.target.value)}
              aria-invalid={tried && reasonNeeded && reason.trim().length < TRANSFER_REASON_MIN ? true : undefined}
              placeholder={reasonNeeded ? "e.g. Weld seam looks porous — hold for inspection" : "e.g. Replenish the raw-material store"} />
          </Field>
          <Field label="Work order" hint="Optional: the work order the material is for">
            <SearchSelect value={jobcardId} options={jobcardOptions} label="Work order" placeholder="None" onChange={chooseJobcard} />
          </Field>
          <Field label="Project" hint={jc?.projectId ? "Taken from the work order" : "Optional"}>
            <SearchSelect value={projectId} options={projectOptions} label="Project" placeholder="None" onChange={(v) => setProjectId(v)} />
          </Field>
        </div>

        {tried && (blocking || (triedPost && shortLines)) && (
          <ul role="alert" className="mt-4 space-y-0.5 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">
            {headerErrors.map((m) => <li key={m}>{m}</li>)}
            {lineErrors && <li>Fix the lines marked below</li>}
            {nothing && !lineErrors && <li>{nothing}</li>}
            {triedPost && shortLines && <li>Not enough stock in {from?.code ?? "the source"} to post: move less, or save the draft and post it once the stock is there</li>}
          </ul>
        )}
        {!tried && headerErrors.some((m) => m === TRANSFER_MSG.wipTo || m === TRANSFER_MSG.wipFrom || m === TRANSFER_MSG.same) && (
          <p className="mt-4 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-amber-200">
            {headerErrors.find((m) => m === TRANSFER_MSG.wipTo || m === TRANSFER_MSG.wipFrom || m === TRANSFER_MSG.same)}
          </p>
        )}

        <div className="mt-6 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-2 py-2 text-left font-semibold">Item</th>
                <th className="px-2 py-2 text-left font-semibold">Qty to move</th>
                <th className="px-2 py-2 text-right font-semibold">In {from?.code ?? "source"}</th>
                <th className="px-2 py-2 text-right font-semibold">Reserved there</th>
                <th className="px-2 py-2 text-right font-semibold">Left after</th>
                <th className="px-2 py-2 text-right font-semibold">In {to?.code ?? "destination"}</th>
                <th className="px-2 py-2 text-left font-semibold">Notes</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((r, i) => (
                <tr key={i} className="align-top">
                  <td className="px-2 py-1.5">
                    <SearchSelect value={r.itemId} onChange={(v) => setLine(i, { itemId: v })} className="!py-1 min-w-56"
                      options={itemOptions} placeholder="Select item…" clearable={false}
                      label="Item" aria-label={`Item, line ${i + 1}`} />
                    {r.err && (tried || r.err !== MISSING_QTY) && <p className="mt-1 text-[11px] text-rose-600" role="alert">{r.err}</p>}
                    {!r.err && r.warn && <p className="mt-1 text-[11px] text-amber-700">{r.warn}</p>}
                  </td>
                  <td className="px-2 py-1.5">
                    <Input type="number" step="any" min={0} inputMode="decimal" value={r.qty}
                      aria-label={`Quantity to move, line ${i + 1}`} aria-invalid={r.err ? true : undefined}
                      onChange={(e) => setLine(i, { qty: e.target.value })} className="!w-28 !py-1" />
                    {r.item?.uom && <span className="ml-1 text-xs text-slate-400">{r.item.uom}</span>}
                  </td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-600">{r.itemId && fromId ? fmtQty(r.onHand) : "-"}</td>
                  <td className={`px-2 py-1.5 text-right tabular-nums ${r.reserved > 0 ? "text-amber-700" : "text-slate-400"}`}>{r.itemId && fromId ? fmtQty(r.reserved) : "-"}</td>
                  <td className={`px-2 py-1.5 text-right tabular-nums ${r.after !== null && r.after < 0 ? "font-semibold text-rose-700" : "text-slate-700"}`}>
                    {r.after === null || !fromId ? "-" : fmtQty(r.after)}
                  </td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-600">
                    {r.itemId && toId ? `${fmtQty(r.toHand)}${r.qtyNum !== null ? ` → ${fmtQty(r3(r.toHand + r.qtyNum))}` : ""}` : "-"}
                  </td>
                  <td className="px-2 py-1.5">
                    <Input value={r.notes} maxLength={TRANSFER_LINE_NOTES_MAX} placeholder="Rack, bin, heat no…"
                      aria-label={`Notes, line ${i + 1}`} onChange={(e) => setLine(i, { notes: e.target.value })} className="!w-44 !py-1" />
                  </td>
                  <td className="px-2 py-1.5">
                    <button type="button" aria-label={`Remove line ${i + 1}`}
                      onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, x) => x !== i) : [blankLine()]))}
                      className="mt-1 text-slate-400 hover:text-rose-500"><Trash2 className="h-4 w-4" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="bg-slate-50 text-sm font-semibold">
                <td className="px-2 py-2">Total</td>
                <td className="px-2 py-2 tabular-nums">{fmtQty(totalQty)}</td>
                <td colSpan={6} className="px-2 py-2 text-right text-xs font-normal text-slate-500">
                  {effective.length} line{effective.length === 1 ? "" : "s"}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <Button variant="ghost" size="sm" disabled={lines.length >= TRANSFER_MAX_LINES} onClick={() => setLines((ls) => [...ls, blankLine()])}>
            <Plus className="h-3.5 w-3.5" /> Add line
          </Button>
          <Select aria-label="Quick add" value="" className="!w-auto !py-1 text-xs" disabled={!fromId}
            onChange={(e) => {
              const v = e.target.value;
              if (!v) return;
              setLines((ls) => {
                const filled = ls.filter((l) => l.itemId);
                if (filled.some((l) => l.itemId === v)) return ls;
                return [...filled, blankLine(v)].slice(0, TRANSFER_MAX_LINES);
              });
            }}>
            <option value="">{fromId ? `Add an item in stock in ${from?.code ?? "the source"}…` : "Pick the source store first"}</option>
            {fromId && items.filter((it) => !it.tracked && (balances[`${fromId}:${it.id}`] ?? 0) > 0).map((it) => (
              <option key={it.id} value={it.id}>{it.code} · {fmtQty(balances[`${fromId}:${it.id}`] ?? 0)}{it.uom ? ` ${it.uom}` : ""}</option>
            ))}
          </Select>
        </div>
        <p className="mt-3 flex items-start gap-1.5 text-[11px] text-slate-500">
          <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Material for the shop floor goes on an issue slip, not a transfer. Lot- and serial-tracked items move from the lot screen.
          Stock reserved in the source store for another document cannot be moved away from it.
        </p>
      </div>
    </form>
  );
}
