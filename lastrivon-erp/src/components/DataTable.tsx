"use client";
import { todayISO } from "@/lib/format";

import { isValidElement, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight, Search, Download, Filter, Plus, SearchX, X } from "lucide-react";
import { Badge, Input } from "./ui";
import { fmtMoney, fmtQty, fmtDate } from "../lib/format";
import { csvCell } from "../lib/csv";
import { highlightSegments, normalizeText, queryTokens } from "../lib/nav";

/**
 * Serializable column contract (server components can pass this to the client):
 * cells render by `type`; derive any custom strings in the server page.
 */
export type Col<Row = Record<string, unknown>> = {
  key: string;
  label: string;
  type?: "text" | "strong" | "docnum" | "money" | "qty" | "num" | "pct" | "date" | "status" | "state" | "badge";
  /**
   * CSV only: export this row field instead of `key`, e.g. the raw `status` behind a rendered
   * status control, or an ISO date behind a due-date chip. Serializable, so server pages can use it.
   */
  exportKey?: string;
  /**
   * CSV only: the value to export for this column. A function, so only client components can pass
   * it (server pages use `exportKey`). Wins over `exportKey`.
   */
  exportValue?: (row: Row) => string | number | null | undefined;
};

export type TableFilter = { key: string; label: string; options: { value: string; label: string }[] };

/** Highlights the search tokens inside plain text cells. */
function marked(text: string, query: string): ReactNode {
  if (!query) return text;
  const parts = highlightSegments(text, query);
  if (parts.length === 1 && !parts[0].match) return text;
  return parts.map((p, i) => (p.match ? <mark key={i} className="rounded-sm bg-amber-100 text-inherit">{p.text}</mark> : <span key={i}>{p.text}</span>));
}

const LAZY = Symbol.for("react.lazy");
const PORTAL = Symbol.for("react.portal");

/**
 * True when a cell value is a React node to render as is (an element, an array, a portal or a
 * lazy node), false for data shown as text (strings, numbers, booleans, dates). Server pages put
 * JSX in their rows; once a table's rows pass ~3.2 KB of the RSC payload, React sends the later
 * elements as lazy references, which are not valid elements — String() printed "[object Object]".
 */
export function isNodeValue(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  if (Array.isArray(v) || isValidElement(v)) return true;
  const tag = (v as { $$typeof?: unknown }).$$typeof;
  return tag === LAZY || tag === PORTAL;
}

/** What one cell shows: React nodes as they are; text (highlighted) for plain values; "-" when empty. */
export function cellContent(v: unknown, t?: Col["type"], query = ""): ReactNode {
  const text = (x: unknown): ReactNode => (isNodeValue(x) ? (x as ReactNode) : marked(String(x ?? "-"), query));
  switch (t) {
    case "strong": return <span className="font-medium text-slate-900">{text(v)}</span>;
    case "docnum": return <span className="font-medium text-indigo-700">{text(v)}</span>;
    case "money": return <span className="tabular-nums">{fmtMoney(v as number | string | null | undefined)}</span>;
    case "qty": return <span className="tabular-nums">{fmtQty(v as number | string | null | undefined)}</span>;
    case "num": return <span className="tabular-nums">{Number(v ?? 0).toLocaleString("en-IN")}</span>;
    case "pct": return <span className="tabular-nums">{Number(v ?? 0).toLocaleString("en-IN")}%</span>;
    case "date": return fmtDate(v as Date | string | null | undefined);
    case "state": return v != null ? String(v).padStart(2, "0") : "-";
    case "status": return <Badge status={String(v ?? "")} />;
    case "badge": return <Badge status="PLAIN" label={String(v ?? "-").replace(/_/g, " ")} />;
    default: return text(v);
  }
}

// Props a text-less component element shows, in order. Not `name`: on controls it is an
// entity name or form field (e.g. <LeadStatusControl status name>), not the cell's text.
const TEXT_PROPS = ["aria-label", "title", "label", "text"];
const ENUM_PROPS = ["status", "stage", "rating", "priority"];
const VALUE_PROPS = ["value"];
const DATE_PROPS = ["date", "dueDate"];

