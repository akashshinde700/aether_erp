"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowDown, ArrowUp, CopyPlus, Info, Plus, Trash2 } from "lucide-react";
import { Button, Field, Input, PageHeader, Select, Textarea, cn } from "../ui";
import { fmtMoney, fmtQty } from "@/lib/format";
import { Combo, type ComboOption } from "./Combo";
import { ITEM_TYPE_LABEL, type BomFormInitial, type BomFormItem, type BomFormOptions } from "./types";
import { bomStatusLabel, isBomUnapproved } from "./lifecycle";

type Row = {
  key: string;
  id?: number;
  itemId: string;
  size: string;
  uomId: string;
  qty: string;
  scrapPct: string;
  make: string;
  vendorId: string;
  rate: string;
  remarks: string;
};

let seq = 0;
const nextKey = () => `r${Date.now().toString(36)}${(seq++).toString(36)}`;
const emptyRow = (): Row => ({ key: nextKey(), itemId: "", size: "", uomId: "", qty: "", scrapPct: "", make: "", vendorId: "", rate: "", remarks: "" });
const hasContent = (r: Row) => [r.itemId, r.size, r.qty, r.scrapPct, r.make, r.vendorId, r.rate, r.remarks].some((v) => v.trim() !== "");
const n = (v: string) => (v.trim() === "" ? null : Number(v));
const sizeKey = (s: string) => s.trim().replace(/\s+/g, " ").toUpperCase();
const RATE_SOURCE: Record<string, string> = { SUB_BOM: "sub-BOM cost", STANDARD: "standard cost", PURCHASE: "purchase rate" };

function stockFactor(row: Row, item: BomFormItem | undefined): number {
  if (!item || !row.uomId || !item.uomId || Number(row.uomId) === item.uomId) return 1;
  if (item.altUomId && Number(row.uomId) === item.altUomId && item.altFactor && item.altFactor > 0) return 1 / item.altFactor;
  return 1;
}

