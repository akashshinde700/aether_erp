"use client";

import { Fragment, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronRight, Download, Factory, RotateCcw, ShoppingCart, XCircle } from "lucide-react";
import { Badge, Button, Input, Select, Textarea, th, td } from "@/components/ui";
import { buildCsv } from "@/lib/csv";
import { fmtDate, fmtMoney, fmtQty } from "@/lib/format";
import { MRP_MAX_REQUISITION_LINES } from "@/lib/mrp";
import type { MrpLineView } from "@/server/api/mrp";
import { MRP_LINE_STATUS_LABEL, sourceLabel } from "./meta";

type Tab = "purchase" | "make" | "all";

export type MrpLinesPanelProps = {
  runId: number;
  runNumber: string;
  lines: MrpLineView[];
  /** Run is COMPLETED / FIRMED and the user may change lines. */
  editable: boolean;
  /** Conversion is blocked by a newer plan. */
  convertBlockedBy: string | null;
  canConvertPurchase: boolean;
  canConvertMake: boolean;
  showStock: boolean;
  showMoney: boolean;
  links: { requisitions: boolean; jobcards: boolean; items: boolean; boms: boolean; salesOrders: boolean };
  initialTab?: Tab;
  initialLate?: boolean;
};

type Flash = { tone: "ok" | "error"; text: string; href?: string; hrefLabel?: string };

const num = (v: number | null) => (v === null ? "—" : fmtQty(v));

/** Converted, but its requisition / jobcard was deleted since — the line can be reopened. */
const lostDocument = (l: MrpLineView) => l.status === "CONVERTED" && !l.requisition && !l.purchaseOrder && !l.jobcard && !l.productionBatch;