/** "IN_PROGRESS" → "In Progress" (what <Badge status> shows). */
function prettyEnum(s: string): string {
  return s.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

function dayOf(v: Date): string {
  return Number.isNaN(v.getTime()) ? "" : todayISO(v);
}

function rawText(node: unknown, depth: number): string {
  if (node == null || typeof node === "boolean" || depth > 25) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number" || typeof node === "bigint") return String(node);
  if (node instanceof Date) return dayOf(node);
  if (Array.isArray(node)) return node.map((n) => rawText(n, depth + 1)).join(" ");
  if (isValidElement(node)) {
    const props = (node.props ?? {}) as Record<string, unknown>;
    const inner = rawText(props.children, depth + 1);
    if (inner.trim()) return inner;
    // A component element that renders its text itself: <Badge status label>, <Stars value>, <DueChip date>.
    for (const k of TEXT_PROPS) {
      const v = props[k];
      if ((typeof v === "string" && v.trim()) || typeof v === "number") return String(v);
    }
    for (const k of ENUM_PROPS) if (typeof props[k] === "string" && props[k]) return prettyEnum(props[k] as string);
    for (const k of VALUE_PROPS) {
      const v = props[k];
      if ((typeof v === "string" && v.trim()) || typeof v === "number") return String(v);
    }
    for (const k of DATE_PROPS) {
      const v = props[k];
      if (v instanceof Date) return dayOf(v);
      if (typeof v === "string" && v) return v;
    }
    return "";
  }
  if (typeof node === "object" && (node as { $$typeof?: unknown }).$$typeof === LAZY) {
    try {
      const lazy = node as { _payload: unknown; _init: (payload: unknown) => unknown };
      return rawText(lazy._init(lazy._payload), depth + 1);
    } catch { return ""; }
  }
  return "";
}

/**
 * Plain text of a rendered cell (status badge, rating, due-date chip, link) so CSV export and
 * search see what the user sees instead of a blank.
 */
export function nodeText(node: unknown): string {
  return rawText(node, 0).replace(/\s+/g, " ").trim();
}

/** CSV value of one cell: the column's accessor, else its export field, else the shown value. */
export function csvValue<T extends Record<string, unknown>>(row: T, c: Col<T>): unknown {
  let v: unknown;
  if (c.exportValue) {
    try { v = c.exportValue(row); } catch { v = ""; }
  } else {
    v = row[c.exportKey ?? c.key];
  }
  if (v == null) return "";
  if (v instanceof Date) return c.type === "date" ? dayOf(v) : Number.isNaN(v.getTime()) ? "" : v.toISOString();
  if (typeof v === "string") {
    if (c.type === "date" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return dayOf(new Date(v));
    return v.replace(/[\r\n]+/g, " ");
  }
  if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") return v;
  return nodeText(v);
}

/** Text a cell can be found by: the raw value plus what the user sees (dates, ₹ amounts, "IN PROGRESS"). */
export function searchText(v: unknown, t?: Col["type"]): string {
  if (v == null) return "";
  if (isNodeValue(v)) return nodeText(v);
  const raw = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
  switch (t) {
    case "date": return `${raw} ${fmtDate(v as Date | string)}`;
    case "money": return `${raw} ${fmtMoney(v as number | string)}`;
    case "qty": return `${raw} ${fmtQty(v as number | string)}`;
    case "num": case "pct": return `${raw} ${Number(v).toLocaleString("en-IN")}`;
    case "status": case "badge": return `${raw} ${raw.replace(/_/g, " ")}`;
    case "state": return `${raw} ${raw.padStart(2, "0")}`;
    default: return raw;
  }
}

const RIGHT: Col["type"][] = ["money", "qty", "num", "pct"];
const TEXT_TYPES: Col["type"][] = [undefined, "text", "strong", "docnum"];
/** Pages taller than this get a scrolling body with a sticky header. */
const STICKY_AFTER = 15;

/** Clicks on controls inside a row (action buttons, links, inputs) must not also navigate the row. */
function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("a, button, input, select, textarea, label, [role='button']"));
}

type ParamsLike = { get(name: string): string | null } | null;

/** Enum-like columns a link may pre-filter by URL, e.g. /invoices?status=OVERDUE. */
const URL_FILTER_TYPES: Col["type"][] = ["status", "badge"];

/** URL params the table listens to: q, declared filters, enum-like columns. */
function urlParamKeys(filters: TableFilter[] | undefined, columns: Pick<Col, "key" | "type">[]): string[] {
  const keys = new Set<string>((filters ?? []).map((f) => f.key));
  for (const c of columns) if (URL_FILTER_TYPES.includes(c.type)) keys.add(c.key);
  keys.delete("q");
  return [...keys];
}

/**
 * Initial search/filters from the URL. A declared filter takes only one of its options; an
 * enum-like column takes a value that occurs in the rows (case-insensitive, stored as it occurs).
 * Anything else is ignored, so stray or stale params never empty the table.
 */
