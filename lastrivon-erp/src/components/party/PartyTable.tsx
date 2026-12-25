"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Download, Plus, Search, X } from "lucide-react";
import { cn } from "@/components/ui";
import { fmtMoney, todayISO } from "@/lib/format";
import { csvCell } from "@/lib/csv";

export type PartyListRow = {
  id: number;
  code: string;
  name: string;
  nickName: string;
  legalName: string;
  type: string;
  category: string;
  categoryLabel: string;
  city: string;
  stateCode: number | null;
  stateName: string;
  gstin: string;
  panNo: string;
  mobile: string;
  phone: string;
  email: string;
  contactPerson: string;
  salesperson: string;
  creditLimit: number;
  /** Customer-side balance, + = they owe us. */
  receivable: number;
  /** Supplier-side balance, + = we owe them. */
  payable: number;
  /** Whole account, + = Dr, − = Cr. */
  net: number;
  overdue: number;
  isActive: boolean;
};

type SortKey = "name" | "code" | "city" | "net" | "creditLimit" | "overdue";
const TYPE_TABS = [
  { value: "", label: "All" },
  { value: "CUSTOMER", label: "Customers" },
  { value: "SUPPLIER", label: "Suppliers" },
  { value: "BOTH", label: "Both" },
] as const;
const TYPE_LABEL: Record<string, string> = { CUSTOMER: "Customer", SUPPLIER: "Supplier", BOTH: "Cust. & Supp." };
const TYPE_TONE: Record<string, string> = {
  CUSTOMER: "bg-sky-50 text-sky-700 ring-sky-200",
  SUPPLIER: "bg-violet-50 text-violet-700 ring-violet-200",
  BOTH: "bg-teal-50 text-teal-700 ring-teal-200",
};
const PAGE_SIZE = 25;

function norm(s: string) {
  return s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}

function haystack(r: PartyListRow): string {
  const digits = (s: string) => s.replace(/\D/g, "");
  return norm([
    r.code, r.name, r.nickName, r.legalName, r.gstin, r.panNo, r.mobile, digits(r.mobile), r.phone, digits(r.phone), r.email,
    r.city, r.stateName, r.contactPerson, r.categoryLabel, r.salesperson,
  ].join(" \u0001 "));
}

/** Matches typed type = "customer"/"supplier" etc. are ordinary text; every word must match somewhere. */
function matches(hay: string, tokens: string[]) {
  return tokens.every((t) => hay.includes(t));
}

function balanceCell(net: number) {
  if (Math.abs(net) < 0.005) return <span className="text-slate-400">—</span>;
  return (
    <span className={cn("tabular-nums font-medium", net > 0 ? "text-slate-900" : "text-violet-700")}>
      {fmtMoney(Math.abs(net))} <span className="text-[10px] font-semibold text-slate-400">{net > 0 ? "Dr" : "Cr"}</span>
    </span>
  );
}

export type PartyTableFilters = { type: string; q: string; category: string; state: string; status: "active" | "inactive" | "all"; dues: boolean };

