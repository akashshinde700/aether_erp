"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Download, Plus, Search, X } from "lucide-react";
import { cn } from "@/components/ui";
import { fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { csvCell } from "@/lib/csv";
import { ITEM_TYPE_OPTIONS, isManufacturedType, itemTypeLabel } from "./itemFormValues";

export type ItemListRow = {
  id: number;
  code: string;
  name: string;
  type: string;
  /** Full category path ("Group › Category › Sub-category"). */
  category: string;
  categoryId: number | null;
  uom: string;
  metal: string;
  size: string;
  shape: string;
  partNo: string;
  drawingNo: string;
  brand: string;
  barcode: string;
  description: string;
  hsnCode: string;
  hsnPending: boolean;
  gstRate: number;
  purchaseRate: number | null;
  saleRate: number | null;
  stock: number;
  /** Round 6: available to promise (stores − held lots − reservations), as on /stock/availability. */
  atp: number;
  minStock: number;
  reorderQty: number | null;
  rack: string;
  vendor: string;
  boms: number;
  isActive: boolean;
};

/** A category filter choice: picking it shows its items and those of every category below it. */
export type ItemCategoryFilter = { id: number; label: string; depth: number; ids: number[] };

export type ItemTableFilters = { type: string; q: string; category: string; metal: string; stock: string; status: "active" | "inactive" | "all" };

type SortKey = "code" | "name" | "stock" | "atp" | "saleRate" | "purchaseRate";
const TYPE_TONE: Record<string, string> = {
  RAW_MATERIAL: "bg-amber-50 text-amber-700 ring-amber-200",
  SEMI_FINISHED: "bg-sky-50 text-sky-700 ring-sky-200",
  FINISHED: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  CONSUMABLE: "bg-slate-100 text-slate-700 ring-slate-200",
  SERVICE: "bg-violet-50 text-violet-700 ring-violet-200",
};
const PAGE_SIZE = 25;
const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");

/** A sortable column header (declared at module level so React keeps it the same component type across renders). */
function SortHead({ k, label, right, sort, onSort }: {
  k: SortKey; label: string; right?: boolean; sort: { key: SortKey; dir: 1 | -1 }; onSort: (key: SortKey) => void;
}) {
  return (
    <th className={cn("px-3 py-2 font-semibold", right ? "text-right" : "text-left")}>
      <button type="button" onClick={() => onSort(k)} className={cn("inline-flex items-center gap-1 uppercase hover:text-slate-800", sort.key === k && "text-slate-800")}>
        {label}{sort.key === k && (sort.dir === 1 ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
      </button>
    </th>
  );
}

function stockState(r: ItemListRow): "out" | "low" | "ok" | "na" {
  if (r.type === "SERVICE") return "na";
  if (r.stock <= 0) return "out";
  if (r.minStock > 0 && r.stock < r.minStock) return "low";
  return "ok";
}

export function ItemTable({ rows, canWrite, canBom, categories, metals, initial }: {
  rows: ItemListRow[];
  canWrite: boolean;
  canBom: boolean;
  categories: ItemCategoryFilter[];
  metals: string[];
  initial: ItemTableFilters;
}) {
  const router = useRouter();
  const searchRef = useRef<HTMLInputElement>(null);
  const [type, setType] = useState(initial.type);
  const [q, setQ] = useState(initial.q);
  const [category, setCategory] = useState(initial.category);
  const [metal, setMetal] = useState(initial.metal);
  const [stock, setStock] = useState(initial.stock);
  const [status, setStatus] = useState(initial.status);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "code", dir: 1 });
  const [page, setPage] = useState(1);

  const indexed = useMemo(() => rows.map((r) => ({
    r,
    hay: norm([r.code, r.name, r.partNo, r.drawingNo, r.brand, r.barcode, r.hsnCode, r.metal, r.size, r.shape, r.category, r.description, r.vendor, r.rack].join(" \u0001 ")),
  })), [rows]);

  useEffect(() => {
    const t = setTimeout(() => {
      const sp = new URLSearchParams();
      if (type) sp.set("type", type);
      if (q.trim()) sp.set("q", q.trim());
      if (category) sp.set("category", category);
      if (metal) sp.set("metal", metal);
      if (stock) sp.set("stock", stock);
      if (status !== "active") sp.set("status", status);
      const next = sp.toString();
      if (next !== window.location.search.replace(/^\?/, "")) {
        window.history.replaceState(window.history.state, "", next ? `${window.location.pathname}?${next}` : window.location.pathname);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [type, q, category, metal, stock, status]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const el = e.target as HTMLElement | null;
      const typing = el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
      if (e.key === "/" && !typing) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Round 6: a category shows its own items and those of every category below it.
  const categoryIds = useMemo(() => new Set(categories.find((c) => String(c.id) === category)?.ids ?? []), [categories, category]);

  const base = useMemo(() => {
    const tokens = norm(q).split(/\s+/).filter(Boolean);
    return indexed.filter(({ r, hay }) =>
      (status === "all" || (status === "active" ? r.isActive : !r.isActive)) &&
      (!category || (r.categoryId !== null && categoryIds.has(r.categoryId))) &&
      (!metal || r.metal === metal) &&
      (!stock || (stock === "nohsn" ? !r.hsnCode : stock === "low" ? ["low", "out"].includes(stockState(r)) : stockState(r) === stock)) &&
      (!tokens.length || tokens.every((t) => hay.includes(t))));
  }, [indexed, q, category, categoryIds, metal, stock, status]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { "": base.length };
    for (const { r } of base) c[r.type] = (c[r.type] ?? 0) + 1;
    return c;
  }, [base]);

  const filtered = useMemo(() => {
    const out = base.filter(({ r }) => !type || r.type === type).map((x) => x.r);
    out.sort((a, b) => {
      const va = a[sort.key];
      const vb = b[sort.key];
      if (typeof va === "number" || typeof vb === "number" || va === null || vb === null) return ((Number(va ?? -1)) - (Number(vb ?? -1))) * sort.dir;
      return String(va).localeCompare(String(vb), "en-IN", { sensitivity: "base", numeric: true }) * sort.dir;
    });
    return out;
  }, [base, type, sort]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const cur = Math.min(page, pages);
  const slice = filtered.slice((cur - 1) * PAGE_SIZE, cur * PAGE_SIZE);
  const lowCount = rows.filter((r) => r.isActive && ["low", "out"].includes(stockState(r))).length;
  const noHsn = rows.filter((r) => r.isActive && !r.hsnCode).length;
  const anyFilter = Boolean(q.trim() || category || metal || stock || status !== "active");

  function reset() {
    setQ(""); setCategory(""); setMetal(""); setStock(""); setStatus("active"); setPage(1);
  }
  function toggleSort(key: SortKey) {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === "stock" || key === "atp" || key.endsWith("Rate") ? -1 : 1 }));
  }
  function exportCsv() {
    const head = ["Code", "Name", "Type", "Category", "UOM", "Metal", "Size", "Shape", "Part no.", "Drawing no.", "Brand", "Barcode", "HSN", "GST %",
      "Purchase rate", "Sale rate", "Stock", "Available", "Min stock", "Reorder qty", "Rack", "Preferred vendor", "Active"];
    const lines = [head.map(csvCell).join(",")];
    for (const r of filtered) {
      lines.push([r.code, r.name, itemTypeLabel(r.type), r.category, r.uom, r.metal, r.size, r.shape, r.partNo, r.drawingNo, r.brand, r.barcode, r.hsnCode,
        r.gstRate, r.purchaseRate ?? "", r.saleRate ?? "", r.stock, r.type === "SERVICE" ? "" : r.atp, r.minStock, r.reorderQty ?? "", r.rack, r.vendor, r.isActive ? "Yes" : "No"].map(csvCell).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `items-${todayISO()}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const selectCls = "rounded-md border-0 bg-white px-2.5 py-2 text-xs text-slate-700 ring-1 ring-slate-200";

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-1 border-b border-slate-200">
        {[{ value: "", label: "All" }, ...ITEM_TYPE_OPTIONS].map((t) => (
          <button key={t.value} type="button" onClick={() => { setType(t.value); setPage(1); }}
            className={cn("-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium",
              type === t.value ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-800")}>
            {t.label}
            <span className={cn("rounded-full px-1.5 text-[10px] font-semibold", type === t.value ? "bg-indigo-100 text-indigo-700" : "bg-slate-100 text-slate-500")}>{counts[t.value] ?? 0}</span>
          </button>
        ))}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-md flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
          <input ref={searchRef} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} aria-label="Search items"
            placeholder="Search code, name, part / drawing no., HSN, metal, size, barcode…  (press /)"
            className="w-full rounded-md border-0 bg-white py-2 pl-8 pr-8 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500" />
          {q && <button type="button" onClick={() => setQ("")} aria-label="Clear search" className="absolute right-2 top-2 rounded p-0.5 text-slate-400 hover:text-slate-700"><X className="h-4 w-4" /></button>}
        </div>
        <select value={category} onChange={(e) => { setCategory(e.target.value); setPage(1); }} aria-label="Category" className={selectCls}>
          <option value="">Category: all</option>
          {categories.map((c) => <option key={c.id} value={String(c.id)}>{`${"\u00a0\u00a0".repeat(Math.max(0, c.depth - 1))}${c.label}`}</option>)}
        </select>
        <select value={metal} onChange={(e) => { setMetal(e.target.value); setPage(1); }} aria-label="Material" className={selectCls}>
          <option value="">Material: all</option>
          {metals.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <select value={stock} onChange={(e) => { setStock(e.target.value); setPage(1); }} aria-label="Stock" className={selectCls}>
          <option value="">Stock: all</option>
          <option value="low">Below min stock{lowCount ? ` (${lowCount})` : ""}</option>
          <option value="out">Out of stock</option>
          <option value="ok">In stock</option>
          <option value="nohsn">HSN missing{noHsn ? ` (${noHsn})` : ""}</option>
        </select>
        <select value={status} onChange={(e) => { setStatus(e.target.value as typeof status); setPage(1); }} aria-label="Status" className={selectCls}>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
          <option value="all">Active + inactive</option>
        </select>
        {anyFilter && <button type="button" onClick={reset} className="rounded-md px-2 py-1 text-[11px] font-medium text-indigo-600 hover:bg-indigo-50">Clear filters</button>}
        {filtered.length > 0 && (
          <button type="button" onClick={exportCsv} className="ml-auto flex items-center gap-1.5 rounded-md bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50">
            <Download className="h-3.5 w-3.5" /> Export CSV
          </button>
        )}
      </div>

      <div className="overflow-x-auto rounded-lg bg-white ring-1 ring-slate-200">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <SortHead k="code" label="Code" sort={sort} onSort={toggleSort} />
              <SortHead k="name" label="Name" sort={sort} onSort={toggleSort} />
              <th className="px-3 py-2 text-left font-semibold">Type</th>
              <th className="px-3 py-2 text-left font-semibold">Material / size</th>
              <th className="px-3 py-2 text-left font-semibold">HSN · GST</th>
              <SortHead k="stock" label="Stock" right sort={sort} onSort={toggleSort} />
              <SortHead k="atp" label="Avail" right sort={sort} onSort={toggleSort} />
              <SortHead k="purchaseRate" label="Purchase" right sort={sort} onSort={toggleSort} />
              <SortHead k="saleRate" label="Sale" right sort={sort} onSort={toggleSort} />
              <th className="px-3 py-2 text-left font-semibold">Vendor</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {slice.length === 0 && (
              <tr><td colSpan={11} className="px-3 py-10 text-center">
                <p className="text-sm text-slate-500">{rows.length === 0 ? "No items yet." : <>No item matches{q ? <> “<span className="font-medium text-slate-700">{q}</span>”</> : ""}.</>}</p>
                <div className="mt-2 flex justify-center gap-2">
                  {anyFilter && <button type="button" onClick={reset} className="rounded-md px-2.5 py-1 text-xs font-medium text-indigo-600 ring-1 ring-indigo-200 hover:bg-indigo-50">Clear filters</button>}
                  {canWrite && <Link href={`/items/new${type ? `?type=${type}` : ""}`} className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-700"><Plus className="h-3.5 w-3.5" />New item</Link>}
                </div>
              </td></tr>
            )}
            {slice.map((r) => {
              const href = `/items/${r.id}`;
              const s = stockState(r);
              return (
                <tr key={r.id} className={cn("cursor-pointer hover:bg-indigo-50/40", !r.isActive && "opacity-60")}
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest("a, button, input, select")) return;
                    if (e.ctrlKey || e.metaKey) window.open(href, "_blank", "noopener");
                    else router.push(href);
                  }}>
                  <td className="whitespace-nowrap px-3 py-2"><Link href={href} className="font-mono text-xs font-medium text-indigo-700 hover:underline">{r.code}</Link></td>
                  <td className="px-3 py-2">
                    <div className="font-medium text-slate-900">{r.name}</div>
                    {(r.partNo || r.drawingNo || r.category) && (
                      <div className="text-[11px] text-slate-400">{[r.category, r.partNo && `P/N ${r.partNo}`, r.drawingNo && `DRG ${r.drawingNo}`].filter(Boolean).join(" · ")}</div>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <span className={cn("inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset", TYPE_TONE[r.type] ?? TYPE_TONE.CONSUMABLE)}>{itemTypeLabel(r.type)}</span>
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-600">{[r.metal, r.size, r.shape].filter(Boolean).join(" · ") || <span className="text-slate-300">—</span>}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-xs">
                    {r.hsnCode ? <span className="font-mono text-slate-700">{r.hsnCode}</span> : <span className="font-medium text-amber-600">HSN missing</span>}
                    {r.hsnPending && <span className="ml-1 rounded-full bg-amber-50 px-1.5 text-[10px] font-semibold text-amber-700 ring-1 ring-amber-200">approval</span>}
                    <span className="text-slate-400"> · {r.gstRate}%</span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    {s === "na" ? <span className="text-xs text-slate-300">—</span> : (
                      <>
                        <div className={cn("text-sm font-medium tabular-nums", s === "out" ? "text-rose-600" : s === "low" ? "text-amber-600" : "text-slate-900")}>
                          {fmtQty(r.stock)} <span className="text-[10px] font-normal text-slate-400">{r.uom}</span>
                        </div>
                        {r.minStock > 0 && <div className="text-[10px] text-slate-400">min {fmtQty(r.minStock)}{r.rack ? ` · ${r.rack}` : ""}</div>}
                      </>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right text-sm tabular-nums" title="Available to promise: store stock less held lots and reservations">
                    {s === "na" ? <span className="text-xs text-slate-300">—</span> : (
                      <span className={cn(r.atp < 0 ? "font-medium text-rose-600" : r.atp < r.stock ? "text-amber-700" : "text-slate-700")}>{fmtQty(r.atp)}</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-slate-600">{r.purchaseRate != null ? fmtMoney(r.purchaseRate) : "—"}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-slate-800">{r.saleRate != null ? fmtMoney(r.saleRate) : "—"}</td>
                  <td className="max-w-[160px] truncate px-3 py-2 text-xs text-slate-600" title={r.vendor}>{r.vendor || <span className="text-slate-300">—</span>}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    {canBom && isManufacturedType(r.type) && (
                      r.boms > 0
                        ? <Link href={`/boms?itemId=${r.id}`} className="text-[11px] font-medium text-indigo-700 hover:underline">BOMs ({r.boms})</Link>
                        : <Link href={`/boms/new?itemId=${r.id}`} className="text-[11px] font-medium text-indigo-700 hover:underline">+ BOM</Link>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {filtered.length > PAGE_SIZE && (
        <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
          <span aria-live="polite">Showing {(cur - 1) * PAGE_SIZE + 1}–{Math.min(cur * PAGE_SIZE, filtered.length)} of {filtered.length}</span>
          <div className="flex items-center gap-1">
            <button type="button" aria-label="Previous page" onClick={() => setPage(Math.max(1, cur - 1))} disabled={cur === 1} className="rounded p-1 ring-1 ring-slate-200 disabled:opacity-40"><ChevronLeft className="h-3.5 w-3.5" /></button>
            <span className="px-2">Page {cur} / {pages}</span>
            <button type="button" aria-label="Next page" onClick={() => setPage(Math.min(pages, cur + 1))} disabled={cur === pages} className="rounded p-1 ring-1 ring-slate-200 disabled:opacity-40"><ChevronRight className="h-3.5 w-3.5" /></button>
          </div>
        </div>
      )}
    </div>
  );
}