function urlState<T extends Record<string, unknown>>(params: ParamsLike, keys: string[], filters: TableFilter[] | undefined, rows: T[]) {
  const picked: Record<string, string> = {};
  if (!params) return { q: "", picked };
  const q = (params.get("q") ?? "").slice(0, 200);
  for (const key of keys) {
    const v = params.get(key)?.trim();
    if (!v || v.length > 80) continue;
    const declared = filters?.find((f) => f.key === key);
    if (declared) {
      if (declared.options.some((o) => o.value === v)) picked[key] = v;
      continue;
    }
    const want = v.toLowerCase();
    for (const r of rows) {
      const raw = r[key];
      if (raw != null && !isNodeValue(raw) && String(raw).toLowerCase() === want) { picked[key] = String(raw); break; }
    }
  }
  return { q, picked };
}

/** "PENDING_APPROVAL" → "Pending approval" (chip text for URL filters without a select). */
function prettyValue(v: string): string {
  const t = v.replace(/_/g, " ").trim();
  return t === t.toUpperCase() ? t.charAt(0) + t.slice(1).toLowerCase() : t;
}

export function DataTable<T extends Record<string, unknown>>({
  rows, columns, searchKeys, pageSize = 10, rowHrefPattern, idKey = "id", emptyText, exportName, filters, dateRangeKey,
  searchable, searchPlaceholder, rowHrefKey, emptyAction, pageSizeOptions, syncUrl = true,
}: {
  rows: T[]; columns: Col<T>[]; searchKeys?: string[]; pageSize?: number;
  rowHrefPattern?: string; idKey?: string; emptyText?: string; exportName?: string;
  filters?: TableFilter[]; dateRangeKey?: string;
  /** Quick search when `searchKeys` is not given (searches every column). Default: on when there is more than one page. */
  searchable?: boolean;
  searchPlaceholder?: string;
  /** Row field holding a ready-made link for the row (wins over `rowHrefPattern`). */
  rowHrefKey?: string;
  /** Call to action shown when there are no records at all, e.g. { href: "/items/new", label: "New item" }. */
  emptyAction?: { href: string; label: string };
  /** "Rows per page" choices (default: pageSize, 25, 50, 100). Pass [] to hide the selector. */
  pageSizeOptions?: number[];
  /** Start from `?q=` and declared filter values in the URL (read only; default true). */
  syncUrl?: boolean;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const params = syncUrl ? searchParams : null;
  const paramKeys = urlParamKeys(filters, columns);
  // Identity of the URL values the table reads; a change (same page, new link) re-applies them.
  const urlKey = params ? JSON.stringify([params.get("q") ?? "", ...paramKeys.map((k) => params.get(k) ?? "")]) : "";
  const [initial] = useState(() => urlState(params, paramKeys, filters, rows));
  const [q, setQ] = useState(initial.q);
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<Record<string, string>>(initial.picked);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [size, setSize] = useState(pageSize);
  const [seenUrl, setSeenUrl] = useState(urlKey);
  if (urlKey !== seenUrl) {
    const next = urlState(params, paramKeys, filters, rows);
    setSeenUrl(urlKey);
    setQ(next.q);
    setPicked(next.picked);
    setPage(1);
  }

  const keys = useMemo(() => {
    if (searchKeys?.length) return searchKeys;
    return (searchable ?? rows.length > pageSize) ? columns.map((c) => c.key) : [];
  }, [searchKeys, searchable, rows.length, pageSize, columns]);
  const keySet = useMemo(() => new Set(keys), [keys]);

  const haystacks = useMemo(() => {
    if (!keys.length) return null;
    const typeOf = new Map(columns.map((c) => [c.key, c.type]));
    return rows.map((r) => normalizeText(keys.map((k) => searchText(r[k], typeOf.get(k))).join(" \u0001 ")));
  }, [rows, keys, columns]);

  const query = q.trim();
  const filtered = useMemo(() => {
    let out = rows;
    const tokens = queryTokens(query);
    if (tokens.length && haystacks) {
      out = rows.filter((_, i) => tokens.every((t) => haystacks[i].includes(t)));
    }
    for (const [key, v] of Object.entries(picked)) {
      if (v) out = out.filter((r) => String(r[key] ?? "") === v);
    }
    if (dateRangeKey && (dateFrom || dateTo)) {
      out = out.filter((row) => {
        const value = row[dateRangeKey];
        const day = value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? "").slice(0, 10);
        return (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo);
      });
    }
    return out;
  }, [rows, query, haystacks, filters, picked, dateRangeKey, dateFrom, dateTo]);

  const activeFilters = Object.values(picked).filter(Boolean).length + Number(Boolean(dateFrom || dateTo)) + Number(Boolean(query && keys.length));

  function clearAll() { setPicked({}); setDateFrom(""); setDateTo(""); setQ(""); setPage(1); }

  function exportCsv() {
    const lines = [columns.map((c) => csvCell(c.label)).join(",")];
    for (const r of filtered) lines.push(columns.map((c) => csvCell(csvValue(r, c))).join(","));
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${exportName || "lastrivon-export"}-${todayISO()}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const sizeChoices = useMemo(() => {
    const base = pageSizeOptions ?? [pageSize, 25, 50, 100];
    return Array.from(new Set(base.filter((n) => Number.isInteger(n) && n > 0))).sort((a, b) => a - b);
  }, [pageSizeOptions, pageSize]);

  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const cur = Math.min(page, pages);
  const slice = filtered.slice((cur - 1) * size, cur * size);
  const tall = slice.length > STICKY_AFTER;
  const highlightQuery = keys.length ? query : "";

  function onSearchKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape" && q) { e.preventDefault(); e.stopPropagation(); setQ(""); setPage(1); }
  }

  const countText = filtered.length === rows.length
    ? `${rows.length.toLocaleString("en-IN")} ${rows.length === 1 ? "record" : "records"}`
    : `${filtered.length.toLocaleString("en-IN")} of ${rows.length.toLocaleString("en-IN")} records`;

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {keys.length ? (
          <div className="min-w-[12rem] max-w-xs flex-1">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" aria-hidden="true" />
              <Input value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} onKeyDown={onSearchKey}
                placeholder={searchPlaceholder ?? "Search…"} aria-label={searchPlaceholder ?? "Search this list"}
                className={q ? "pl-8 pr-8" : "pl-8"} />
              {q && (
                <button type="button" onClick={() => { setQ(""); setPage(1); }} aria-label="Clear search" title="Clear search (Esc)"
                  className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        ) : <div />}
        {(filters ?? []).map((f) => (
          <div key={f.key} className="flex items-center gap-1.5">
            <Filter className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            <select value={picked[f.key] ?? ""} aria-label={f.label} className="rounded-md border-0 bg-white px-2.5 py-1.5 text-xs text-slate-700 ring-1 ring-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              onChange={(e) => { setPicked((s) => ({ ...s, [f.key]: e.target.value })); setPage(1); }}>
              <option value="">{f.label}: all</option>
              {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
        ))}
        {Object.entries(picked).filter(([key, v]) => v && !filters?.some((f) => f.key === key)).map(([key, v]) => (
          <button key={key} type="button" title="Remove this filter"
            onClick={() => { setPicked((s) => { const n = { ...s }; delete n[key]; return n; }); setPage(1); }}
            className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
            <Filter className="h-3 w-3" aria-hidden="true" />
            {columns.find((c) => c.key === key)?.label ?? key}: {prettyValue(v)}
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        ))}
        {dateRangeKey && (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs text-slate-500">
            <span>Date</span>
            <Input type="date" aria-label="From date" value={dateFrom} onChange={(e) => { setDateFrom(e.target.value); setPage(1); }} className="w-[135px] min-w-0 px-2 py-1.5 text-xs" />
            <span>to</span>
            <Input type="date" aria-label="To date" value={dateTo} onChange={(e) => { setDateTo(e.target.value); setPage(1); }} className="w-[135px] min-w-0 px-2 py-1.5 text-xs" />
          </div>
        )}
        {activeFilters > 0 && (
          <button type="button" onClick={clearAll} className="rounded-md bg-white px-2 py-1 text-[11px] font-medium text-indigo-600 ring-1 ring-indigo-100 hover:bg-indigo-50">
            Clear filters ({activeFilters})
          </button>
        )}
        {rows.length > 0 && (
          <span className="ml-auto text-xs tabular-nums text-slate-500" aria-live="polite">{countText}</span>
        )}
        {rows.length > 0 && (
          <button type="button" onClick={exportCsv} title="Download the filtered rows as CSV (opens in Excel)"
            className="flex shrink-0 items-center gap-1.5 rounded-md bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50">
            <Download className="h-3.5 w-3.5" aria-hidden="true" /> Export CSV
          </button>
        )}
      </div>
      <div className={`${tall ? "max-h-[70vh] overflow-auto overscroll-contain" : "overflow-x-auto"} rounded-lg ring-1 ring-slate-200`}>
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              {columns.map((c) => (
                <th key={c.key} scope="col"
                  className={`sticky top-0 z-[1] bg-slate-50 px-3 py-2 text-left font-semibold shadow-[inset_0_-1px_0_rgb(226_232_240)] ${RIGHT.includes(c.type) ? "!text-right" : ""}`}>{c.label}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 bg-white">
            {slice.length === 0 && (
              <tr>
                <td colSpan={columns.length} className="px-3 py-8 text-center text-sm text-slate-400">
                  {rows.length > 0 ? (
                    <div className="flex flex-col items-center gap-2">
                      <SearchX className="h-5 w-5 text-slate-300" aria-hidden="true" />
                      <span>No records match {query && keys.length ? <>“<span className="font-medium text-slate-600">{query}</span>”</> : "these filters"}.</span>
                      {activeFilters > 0 && (
                        <button type="button" onClick={clearAll} className="rounded-md px-2 py-1 text-xs font-medium text-indigo-600 hover:bg-indigo-50">Show all records</button>
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-col items-center gap-2">
                      <span>{emptyText ?? "No records yet."}</span>
                      {emptyAction && (
                        <Link href={emptyAction.href} className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-indigo-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2">
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" /> {emptyAction.label}
                        </Link>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            )}
            {slice.map((row, i) => {
              const own = rowHrefKey ? row[rowHrefKey] : undefined;
              const href = typeof own === "string" && own.startsWith("/")
                ? own
                : rowHrefPattern && row[idKey] != null ? `${rowHrefPattern}${String(row[idKey])}` : undefined;
              const rowKey = row[idKey] != null ? String(row[idKey]) : String(i);
              // The first cell is a real link (keyboard, ctrl/middle-click, "open in new tab");
              // clicking elsewhere on the row is a client-side navigation convenience.
              const onRowClick = (e: MouseEvent<HTMLTableRowElement>) => {
                if (!href || isInteractiveTarget(e.target)) return;
                if (window.getSelection()?.toString()) return; // selecting text to copy, not navigating
                if (e.ctrlKey || e.metaKey || e.shiftKey) { window.open(href, "_blank", "noopener"); return; }
                router.push(href);
              };
              const onRowAuxClick = (e: MouseEvent<HTMLTableRowElement>) => {
                if (!href || e.button !== 1 || isInteractiveTarget(e.target)) return;
                window.open(href, "_blank", "noopener");
              };
              return (
                <tr key={rowKey} className={href ? "cursor-pointer hover:bg-indigo-50/40" : undefined}
                  onClick={href ? onRowClick : undefined} onAuxClick={href ? onRowAuxClick : undefined}>
                  {columns.map((c, ci) => {
                    const content = cellContent(row[c.key], c.type, TEXT_TYPES.includes(c.type) && keySet.has(c.key) ? highlightQuery : "");
                    const linkFirst = href && ci === 0 && !isNodeValue(row[c.key]);
                    return (
                      <td key={c.key} className={`px-3 py-2 text-sm text-slate-700 ${RIGHT.includes(c.type) ? "text-right" : ""}`}>
                        {linkFirst ? (
                          <Link href={href} className="rounded-sm hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300">
                            {content}
                          </Link>
                        ) : content}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {filtered.length > pageSize && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
          <span aria-live="polite">Showing {(cur - 1) * size + 1}–{Math.min(cur * size, filtered.length)} of {filtered.length} records · page {cur} of {pages} ({size} per page)</span>
          <div className="flex items-center gap-2">
            {sizeChoices.length > 1 && (
              <span className="flex items-center gap-1">
                <span aria-hidden="true">Rows</span>
                <select value={size} aria-label="Rows per page" onChange={(e) => { setSize(Number(e.target.value)); setPage(1); }}
                  className="rounded-md border-0 bg-white px-1.5 py-1 text-xs text-slate-700 ring-1 ring-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500">
                  {sizeChoices.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </span>
            )}
            <div className="flex gap-1">
              <button type="button" onClick={() => setPage(Math.max(1, cur - 1))} disabled={cur === 1} aria-label="Previous page"
                className="rounded p-1 ring-1 ring-slate-200 disabled:opacity-40"><ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" /></button>
              <button type="button" onClick={() => setPage(Math.min(pages, cur + 1))} disabled={cur === pages} aria-label="Next page"
                className="rounded p-1 ring-1 ring-slate-200 disabled:opacity-40"><ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /></button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