export function PartyTable({
  rows, canWrite, categories, states, initial,
}: {
  rows: PartyListRow[];
  canWrite: boolean;
  categories: { value: string; label: string }[];
  states: { value: string; label: string }[];
  /** Filters from the URL (?type=CUSTOMER|SUPPLIER|BOTH, q, category, state, status, dues). */
  initial: PartyTableFilters;
}) {
  const router = useRouter();
  const searchRef = useRef<HTMLInputElement>(null);
  const [type, setType] = useState<string>(initial.type);
  const [q, setQ] = useState(initial.q);
  const [category, setCategory] = useState(initial.category);
  const [state, setState] = useState(initial.state);
  const [status, setStatus] = useState<"active" | "inactive" | "all">(initial.status);
  const [dues, setDues] = useState(initial.dues);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "name", dir: 1 });
  const [page, setPage] = useState(1);

  const indexed = useMemo(() => rows.map((r) => ({ r, hay: haystack(r) })), [rows]);

  // Keep the URL shareable (type tab, filters, search): replaceState, so no server round trip
  // and no extra history entries while typing.
  useEffect(() => {
    const t = setTimeout(() => {
      const sp = new URLSearchParams();
      if (type) sp.set("type", type);
      if (q.trim()) sp.set("q", q.trim());
      if (category) sp.set("category", category);
      if (state) sp.set("state", state);
      if (status !== "active") sp.set("status", status);
      if (dues) sp.set("dues", "1");
      const next = sp.toString();
      if (next !== window.location.search.replace(/^\?/, "")) {
        window.history.replaceState(window.history.state, "", next ? `${window.location.pathname}?${next}` : window.location.pathname);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [type, q, category, state, status, dues]);

  // "/" jumps to the search box from anywhere on the page.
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

  const base = useMemo(() => {
    const tokens = norm(q).split(/\s+/).filter(Boolean);
    return indexed.filter(({ r, hay }) =>
      (status === "all" || (status === "active" ? r.isActive : !r.isActive)) &&
      (!category || r.category === category) &&
      (!state || String(r.stateCode ?? "") === state) &&
      (!dues || Math.abs(r.net) >= 0.005) &&
      (!tokens.length || matches(hay, tokens)));
  }, [indexed, q, category, state, status, dues]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { "": base.length, CUSTOMER: 0, SUPPLIER: 0, BOTH: 0 };
    for (const { r } of base) c[r.type] = (c[r.type] ?? 0) + 1;
    return c;
  }, [base]);

  const filtered = useMemo(() => {
    const out = base.filter(({ r }) => !type || r.type === type || (type !== "BOTH" && r.type === "BOTH")).map((x) => x.r);
    const k = sort.key;
    out.sort((a, b) => {
      const va = a[k];
      const vb = b[k];
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * sort.dir;
      return String(va).localeCompare(String(vb), "en-IN", { sensitivity: "base", numeric: true }) * sort.dir;
    });
    return out;
  }, [base, type, sort]);

  const totals = useMemo(() => filtered.reduce((t, r) => ({
    receivable: t.receivable + Math.max(0, r.net), payable: t.payable + Math.max(0, -r.net), overdue: t.overdue + r.overdue,
  }), { receivable: 0, payable: 0, overdue: 0 }), [filtered]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const cur = Math.min(page, pages);
  const slice = filtered.slice((cur - 1) * PAGE_SIZE, cur * PAGE_SIZE);
  const inactiveCount = rows.filter((r) => !r.isActive).length;
  const anyFilter = Boolean(q.trim() || category || state || status !== "active" || dues);

  function resetFilters() {
    setQ(""); setCategory(""); setState(""); setStatus("active"); setDues(false); setPage(1);
  }

  function toggleSort(key: SortKey) {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === "net" || key === "creditLimit" || key === "overdue" ? -1 : 1 }));
  }

  function exportCsv() {
    const head = ["Code", "Name", "Nick name", "Type", "Category", "City", "State", "GSTIN", "PAN", "Mobile", "Phone", "Email", "Contact person",
      "Credit limit", "Receivable", "Payable", "Balance", "Dr/Cr", "Overdue", "Active"];
    const lines = [head.map(csvCell).join(",")];
    for (const r of filtered) {
      lines.push([
        r.code, r.name, r.nickName, TYPE_LABEL[r.type] ?? r.type, r.categoryLabel, r.city, r.stateName, r.gstin, r.panNo, r.mobile, r.phone, r.email,
        r.contactPerson, r.creditLimit, r.receivable, r.payable, Math.abs(r.net), Math.abs(r.net) < 0.005 ? "" : r.net > 0 ? "Dr" : "Cr", r.overdue,
        r.isActive ? "Yes" : "No",
      ].map(csvCell).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `parties-${todayISO()}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // A render helper, not a nested component: a component declared here would remount on every render.
  const sortHead = (k: SortKey, label: string, right?: boolean) => (
    <th className={cn("px-3 py-2 font-semibold", right ? "text-right" : "text-left")}>
      <button type="button" onClick={() => toggleSort(k)} className={cn("inline-flex items-center gap-1 uppercase hover:text-slate-800", sort.key === k && "text-slate-800")}>
        {label}
        {sort.key === k && (sort.dir === 1 ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
      </button>
    </th>
  );

  return (
    <div>
      {/* type tabs */}
      <div className="mb-3 flex flex-wrap items-center gap-1 border-b border-slate-200">
        {TYPE_TABS.map((t) => (
          <button key={t.value} type="button" onClick={() => { setType(t.value); setPage(1); }}
            className={cn("-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition-colors",
              type === t.value ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-800")}>
            {t.label}
            <span className={cn("rounded-full px-1.5 text-[10px] font-semibold", type === t.value ? "bg-indigo-100 text-indigo-700" : "bg-slate-100 text-slate-500")}>
              {t.value === "" ? counts[""] : t.value === "BOTH" ? counts.BOTH : (counts[t.value] ?? 0) + counts.BOTH}
            </span>
          </button>
        ))}
      </div>

      {/* search + filters */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-md flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
          <input ref={searchRef} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }}
            placeholder="Search name, nick name, code, GSTIN, mobile, email, city…  (press /)"
            aria-label="Search parties"
            className="w-full rounded-md border-0 bg-white py-2 pl-8 pr-8 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500" />
          {q && (
            <button type="button" onClick={() => setQ("")} aria-label="Clear search" className="absolute right-2 top-2 rounded p-0.5 text-slate-400 hover:text-slate-700">
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        <select value={category} onChange={(e) => { setCategory(e.target.value); setPage(1); }} aria-label="Category"
          className="rounded-md border-0 bg-white px-2.5 py-2 text-xs text-slate-700 ring-1 ring-slate-200">
          <option value="">Category: all</option>
          {categories.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </select>
        <select value={state} onChange={(e) => { setState(e.target.value); setPage(1); }} aria-label="State"
          className="rounded-md border-0 bg-white px-2.5 py-2 text-xs text-slate-700 ring-1 ring-slate-200">
          <option value="">State: all</option>
          {states.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
        <select value={status} onChange={(e) => { setStatus(e.target.value as typeof status); setPage(1); }} aria-label="Status"
          className="rounded-md border-0 bg-white px-2.5 py-2 text-xs text-slate-700 ring-1 ring-slate-200">
          <option value="active">Active</option>
          <option value="inactive">Inactive{inactiveCount ? ` (${inactiveCount})` : ""}</option>
          <option value="all">Active + inactive</option>
        </select>
        <label className="flex cursor-pointer items-center gap-1.5 rounded-md bg-white px-2.5 py-1.5 text-xs text-slate-700 ring-1 ring-slate-200">
          <input type="checkbox" checked={dues} onChange={(e) => { setDues(e.target.checked); setPage(1); }} className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600" />
          With balance only
        </label>
        {anyFilter && (
          <button type="button" onClick={resetFilters} className="rounded-md px-2 py-1 text-[11px] font-medium text-indigo-600 hover:bg-indigo-50">Clear filters</button>
        )}
        <div className="ml-auto flex items-center gap-2">
          {filtered.length > 0 && (
            <button type="button" onClick={exportCsv} className="flex items-center gap-1.5 rounded-md bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50">
              <Download className="h-3.5 w-3.5" /> Export CSV
            </button>
          )}
        </div>
      </div>

      {/* totals strip */}
      <div className="mb-3 flex flex-wrap gap-x-6 gap-y-1 text-xs text-slate-500">
        <span><span className="font-semibold text-slate-800">{filtered.length}</span> part{filtered.length === 1 ? "y" : "ies"}</span>
        <span>Receivable <span className="font-semibold tabular-nums text-slate-800">{fmtMoney(totals.receivable)}</span></span>
        <span>Payable <span className="font-semibold tabular-nums text-violet-700">{fmtMoney(totals.payable)}</span></span>
        {totals.overdue > 0 && <span>Overdue <span className="font-semibold tabular-nums text-rose-600">{fmtMoney(totals.overdue)}</span></span>}
      </div>

      <div className="overflow-x-auto rounded-lg bg-white ring-1 ring-slate-200">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              {sortHead("code", "Code")}
              {sortHead("name", "Name")}
              <th className="px-3 py-2 text-left font-semibold">Type</th>
              <th className="px-3 py-2 text-left font-semibold">Category</th>
              {sortHead("city", "City / state")}
              <th className="px-3 py-2 text-left font-semibold">GSTIN</th>
              <th className="px-3 py-2 text-left font-semibold">Mobile</th>
              {sortHead("creditLimit", "Credit limit", true)}
              {sortHead("net", "Outstanding", true)}
              <th className="px-3 py-2 text-left font-semibold">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {slice.length === 0 && (
              <tr>
                <td colSpan={10} className="px-3 py-10 text-center">
                  {rows.length === 0 ? (
                    <div className="space-y-2">
                      <p className="text-sm text-slate-500">No customers or suppliers yet.</p>
                      {canWrite && <Link href="/parties/new" className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700"><Plus className="h-4 w-4" />Add the first party</Link>}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-sm text-slate-500">No party matches{q ? <> “<span className="font-medium text-slate-700">{q}</span>”</> : ""} with these filters.</p>
                      <div className="flex justify-center gap-2">
                        {anyFilter && <button type="button" onClick={resetFilters} className="rounded-md px-2.5 py-1 text-xs font-medium text-indigo-600 ring-1 ring-indigo-200 hover:bg-indigo-50">Clear filters</button>}
                        {canWrite && <Link href={`/parties/new${type ? `?type=${type}` : ""}`} className="rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-700">Add new party</Link>}
                      </div>
                    </div>
                  )}
                </td>
              </tr>
            )}
            {slice.map((r) => {
              const href = `/parties/${r.id}`;
              const used = r.creditLimit > 0 && r.receivable > 0 ? Math.min(1, r.receivable / r.creditLimit) : 0;
              return (
                <tr key={r.id} className={cn("cursor-pointer hover:bg-indigo-50/40", !r.isActive && "opacity-60")}
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest("a, button, input, select")) return;
                    if (e.ctrlKey || e.metaKey) window.open(href, "_blank", "noopener");
                    else router.push(href);
                  }}>
                  <td className="whitespace-nowrap px-3 py-2">
                    <Link href={href} className="font-mono text-xs font-medium text-indigo-700 hover:underline">{r.code}</Link>
                  </td>
                  <td className="px-3 py-2">
                    <div className="font-medium text-slate-900">{r.name}</div>
                    {(r.nickName || r.contactPerson) && (
                      <div className="text-[11px] text-slate-400">
                        {r.nickName && <span>“{r.nickName}”</span>}
                        {r.nickName && r.contactPerson && " · "}
                        {r.contactPerson}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <span className={cn("inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset", TYPE_TONE[r.type] ?? "bg-slate-100 text-slate-700 ring-slate-200")}>
                      {TYPE_LABEL[r.type] ?? r.type}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-600">{r.categoryLabel || <span className="text-slate-300">—</span>}</td>
                  <td className="px-3 py-2 text-xs text-slate-600">
                    <div>{r.city || <span className="text-slate-300">—</span>}</div>
                    {r.stateName && <div className="text-[11px] text-slate-400">{r.stateName}</div>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-slate-600">{r.gstin || <span className="font-sans text-slate-300">Unregistered</span>}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-slate-600">
                    {r.mobile || r.phone ? <a href={`tel:${(r.mobile || r.phone).replace(/[^\d+]/g, "")}`} className="hover:text-indigo-700 hover:underline">{r.mobile || r.phone}</a> : <span className="text-slate-300">—</span>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-slate-600">
                    {r.creditLimit > 0 ? (
                      <div>
                        <div>{fmtMoney(r.creditLimit)}</div>
                        {used > 0 && (
                          <div className="ml-auto mt-1 h-1 w-20 overflow-hidden rounded-full bg-slate-100" title={`${Math.round(used * 100)}% of the limit used`}>
                            <div className={cn("h-full rounded-full", used >= 1 ? "bg-rose-500" : used >= 0.8 ? "bg-amber-500" : "bg-emerald-500")} style={{ width: `${Math.round(used * 100)}%` }} />
                          </div>
                        )}
                      </div>
                    ) : <span className="text-slate-300">No limit</span>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    <div>{balanceCell(r.net)}</div>
                    {r.overdue > 0.005 && <div className="text-[11px] font-medium text-rose-600">{fmtMoney(r.overdue)} overdue</div>}
                  </td>
                  <td className="px-3 py-2">
                    {r.isActive
                      ? <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200">Active</span>
                      : <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-500 ring-1 ring-inset ring-slate-200">Inactive</span>}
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
          <div className="flex gap-1">
            <button type="button" aria-label="Previous page" onClick={() => setPage(Math.max(1, cur - 1))} disabled={cur === 1} className="rounded p-1 ring-1 ring-slate-200 disabled:opacity-40"><ChevronLeft className="h-3.5 w-3.5" /></button>
            <span className="px-2 py-1">Page {cur} / {pages}</span>
            <button type="button" aria-label="Next page" onClick={() => setPage(Math.min(pages, cur + 1))} disabled={cur === pages} className="rounded p-1 ring-1 ring-slate-200 disabled:opacity-40"><ChevronRight className="h-3.5 w-3.5" /></button>
          </div>
        </div>
      )}
    </div>
  );
}