/** Planned lines of one run: tabs, filters, pegging details, selection and the convert / ignore / reopen actions. */
export function MrpLinesPanel(props: MrpLinesPanelProps) {
  const { runId, runNumber, lines, editable, convertBlockedBy, showStock, showMoney, links } = props;
  const router = useRouter();
  const [tab, setTab] = useState<Tab>(props.initialTab ?? "all");
  const [status, setStatus] = useState<"" | "OPEN" | "CONVERTED" | "IGNORED">("");
  const [lateOnly, setLateOnly] = useState(Boolean(props.initialLate));
  const [hideCovered, setHideCovered] = useState(true);
  const [query, setQuery] = useState("");
  const [vendor, setVendor] = useState("");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [ignoring, setIgnoring] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<Flash | null>(null);

  const counts = useMemo(() => {
    const planned = (l: MrpLineView) => l.plannedQty > 0;
    return {
      purchase: lines.filter((l) => l.action === "PURCHASE" && planned(l)).length,
      make: lines.filter((l) => l.action === "MAKE" && planned(l)).length,
      all: lines.length,
    };
  }, [lines]);
  const vendors = useMemo(
    () => [...new Map(lines.filter((l) => l.vendorId && l.vendorName).map((l) => [String(l.vendorId), l.vendorName as string])).entries()].sort((a, b) => a[1].localeCompare(b[1])),
    [lines],
  );

  const q = query.trim().toLowerCase();
  const visible = lines.filter((l) => {
    if (tab === "purchase" && l.action !== "PURCHASE") return false;
    if (tab === "make" && l.action !== "MAKE") return false;
    if (hideCovered && tab !== "all" && l.plannedQty <= 0) return false;
    if (hideCovered && tab === "all" && l.plannedQty <= 0 && l.status === "OPEN") return false;
    if (status && l.status !== status) return false;
    if (lateOnly && !l.isLate) return false;
    // The vendor filter is only offered (and applied) outside the Make tab.
    if (vendor && tab !== "make" && String(l.vendorId ?? "") !== vendor) return false;
    if (q) {
      const hay = [l.itemCode, l.itemName, l.vendorName, l.bomCode, l.remarks, l.requisition?.number, l.jobcard?.number, ...l.pegging.map((p) => p.ref)]
        .filter(Boolean).join(" ").toLowerCase();
      if (!q.split(/\s+/).every((t) => hay.includes(t))) return false;
    }
    return true;
  });

  const selectable = (l: MrpLineView) => editable && ((l.status === "OPEN" && l.plannedQty > 0) || l.status === "IGNORED" || lostDocument(l));
  const chosen = lines.filter((l) => selected.has(l.id));
  const chosenOpen = chosen.filter((l) => l.status === "OPEN");
  const chosenPurchase = chosenOpen.filter((l) => l.action === "PURCHASE");
  const chosenMake = chosenOpen.filter((l) => l.action === "MAKE" && !l.isKit);
  const chosenReopen = chosen.filter((l) => l.status === "IGNORED" || lostDocument(l));
  const tooManyForRequisition = chosenPurchase.length > MRP_MAX_REQUISITION_LINES;
  const chosenValue = chosenPurchase.reduce((s, l) => s + (l.value ?? 0), 0);
  const visibleSelectable = visible.filter(selectable);
  const allVisibleSelected = visibleSelectable.length > 0 && visibleSelectable.every((l) => selected.has(l.id));

  const toggle = (id: number) => setSelected((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const toggleAll = () => setSelected((s) => {
    const next = new Set(s);
    if (allVisibleSelected) visibleSelectable.forEach((l) => next.delete(l.id));
    else visibleSelectable.forEach((l) => next.add(l.id));
    return next;
  });
  const toggleExpand = (id: number) => setExpanded((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  async function post(action: string, body: Record<string, unknown>): Promise<{ ok: boolean; json: Record<string, unknown> }> {
    const res = await fetch(`/api/mrp-runs/${runId}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, json };
  }

  async function run(action: string, body: Record<string, unknown>, success: (json: Record<string, unknown>) => Flash) {
    setBusy(true);
    setFlash(null);
    try {
      const { ok, json } = await post(action, body);
      if (!ok) {
        setFlash({ tone: "error", text: typeof json.error === "string" ? json.error : "The action failed" });
        return;
      }
      setFlash(success(json));
      setSelected(new Set());
      setIgnoring(false);
      setReason("");
      router.refresh();
    } catch {
      setFlash({ tone: "error", text: "Network error — nothing was changed" });
    } finally {
      setBusy(false);
    }
  }

  function convertPurchase() {
    if (!chosenPurchase.length || tooManyForRequisition) return;
    const msg = `Create ONE draft purchase requisition with ${chosenPurchase.length} line(s)${showMoney ? ` worth about ${fmtMoney(chosenValue)}` : ""}? The lines are marked converted.`;
    if (!window.confirm(msg)) return;
    void run("convert-purchase", { lineIds: chosenPurchase.map((l) => l.id) }, (json) => ({
      tone: "ok",
      text: `Requisition ${String(json.number ?? "")} created as a draft — review it and submit it for approval.`,
      href: links.requisitions && json.requisitionId ? `/requisitions/${String(json.requisitionId)}` : undefined,
      hrefLabel: "Open requisition",
    }));
  }

  function convertMake() {
    if (!chosenMake.length) return;
    if (!window.confirm(`Create ${chosenMake.length} draft jobcard(s), one per selected line? The lines are marked converted.`)) return;
    void run("convert-make", { lineIds: chosenMake.map((l) => l.id) }, (json) => {
      const made = Array.isArray(json.jobcards) ? (json.jobcards as { number: string; operations?: number; routingError?: string | null }[]) : [];
      const failed = Array.isArray(json.failed) ? (json.failed as { itemCode: string; error: string }[]) : [];
      const routingFailed = made.filter((j) => j.routingError);
      const noOps = made.filter((j) => !j.routingError && !j.operations);
      const parts = [
        `Created ${made.map((j) => j.number).join(", ")}.`,
        routingFailed.length ? `Routing not applied to ${routingFailed.map((j) => `${j.number} (${j.routingError})`).join("; ")} — use Apply routing on the jobcard.` : "",
        noOps.length ? `${noOps.map((j) => j.number).join(", ")} ha${noOps.length === 1 ? "s" : "ve"} no routing — add the operations on the jobcard.` : "",
        failed.length ? `Not created: ${failed.map((f) => `${f.itemCode} (${f.error})`).join("; ")} — those lines stay open.` : "",
      ];
      return { tone: failed.length ? "error" : "ok", text: parts.filter(Boolean).join(" ") };
    });
  }

  function reopen() {
    if (!chosenReopen.length) return;
    void run("reopen", { lineIds: chosenReopen.map((l) => l.id) }, () => ({ tone: "ok", text: `${chosenReopen.length} line(s) reopened.` }));
  }

  function ignore() {
    if (reason.trim().length < 3) {
      setFlash({ tone: "error", text: "Enter a reason (at least 3 characters) to ignore lines." });
      return;
    }
    void run("ignore", { lineIds: chosenOpen.map((l) => l.id), reason: reason.trim() }, () => ({ tone: "ok", text: `${chosenOpen.length} line(s) ignored.` }));
  }

  function exportCsv() {
    const headers = [
      "Level", "Item code", "Item", "UOM", "Action", "Kit", "BOM", "Gross", ...(showStock ? ["On hand", "Open POs", "Requisitions", "WIP", "Safety stock"] : []),
      "Net", "Planned", ...(showMoney ? ["Rate", "Value"] : []), "Required", "Order by", "Lead time (days)", "Late", "Vendor", "Status", "Document", "Pegging", "Remarks",
    ];
    const rows = visible.map((l) => [
      l.level, l.itemCode, l.itemName, l.uom ?? "", l.action, l.isKit ? "Yes" : "", l.bomCode ?? "", l.grossRequirement,
      ...(showStock ? [l.onHand, l.poQty, l.requisitionQty, l.wipQty, l.safetyStock] : []),
      l.netRequirement, l.plannedQty, ...(showMoney ? [l.rate ?? "", l.value ?? ""] : []),
      l.requiredDate, l.orderDate ?? "", l.leadTimeDays, l.isLate ? "Yes" : "", l.vendorName ?? "", l.status,
      l.requisition?.number ?? l.jobcard?.number ?? l.purchaseOrder?.number ?? l.productionBatch?.number ?? "",
      l.pegging.map((p) => `${sourceLabel(p.source)} ${p.ref} (${p.qty})`).join(" | "),
      [l.remarks, l.ignoreReason ? `Ignored: ${l.ignoreReason}` : ""].filter(Boolean).join(" | "),
    ]);
    const blob = new Blob([`\ufeff${buildCsv(headers, rows)}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${runNumber}-${tab}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const docLink = (l: MrpLineView) => {
    if (l.requisition) {
      return links.requisitions
        ? <Link href={`/requisitions/${l.requisition.id}`} className="text-indigo-700 hover:underline">{l.requisition.number}</Link>
        : <span>{l.requisition.number}</span>;
    }
    if (l.jobcard) {
      return links.jobcards
        ? <Link href={`/jobcards/${l.jobcard.id}`} className="text-indigo-700 hover:underline">{l.jobcard.number}</Link>
        : <span>{l.jobcard.number}</span>;
    }
    if (l.purchaseOrder) return <span>{l.purchaseOrder.number}</span>;
    if (l.productionBatch) return <span>{l.productionBatch.number}</span>;
    if (lostDocument(l)) return <span className="text-amber-700" title="The document was deleted — reopen the line to plan it again">No document linked</span>;
    return null;
  };

  // columns after the checkbox: item, gross, net, planned, need by, order by, vendor / BOM, status (+ stock, value)
  const colCount = 8 + (showStock ? 2 : 0) + (showMoney ? 1 : 0);
  const tabs: { key: Tab; label: string; icon: ReactNode; count: number }[] = [
    { key: "purchase", label: "Purchase", icon: <ShoppingCart className="h-4 w-4" aria-hidden />, count: counts.purchase },
    { key: "make", label: "Make", icon: <Factory className="h-4 w-4" aria-hidden />, count: counts.make },
    { key: "all", label: "All items", icon: null, count: counts.all },
  ];

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 pt-3">
        <nav className="flex flex-wrap gap-1" role="tablist" aria-label="Plan lines">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => { setTab(t.key); setSelected(new Set()); }}
              className={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium ${tab === t.key ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}
            >
              {t.icon}{t.label} <span className="rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-500">{t.count}</span>
            </button>
          ))}
        </nav>
        <Button size="sm" variant="ghost" onClick={exportCsv} title="Download the lines shown as CSV">
          <Download className="h-4 w-4" aria-hidden /> CSV
        </Button>
      </div>

      <div className="flex flex-wrap items-end gap-3 px-4 py-3">
        <div className="min-w-[12rem] flex-1">
          <Input type="search" placeholder="Search item, vendor, order…" aria-label="Search lines" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <Select aria-label="Line status" className="w-auto" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="">All statuses</option>
          {Object.entries(MRP_LINE_STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
        {tab !== "make" && vendors.length > 0 && (
          <Select aria-label="Vendor" className="w-auto" value={vendor} onChange={(e) => setVendor(e.target.value)}>
            <option value="">All vendors</option>
            {vendors.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
        )}
        <label className="flex items-center gap-2 text-sm text-slate-600">
          <input type="checkbox" className="h-4 w-4 accent-rose-600" checked={lateOnly} onChange={() => setLateOnly((v) => !v)} /> Late only
        </label>
        <label className="flex items-center gap-2 text-sm text-slate-600">
          <input type="checkbox" className="h-4 w-4 accent-indigo-600" checked={hideCovered} onChange={() => setHideCovered((v) => !v)} /> Hide covered items
        </label>
      </div>

      {flash && (
        <div role="status" className={`mx-4 mb-3 flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-sm ring-1 ${flash.tone === "ok" ? "bg-emerald-50 text-emerald-800 ring-emerald-200" : "bg-rose-50 text-rose-700 ring-rose-200"}`}>
          <span>{flash.text}</span>
          {flash.href && <Link href={flash.href} className="font-medium underline">{flash.hrefLabel ?? "Open"}</Link>}
        </div>
      )}

      {editable && chosen.length > 0 && (
        <div className="mx-4 mb-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-slate-700">{chosen.length} selected{showMoney && chosenPurchase.length ? ` · ${fmtMoney(chosenValue)}` : ""}</span>
            {props.canConvertPurchase && chosenPurchase.length > 0 && (
              <Button
                size="sm"
                onClick={convertPurchase}
                disabled={busy || Boolean(convertBlockedBy) || tooManyForRequisition}
                title={convertBlockedBy ?? (tooManyForRequisition ? `A requisition holds at most ${MRP_MAX_REQUISITION_LINES} lines` : undefined)}
              >
                <ShoppingCart className="h-4 w-4" aria-hidden /> Create requisition ({chosenPurchase.length})
              </Button>
            )}
            {props.canConvertMake && chosenMake.length > 0 && (
              <Button size="sm" onClick={convertMake} disabled={busy || Boolean(convertBlockedBy)} title={convertBlockedBy ?? undefined}>
                <Factory className="h-4 w-4" aria-hidden /> Create jobcards ({chosenMake.length})
              </Button>
            )}
            {chosenOpen.length > 0 && (
              <Button size="sm" variant="secondary" onClick={() => setIgnoring((v) => !v)} disabled={busy}>
                <XCircle className="h-4 w-4" aria-hidden /> Ignore ({chosenOpen.length})
              </Button>
            )}
            {chosenReopen.length > 0 && (
              <Button size="sm" variant="secondary" onClick={reopen} disabled={busy}>
                <RotateCcw className="h-4 w-4" aria-hidden /> Reopen ({chosenReopen.length})
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())} disabled={busy}>Clear</Button>
          </div>
          {convertBlockedBy && <p className="mt-2 text-xs text-amber-700">{convertBlockedBy}</p>}
          {tooManyForRequisition && props.canConvertPurchase && (
            <p className="mt-2 text-xs text-amber-700">
              {chosenPurchase.length} purchase lines are selected — a requisition holds at most {MRP_MAX_REQUISITION_LINES}. Select fewer and convert the rest into a second requisition.
            </p>
          )}
          {chosenReopen.some(lostDocument) && <p className="mt-2 text-xs text-slate-500">Some selected lines were converted, but their document has been deleted — reopen them to plan them again.</p>}
          {chosenOpen.some((l) => l.isKit) && <p className="mt-2 text-xs text-slate-500">Kits are assembled from their components — they are not turned into jobcards.</p>}
          {ignoring && chosenOpen.length > 0 && (
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <div className="min-w-[16rem] flex-1">
                <Textarea rows={2} maxLength={300} placeholder="Why are these lines not needed? (required)" aria-label="Reason for ignoring" value={reason} onChange={(e) => setReason(e.target.value)} />
              </div>
              <Button size="sm" variant="danger" onClick={ignore} disabled={busy || reason.trim().length < 3}>Ignore lines</Button>
            </div>
          )}
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full min-w-[900px] border-collapse">
          <thead>
            <tr>
              <th className={`${th} w-8`}>
                {editable && visibleSelectable.length > 0 && (
                  <input type="checkbox" className="h-4 w-4 accent-indigo-600" aria-label="Select all lines shown" checked={allVisibleSelected} onChange={toggleAll} />
                )}
              </th>
              <th className={th}>Item</th>
              <th className={`${th} text-right`}>Gross</th>
              {showStock && <th className={`${th} text-right`}>On hand</th>}
              {showStock && <th className={`${th} text-right`} title="Open POs + requisitions + WIP">Receipts</th>}
              <th className={`${th} text-right`}>Net</th>
              <th className={`${th} text-right`}>Planned</th>
              {showMoney && <th className={`${th} text-right`}>Value</th>}
              <th className={th}>Need by</th>
              <th className={th}>Order by</th>
              <th className={th}>{tab === "make" ? "BOM" : "Vendor / BOM"}</th>
              <th className={th}>Status</th>
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 && (
              <tr><td colSpan={colCount + 1} className="px-3 py-8 text-center text-sm text-slate-400">
                {lines.length === 0 ? "Nothing to plan — demand is covered by stock and open orders." : "No lines match these filters."}
              </td></tr>
            )}
            {visible.map((l) => {
              const open = expanded.has(l.id);
              return (
                <Fragment key={l.id}>
                  <tr className={`border-t border-slate-100 ${l.isLate && l.status === "OPEN" ? "bg-rose-50/40" : ""}`}>
                    <td className={td}>
                      {selectable(l) && (
                        <input type="checkbox" className="h-4 w-4 accent-indigo-600" aria-label={`Select ${l.itemCode}`} checked={selected.has(l.id)} onChange={() => toggle(l.id)} />
                      )}
                    </td>
                    <td className={td}>
                      <button type="button" onClick={() => toggleExpand(l.id)} aria-expanded={open} className="flex items-start gap-1 text-left">
                        {open ? <ChevronDown className="mt-0.5 h-4 w-4 text-slate-400" aria-hidden /> : <ChevronRight className="mt-0.5 h-4 w-4 text-slate-400" aria-hidden />}
                        <span>
                          <span className="font-medium text-slate-900">{l.itemCode}</span>
                          <span className="ml-1 text-xs text-slate-500">L{l.level}</span>
                          <span className="block text-xs text-slate-500">{l.itemName}</span>
                        </span>
                      </button>
                      <div className="mt-1 flex flex-wrap gap-1 pl-5">
                        <Badge status={l.action} label={l.action === "PURCHASE" ? "Buy" : l.isKit ? "Kit" : "Make"} />
                        {!l.itemActive && <Badge status="CANCELLED" label="Inactive item" />}
                      </div>
                    </td>
                    <td className={`${td} text-right tabular-nums`}>{fmtQty(l.grossRequirement)}</td>
                    {showStock && <td className={`${td} text-right tabular-nums`}>{num(l.onHand)}</td>}
                    {showStock && <td className={`${td} text-right tabular-nums`}>{num(l.scheduledReceipts)}</td>}
                    <td className={`${td} text-right tabular-nums`}>{fmtQty(l.netRequirement)}</td>
                    <td className={`${td} text-right font-semibold tabular-nums text-slate-900`}>
                      {l.plannedQty > 0 ? `${fmtQty(l.plannedQty)}${l.uom ? ` ${l.uom}` : ""}` : <span className="font-normal text-slate-400">Covered</span>}
                    </td>
                    {showMoney && <td className={`${td} text-right tabular-nums`}>{l.action === "PURCHASE" && l.value !== null && l.plannedQty > 0 ? fmtMoney(l.value) : "—"}</td>}
                    <td className={`${td} whitespace-nowrap`}>{fmtDate(l.requiredDate)}</td>
                    <td className={`${td} whitespace-nowrap`}>
                      {l.plannedQty > 0 ? fmtDate(l.orderDate) : "—"}
                      {l.isLate && <span className="ml-1 rounded bg-rose-100 px-1 text-[11px] font-semibold text-rose-700">LATE</span>}
                      {l.plannedQty > 0 && <span className="block text-xs text-slate-400">{l.leadTimeDays}d lead</span>}
                    </td>
                    <td className={td}>
                      {l.action === "PURCHASE"
                        ? <span className="text-sm">{l.vendorName ?? <span className="text-slate-400">No vendor</span>}</span>
                        : l.bomCode && (links.boms && l.bomId ? <Link href={`/boms/${l.bomId}`} className="text-indigo-700 hover:underline">{l.bomCode}</Link> : l.bomCode)}
                    </td>
                    <td className={td}>
                      <Badge status={l.status} label={MRP_LINE_STATUS_LABEL[l.status]} />
                      <div className="mt-0.5 text-xs">{docLink(l)}</div>
                    </td>
                  </tr>
                  {open && (
                    <tr className="bg-slate-50/70">
                      <td />
                      <td colSpan={colCount} className="px-3 pb-3 pt-1 text-sm">
                        <div className="grid gap-4 md:grid-cols-2">
                          <div>
                            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Pegging — why it is needed</div>
                            {l.pegging.length === 0 ? <p className="text-xs text-slate-400">No demand recorded.</p> : (
                              <ul className="space-y-1">
                                {l.pegging.map((p, i) => (
                                  <li key={i} className="flex flex-wrap items-baseline gap-x-2 text-xs">
                                    <span className="rounded bg-white px-1.5 py-0.5 font-medium text-slate-600 ring-1 ring-slate-200">{sourceLabel(p.source)}</span>
                                    {p.source === "SALES_ORDER" && p.salesOrderId && links.salesOrders
                                      ? <Link href={`/sales-orders/${p.salesOrderId}`} className="text-indigo-700 hover:underline">{p.ref}</Link>
                                      : p.source === "PARENT" && p.itemId && links.items
                                        ? <Link href={`/items/${p.itemId}`} className="text-indigo-700 hover:underline">{p.ref}</Link>
                                        : <span className="text-slate-700">{p.ref}</span>}
                                    <span className="tabular-nums text-slate-900">{fmtQty(p.qty)}</span>
                                    <span className="text-slate-500">by {fmtDate(p.requiredDate)}</span>
                                    {p.overdueSince && <span className="text-amber-700">dated {fmtDate(p.overdueSince)}</span>}
                                    {p.via && p.via.length > 0 && p.source === "PARENT" && <span className="text-slate-400">for {p.via.join(", ")}</span>}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                          <div className="space-y-2 text-xs text-slate-600">
                            {showStock && (
                              <div>
                                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Netting</div>
                                <p className="tabular-nums">
                                  Gross {fmtQty(l.grossRequirement)} + safety {num(l.safetyStock)} − on hand {num(l.onHand)} − POs {num(l.poQty)} − requisitions {num(l.requisitionQty)} − WIP {num(l.wipQty)}
                                  {" "}= net <span className="font-semibold text-slate-900">{fmtQty(l.netRequirement)}</span>
                                  {l.plannedQty !== l.netRequirement && l.plannedQty > 0 && <> → planned <span className="font-semibold text-slate-900">{fmtQty(l.plannedQty)}</span> (lot size)</>}
                                </p>
                              </div>
                            )}
                            {showMoney && l.action === "PURCHASE" && <p>Rate used: {l.rate !== null ? fmtMoney(l.rate) : "none — set a purchase rate or standard cost"}</p>}
                            {l.remarks && <p className="whitespace-pre-line">{l.remarks.split("; ").join("\n")}</p>}
                            {l.ignoreReason && <p className="text-amber-700">Ignored: {l.ignoreReason}</p>}
                            {links.items && <Link href={`/items/${l.itemId}`} className="text-indigo-700 hover:underline">Open item {l.itemCode}</Link>}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
          {visible.length > 0 && (
            <tfoot>
              <tr className="border-t border-slate-200 bg-slate-50 text-sm font-medium text-slate-700">
                <td />
                <td className="px-3 py-2">{visible.length} line(s){visible.some((l) => l.isLate) ? ` · ${visible.filter((l) => l.isLate).length} late` : ""}</td>
                <td colSpan={2 + (showStock ? 2 : 0)} />
                <td className="px-3 py-2 text-right tabular-nums">{visible.filter((l) => l.plannedQty > 0).length} to order</td>
                {showMoney && <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(visible.filter((l) => l.action === "PURCHASE").reduce((s, l) => s + (l.value ?? 0), 0))}</td>}
                <td colSpan={4} />
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