/** BOM editor (create + edit): Mapsoft-style header, keyboard-friendly component grid, live cost & Q-Avail. */
export function BomForm({
  mode, bomId, options, initial, backHref,
}: {
  mode: "create" | "edit";
  bomId?: number;
  options: BomFormOptions;
  initial?: BomFormInitial;
  backHref: string;
}) {
  const router = useRouter();
  const itemById = useMemo(() => new Map(options.items.map((i) => [i.id, i])), [options.items]);
  const [code, setCode] = useState(initial?.code ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [nameTouched, setNameTouched] = useState(mode === "edit");
  const [finishedItemId, setFinishedItemId] = useState(initial?.finishedItemId ? String(initial.finishedItemId) : "");
  const [bomType, setBomType] = useState<"MANUFACTURE" | "KIT">(initial?.bomType ?? "MANUFACTURE");
  const [isActive, setIsActive] = useState(initial?.isActive ?? true);
  const [notes, setNotes] = useState(initial?.notes ?? "");
  // "" = standard BOM; a project id = a PROJECT BOM (its own active-BOM partition).
  const [projectId, setProjectId] = useState(initial?.projectId ? String(initial.projectId) : "");
  const [plannerQty, setPlannerQty] = useState("1");
  const draftStatus = !!initial?.status && isBomUnapproved(initial.status);
  // Drafts (and every new BOM under the approval control) become active only when approved.
  const activationAllowed = !draftStatus && !(mode === "create" && options.approvalRequired);
  const isRevision = !!initial?.supersedesCode;
  const projectLocked = isRevision;
  const [rows, setRows] = useState<Row[]>(() => {
    const start = (initial?.lines ?? []).map((l) => ({
      key: nextKey(),
      id: l.id,
      itemId: String(l.itemId),
      size: l.size ?? "",
      uomId: l.uomId ? String(l.uomId) : "",
      qty: String(l.qty),
      scrapPct: l.scrapPct ? String(l.scrapPct) : "",
      make: l.make ?? "",
      vendorId: l.vendorId ? String(l.vendorId) : "",
      rate: l.rate === null || l.rate === undefined ? "" : String(l.rate),
      remarks: l.remarks ?? "",
    }));
    return [...start, emptyRow()];
  });
  // Row whose component picker should take focus once it has rendered (Enter → next / new line).
  const pendingFocus = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const key = pendingFocus.current;
    if (!key) return;
    const el = document.getElementById(`bomline-${key}-item`);
    if (el) {
      pendingFocus.current = null;
      el.focus();
    }
  }, [rows]);

  const itemOptions: ComboOption[] = useMemo(() => options.items.map((i) => ({
    value: String(i.id),
    label: `${i.code} · ${i.name}`,
    sub: [
      ITEM_TYPE_LABEL[i.type] ?? i.type,
      i.uom,
      i.partNo ? `Part ${i.partNo}` : null,
      options.stockVisible && i.free !== null ? `Q-Avail ${fmtQty(i.free)}${i.uom ? ` ${i.uom}` : ""}` : null,
      i.isActive ? null : "inactive",
    ].filter(Boolean).join(" · "),
    keywords: [i.partNo, i.size, i.type].filter(Boolean).join(" "),
    tag: i.activeBom ? "Sub-BOM" : undefined,
  })), [options.items, options.stockVisible]);

  const vendorOptions: ComboOption[] = useMemo(() => options.vendors.map((v) => ({
    value: String(v.id),
    label: v.name,
    sub: `${v.code}${v.type === "BOTH" ? " · customer & supplier" : ""}`,
  })), [options.vendors]);

  const fg = finishedItemId ? itemById.get(Number(finishedItemId)) : undefined;
  // The active BOM that would clash: same item AND same partition (standard, or the same project).
  const otherActive = fg?.activeBom && fg.activeBom.id !== bomId && (fg.activeBom.projectId ?? null) === (projectId ? Number(projectId) : null) ? fg.activeBom : null;
  const selectedProject = projectId ? options.projects.find((p) => String(p.id) === projectId) : undefined;
  const qtyPlan = Math.max(Number(plannerQty) || 0, 0);

  // ── per-row derived values ──
  const derived = useMemo(() => {
    const seen = new Map<string, number>();
    return rows.map((r, index) => {
      const item = r.itemId ? itemById.get(Number(r.itemId)) : undefined;
      const qty = n(r.qty) ?? 0;
      const scrap = Math.min(Math.max(n(r.scrapPct) ?? 0, 0), 100);
      const factor = stockFactor(r, item);
      const ownRate = n(r.rate);
      const fallback = item?.rate ?? null;
      const costPerUnit = ownRate !== null ? qty * (1 + scrap / 100) * ownRate : qty * factor * (1 + scrap / 100) * (fallback ?? 0);
      const required = qty * factor * qtyPlan * (1 + scrap / 100);
      const free = item?.free ?? null;
      const short = options.stockVisible && free !== null && item && qty > 0 && required > free + 0.0005;
      let dupOf: number | null = null;
      if (item) {
        const key = `${item.id}|${sizeKey(r.size)}`;
        if (seen.has(key)) dupOf = seen.get(key)!;
        else seen.set(key, index + 1);
      }
      const isFg = !!item && String(item.id) === finishedItemId;
      return { item, qty, scrap, factor, ownRate, fallback, costPerUnit, required, free, short, dupOf, isFg, missingRate: !!item && ownRate === null && !fallback };
    });
  }, [rows, itemById, qtyPlan, finishedItemId, options.stockVisible]);

  const filled = rows.filter(hasContent);
  const costPerUnit = derived.reduce((s, d, i) => s + (hasContent(rows[i]) ? d.costPerUnit : 0), 0);
  const shortCount = derived.filter((d, i) => hasContent(rows[i]) && d.short).length;
  const missingRates = derived.filter((d, i) => hasContent(rows[i]) && d.missingRate).length;
  const problems = derived.filter((d, i) => hasContent(rows[i]) && (d.dupOf || d.isFg)).length;

  function setRow(key: string, patch: Partial<Row>) {
    setRows((rs) => {
      const next = rs.map((r) => (r.key === key ? { ...r, ...patch } : r));
      const last = next[next.length - 1];
      return last && hasContent(last) ? [...next, emptyRow()] : next;
    });
  }

  function pickItem(row: Row, value: string) {
    const item = value ? itemById.get(Number(value)) : undefined;
    const patch: Partial<Row> = { itemId: value };
    if (item) {
      patch.uomId = item.uomId ? String(item.uomId) : "";
      if (!row.vendorId && item.preferredVendorId && options.vendors.some((v) => v.id === item.preferredVendorId)) patch.vendorId = String(item.preferredVendorId);
      if (!row.qty) patch.qty = "1";
      if (!row.size && item.size) patch.size = item.size;
    }
    setRow(row.key, patch);
  }

  function goNext(index: number) {
    const next = rows[index + 1];
    if (next) {
      document.getElementById(`bomline-${next.key}-item`)?.focus();
    } else {
      const fresh = emptyRow();
      pendingFocus.current = fresh.key;
      setRows((rs) => [...rs, fresh]);
    }
  }

  function onCellKey(e: React.KeyboardEvent, index: number) {
    if (e.key === "Enter") {
      e.preventDefault();
      goNext(index);
    }
  }

  function move(index: number, delta: number) {
    setRows((rs) => {
      const target = index + delta;
      if (target < 0 || target >= rs.length) return rs;
      const next = [...rs];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function duplicate(index: number) {
    setRows((rs) => {
      const src = rs[index];
      const copy: Row = { ...src, key: nextKey(), id: undefined, size: "" };
      const next = [...rs];
      next.splice(index + 1, 0, copy);
      return next;
    });
  }

  function remove(index: number) {
    setRows((rs) => {
      const next = rs.filter((_, i) => i !== index);
      return next.length ? next : [emptyRow()];
    });
  }

  async function save(replaceActive = false): Promise<void> {
    setError("");
    if (!finishedItemId) { setError("Select the finished item this BOM produces."); return; }
    const compact = rows.filter(hasContent);
    const missingItem = compact.findIndex((r) => !r.itemId);
    if (missingItem >= 0) { setError(`Line ${missingItem + 1}: pick a component item, or clear the row.`); setRows([...compact, emptyRow()]); return; }
    if (!compact.length) { setError("Add at least one component line."); return; }
    setRows([...compact, emptyRow()]);
    setBusy(true);
    try {
      const payload = {
        code, name, finishedItemId, bomType, notes, replaceActive,
        ...(activationAllowed ? { isActive } : {}),
        projectId: projectId ? Number(projectId) : null,
        lines: compact.map((r) => ({
          ...(r.id ? { id: r.id } : {}),
          itemId: r.itemId, size: r.size, uomId: r.uomId, qty: r.qty, scrapPct: r.scrapPct,
          make: r.make, vendorId: r.vendorId, rate: r.rate, remarks: r.remarks,
        })),
      };
      const res = await fetch(mode === "create" ? "/api/boms" : `/api/boms/${bomId}`, {
        method: mode === "create" ? "POST" : "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data.code === "ACTIVE_BOM_EXISTS" && !replaceActive) {
        setBusy(false);
        if (window.confirm(`${data.error}\n\nMake this BOM the active one now?`)) return save(true);
        setError(`${data.error} (Untick "Active" to save it as an alternate BOM.)`);
        return;
      }
      if (!res.ok) throw new Error(data.error || "Save failed");
      router.push(`/boms/${data.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  const title = mode === "create" ? "New bill of materials" : `Edit BOM ${initial?.code ?? ""}`;
  const subtitle = mode === "create"
    ? `Pick the finished item, then list what goes into ONE unit.${options.approvalRequired ? " The BOM is saved as a draft and needs approval before use." : ""} Enter moves to the next line · Ctrl+Enter saves.`
    : draftStatus
      ? `${bomStatusLabel(initial?.status)} r${initial?.revision ?? 1}${isRevision ? ` (revises ${initial?.supersedesCode})` : ""} — saving keeps the revision number. Submit it for approval from the BOM page. Ctrl+Enter saves.`
      : `Saving creates revision r${(initial?.revision ?? 1) + 1}. Enter moves to the next line · Ctrl+Enter saves.`;

  return (
    <form
      onSubmit={(e) => { e.preventDefault(); void save(); }}
      onKeyDown={(e) => {
        if (e.key !== "Enter") return;
        // Ctrl/⌘ + Enter saves from anywhere; a plain Enter never submits (it moves between lines).
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); if (!busy) void save(); return; }
        if ((e.target as HTMLElement).tagName === "INPUT") e.preventDefault();
      }}
    >
      <PageHeader title={title} subtitle={subtitle} actions={
        <>
          <Button variant="secondary" onClick={() => router.push(backHref)}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : mode === "create" ? "Create BOM" : "Save BOM"}</Button>
        </>
      } />
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Finished item" className="sm:col-span-2"
            hint={fg ? [fg.uom ? `Unit ${fg.uom}` : null, options.stockVisible && fg.onHand !== null ? `In stock ${fmtQty(fg.onHand)}` : null, ITEM_TYPE_LABEL[fg.type] ?? fg.type].filter(Boolean).join(" · ") : "Search by code, name or part number"}>
            <Combo
              id="bom-finished-item"
              ariaLabel="Finished item"
              options={itemOptions}
              value={finishedItemId}
              placeholder="Search finished item…"
              invalid={!!error && !finishedItemId}
              onChange={(v) => {
                setFinishedItemId(v);
                const item = v ? itemById.get(Number(v)) : undefined;
                if (item && !nameTouched) setName(item.name);
              }}
              onEnter={() => document.getElementById("bom-code")?.focus()}
            />
          </Field>
          <Field label="BOM type" hint={bomType === "KIT" ? "Kit: components supplied together, no conversion step" : "Manufacture: produced through a production batch"}>
            <Select value={bomType} onChange={(e) => setBomType(e.target.value as "MANUFACTURE" | "KIT")}>
              <option value="MANUFACTURE">Manufacture</option>
              <option value="KIT">Kit</option>
            </Select>
          </Field>
          <Field label="Quantity to produce" hint="Planner only — not saved. Drives required qty, shortages and cost.">
            <Input type="number" min="0" step="any" value={plannerQty} onChange={(e) => setPlannerQty(e.target.value)} />
          </Field>
          <Field label="BOM code" hint={mode === "create" ? (options.approvalRequired ? "Leave blank for the next BOM number (BOM-YY-NNNNN)" : `Leave blank for ${fg ? `BOM-${fg.code}` : "BOM-<item code>"}`) : undefined}>
            <Input id="bom-code" value={code} placeholder={fg ? `BOM-${fg.code}` : "BOM-…"} maxLength={40}
              onChange={(e) => setCode(e.target.value.toUpperCase())} />
          </Field>
          <Field label="Name" className="sm:col-span-2">
            <Input value={name} maxLength={200} placeholder={fg?.name ?? "Describe the BOM"}
              onChange={(e) => { setName(e.target.value); setNameTouched(true); }} />
          </Field>
          {activationAllowed ? (
            <div className="flex flex-col justify-end gap-1">
              <label className="inline-flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-indigo-600" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
                Active BOM for this item
              </label>
              <span className="text-[11px] text-slate-400">Only the active BOM is used for production and sub-assembly explosion.</span>
            </div>
          ) : (
            <div className="flex flex-col justify-end gap-1 text-[11px] text-slate-500">
              <span className="inline-flex items-center gap-1 font-medium text-slate-700"><Info className="h-3.5 w-3.5" /> Needs approval</span>
              <span>Saved as a draft. It becomes the active BOM when it is approved.</span>
            </div>
          )}
          {(options.projects.length > 0 || projectId) && (
            <Field label="Project" className="sm:col-span-2"
              hint={projectLocked
                ? "A revision keeps the project of the BOM it revises."
                : projectId
                  ? "Project BOM: used for this project's work; the standard BOM stays active for everything else."
                  : "Standard BOM: used everywhere unless a project has its own BOM for this item."}>
              <Select id="bom-project" value={projectId} disabled={projectLocked} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">Standard BOM (all projects)</option>
                {projectId && !selectedProject && <option value={projectId}>Project #{projectId}</option>}
                {options.projects.map((p) => <option key={p.id} value={String(p.id)}>{p.code} · {p.name}</option>)}
              </Select>
            </Field>
          )}
          <Field label="Notes" className="sm:col-span-2 lg:col-span-4">
            <Textarea rows={2} value={notes} maxLength={2000} placeholder="Drawing ref., machining allowance, special instructions…" onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>

        {otherActive && isActive && (
          <p className="mt-4 flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {fg?.code} already has an active BOM{projectId ? " for this project" : ""}{" "}
              <Link href={`/boms/${otherActive.id}`} className="font-semibold underline" target="_blank">{otherActive.code}</Link>.
              Saving this one as active will ask you to replace it — or untick &quot;Active&quot; to keep this as an alternate.
            </span>
          </p>
        )}

        {/* ── component grid ── */}
        <div className="mt-6 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full min-w-[1200px] border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
                <th className="w-8 px-2 py-2 font-semibold">#</th>
                <th className="min-w-[16rem] px-2 py-2 font-semibold">Component</th>
                <th className="w-28 px-2 py-2 font-semibold">Size</th>
                <th className="w-28 px-2 py-2 font-semibold">UOM</th>
                <th className="w-24 px-2 py-2 text-right font-semibold">Qty / unit</th>
                <th className="w-20 px-2 py-2 text-right font-semibold">Scrap %</th>
                <th className="w-28 px-2 py-2 font-semibold">Make</th>
                <th className="min-w-[12rem] px-2 py-2 font-semibold">Vendor</th>
                <th className="w-28 px-2 py-2 text-right font-semibold">Rate</th>
                <th className="w-28 px-2 py-2 text-right font-semibold">Cost / unit</th>
                {options.stockVisible && <th className="w-28 px-2 py-2 text-right font-semibold" title="Free stock (available to promise) = stock in usable stores − held lots − open reservations and open production (WIP, QC-hold and rejected stores excluded)">Q-Avail</th>}
                <th className="w-28 px-2 py-2 text-right font-semibold">Req. for {fmtQty(qtyPlan)}</th>
                <th className="w-40 px-2 py-2 font-semibold">Remarks</th>
                <th className="w-24" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((r, i) => {
                const d = derived[i];
                const item = d.item;
                const uomChoices = item
                  ? [
                      ...(item.uomId ? [{ id: item.uomId, label: `${item.uom ?? "Stock"} (stock)` }] : options.uoms.map((u) => ({ id: u.id, label: u.code }))),
                      ...(item.altUomId && item.altUomId !== item.uomId ? [{ id: item.altUomId, label: `${item.altUom} (1 ${item.uom ?? "unit"} = ${item.altFactor ?? "?"} ${item.altUom})` }] : []),
                    ]
                  : [];
                const rowProblem = d.dupOf ? `Same item${r.size ? " and size" : ""} as line ${d.dupOf} — merge the rows or set a different size` : d.isFg ? "This is the finished item itself" : "";
                return (
                  <tr key={r.key} className={cn("align-top", rowProblem ? "bg-rose-50/60" : d.short ? "bg-amber-50/50" : "")}>
                    <td className="px-2 py-2 text-xs tabular-nums text-slate-400">{hasContent(r) ? i + 1 : ""}</td>
                    <td className="px-2 py-1.5">
                      <Combo
                        id={`bomline-${r.key}-item`}
                        ariaLabel={`Component ${i + 1}`}
                        options={itemOptions}
                        value={r.itemId}
                        placeholder="Search item…"
                        invalid={!!rowProblem}
                        onChange={(v) => pickItem(r, v)}
                        onEnter={() => document.getElementById(`bomline-${r.key}-qty`)?.focus()}
                      />
                      {rowProblem && <p className="mt-1 text-[11px] text-rose-600">{rowProblem}</p>}
                      {item?.activeBom && !rowProblem && (
                        <p className="mt-1 text-[11px] text-indigo-600">Sub-assembly · <Link href={`/boms/${item.activeBom.id}`} target="_blank" className="underline">{item.activeBom.code}</Link></p>
                      )}
                    </td>
                    <td className="px-2 py-1.5">
                      <Input id={`bomline-${r.key}-size`} aria-label={`Size ${i + 1}`} value={r.size} maxLength={100} placeholder="e.g. Ø20×95"
                        className="!py-1.5" onChange={(e) => setRow(r.key, { size: e.target.value })} onKeyDown={(e) => onCellKey(e, i)} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Select aria-label={`UOM ${i + 1}`} value={r.uomId} disabled={!item} className="!py-1.5" onChange={(e) => setRow(r.key, { uomId: e.target.value })}>
                        {!item && <option value="">—</option>}
                        {item && !item.uomId && <option value="">Stock unit</option>}
                        {uomChoices.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
                      </Select>
                    </td>
                    <td className="px-2 py-1.5">
                      <Input id={`bomline-${r.key}-qty`} aria-label={`Qty per unit ${i + 1}`} type="number" min="0" step="any" value={r.qty}
                        className="!py-1.5 text-right" onChange={(e) => setRow(r.key, { qty: e.target.value })} onKeyDown={(e) => onCellKey(e, i)} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input aria-label={`Scrap % ${i + 1}`} type="number" min="0" max="100" step="any" value={r.scrapPct} placeholder="0"
                        className="!py-1.5 text-right" onChange={(e) => setRow(r.key, { scrapPct: e.target.value })} onKeyDown={(e) => onCellKey(e, i)} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input aria-label={`Make ${i + 1}`} value={r.make} maxLength={100} placeholder="Brand / make"
                        className="!py-1.5" onChange={(e) => setRow(r.key, { make: e.target.value })} onKeyDown={(e) => onCellKey(e, i)} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Combo ariaLabel={`Vendor ${i + 1}`} options={vendorOptions} value={r.vendorId} placeholder="Supplier…"
                        onChange={(v) => setRow(r.key, { vendorId: v })} onEnter={() => goNext(i)} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input aria-label={`Rate ${i + 1}`} type="number" min="0" step="any" value={r.rate}
                        placeholder={d.fallback ? String(d.fallback) : "0"}
                        title={d.fallback && !r.rate ? `Blank = ${RATE_SOURCE[item?.rateSource ?? ""] ?? "item rate"} ${d.fallback}` : undefined}
                        className="!py-1.5 text-right" onChange={(e) => setRow(r.key, { rate: e.target.value })} onKeyDown={(e) => onCellKey(e, i)} />
                      {item && !r.rate && (
                        <p className="mt-1 text-right text-[10px] text-slate-400">{d.fallback ? RATE_SOURCE[item.rateSource ?? ""] ?? "item rate" : "no rate"}</p>
                      )}
                    </td>
                    <td className={cn("px-2 py-2 text-right tabular-nums", d.missingRate ? "text-slate-400" : "text-slate-800")}>
                      {item ? fmtMoney(d.costPerUnit) : ""}
                    </td>
                    {options.stockVisible && (
                      <td className="px-2 py-2 text-right tabular-nums" title={item && item.onHand !== null ? `On hand ${fmtQty(item.onHand)} − reserved ${fmtQty(item.reserved ?? 0)}` : undefined}>
                        {item && d.free !== null ? <span className={d.short ? "font-semibold text-rose-600" : "text-emerald-700"}>{fmtQty(d.free)}</span> : ""}
                      </td>
                    )}
                    <td className={cn("px-2 py-2 text-right tabular-nums", d.short ? "font-semibold text-rose-600" : "text-slate-700")}>
                      {item && d.qty > 0 ? <>{fmtQty(Math.round(d.required * 1000) / 1000)}<span className="ml-1 text-[10px] font-normal text-slate-400">{item.uom ?? ""}</span></> : ""}
                    </td>
                    <td className="px-2 py-1.5">
                      <Input aria-label={`Remarks ${i + 1}`} value={r.remarks} maxLength={500}
                        className="!py-1.5" onChange={(e) => setRow(r.key, { remarks: e.target.value })} onKeyDown={(e) => onCellKey(e, i)} />
                    </td>
                    <td className="px-1 py-2">
                      <div className="flex items-center gap-0.5 text-slate-400">
                        <button type="button" tabIndex={-1} title="Move up" aria-label={`Move line ${i + 1} up`} onClick={() => move(i, -1)} className="rounded p-1 hover:bg-slate-100 hover:text-slate-700"><ArrowUp className="h-3.5 w-3.5" /></button>
                        <button type="button" tabIndex={-1} title="Move down" aria-label={`Move line ${i + 1} down`} onClick={() => move(i, 1)} className="rounded p-1 hover:bg-slate-100 hover:text-slate-700"><ArrowDown className="h-3.5 w-3.5" /></button>
                        <button type="button" tabIndex={-1} title="Duplicate (e.g. same item, another size)" aria-label={`Duplicate line ${i + 1}`} onClick={() => duplicate(i)} className="rounded p-1 hover:bg-slate-100 hover:text-slate-700"><CopyPlus className="h-3.5 w-3.5" /></button>
                        <button type="button" tabIndex={-1} title="Remove line" aria-label={`Remove line ${i + 1}`} onClick={() => remove(i)} className="rounded p-1 hover:bg-rose-50 hover:text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <Button variant="ghost" size="sm" onClick={() => goNext(rows.length - 1)}>
            <Plus className="h-3.5 w-3.5" /> Add line
          </Button>
          <p className="flex items-center gap-1 text-[11px] text-slate-400">
            <Info className="h-3.5 w-3.5" /> Qty is per ONE finished unit. Required = qty × quantity to produce × (1 + scrap %). Blank rate uses the item&apos;s cost.
          </p>
        </div>

        {/* ── totals ── */}
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Stat label="Component lines" value={String(filled.length)} />
          <Stat label="Material cost / unit" value={fmtMoney(costPerUnit)} tone="indigo" />
          <Stat label={`Cost for ${fmtQty(qtyPlan)} unit(s)`} value={fmtMoney(costPerUnit * qtyPlan)} />
          {options.stockVisible
            ? <Stat label={`Lines short for ${fmtQty(qtyPlan)}`} value={String(shortCount)} tone={shortCount ? "rose" : "emerald"} />
            : <Stat label="Stock" value="Hidden for your role" />}
          <Stat label="Lines without a rate" value={String(missingRates)} tone={missingRates ? "amber" : "emerald"} />
        </div>
        {problems > 0 && (
          <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">
            {problems} line{problems > 1 ? "s need" : " needs"} attention (highlighted in red) before the BOM can be saved.
          </p>
        )}
      </div>
    </form>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "indigo" | "rose" | "emerald" | "amber" }) {
  const toneCls = tone === "indigo" ? "text-indigo-700" : tone === "rose" ? "text-rose-600" : tone === "emerald" ? "text-emerald-700" : tone === "amber" ? "text-amber-700" : "text-slate-800";
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2 ring-1 ring-slate-200">
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={cn("mt-0.5 text-base font-semibold tabular-nums", toneCls)}>{value}</div>
    </div>
  );
}
