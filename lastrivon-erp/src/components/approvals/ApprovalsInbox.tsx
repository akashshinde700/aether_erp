"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, useTransition, type KeyboardEvent, type ReactNode } from "react";
import { CircleCheck, Clock, ExternalLink, Inbox, RefreshCw, Search, TriangleAlert, X } from "lucide-react";
import { Badge, Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";
import { fmtDate, fmtMoney, fmtQty } from "@/lib/format";
import { ConfirmDialog, type ConfirmTone } from "./ConfirmDialog";
import { DispositionDialog } from "./DispositionDialog";
import {
  APPROVAL_KIND_LABELS,
  APPROVAL_KIND_REGISTERS,
  APPROVAL_KIND_SINGULAR,
  APPROVAL_KIND_TABS,
  kindForTab,
  type ApprovalAction,
  type ApprovalActionKind,
  type ApprovalConflictOption,
  type ApprovalItem,
  type ApprovalKind,
  type ApprovalQueue,
  type ApprovalSection,
} from "./meta";

type Tab = "ALL" | ApprovalKind;

type Dialog =
  | { type: "confirm"; item: ApprovalItem; action: ApprovalAction; body: Record<string, unknown>; label: string; tone: ConfirmTone; message: string }
  | { type: "reason"; item: ApprovalItem; action: ApprovalAction }
  | { type: "disposition"; item: ApprovalItem; action: ApprovalAction };

type Conflict = { message: string; action: ApprovalAction; options: ApprovalConflictOption[] };

type Flash = { text: string; warn: boolean };

/** Items shown per section in the "All" tab before "Show all". */
const ALL_TAB_PREVIEW = 8;
/** Age (days) from which an item counts as long-waiting (chip and red age pill). */
const OLD_DAYS = 7;
const OLD = "__old";

const DONE: Record<ApprovalActionKind, string> = {
  approve: "approved",
  reject: "rejected",
  release: "released",
  pass: "passed",
  fail: "failed",
  disposition: "disposition posted",
  close: "closed",
};

class ActionError extends Error {
  constructor(message: string, readonly code: string | null) {
    super(message);
  }
}

/** POST the decision and return its JSON; throws ActionError with the API message (and the 409 code, if any). */
async function postAction(endpoint: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const parsed: unknown = await res.json().catch(() => ({}));
  const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  if (res.ok) return data;
  const message = typeof data.error === "string" && data.error ? data.error : `Action failed (${res.status})`;
  throw new ActionError(message, res.status === 409 && typeof data.code === "string" ? data.code : null);
}

/** What a successful call left open (a QC disposition that could not post, a release with material short). */
function followUp(data: Record<string, unknown>): string | null {
  if (data.disposition === "PENDING" || data.dispositionPending === true) {
    return "Its disposition could not be posted yet — it is listed again with the next step.";
  }
  const short = Array.isArray(data.shortages) ? data.shortages.length : 0;
  if (short > 0) {
    const indent = data.requisition && typeof data.requisition === "object" ? (data.requisition as { number?: unknown }).number : null;
    return `Material is short for ${short} item${short === 1 ? "" : "s"}${typeof indent === "string" ? ` (shortage indent ${indent})` : ""} — open the work order to see what is short.`;
  }
  return null;
}

/**
 * How an item looks in the queue. A decided item stays hidden while the refreshed queue still shows
 * it unchanged, and comes back when it waits for something new (e.g. a QC whose disposition is pending).
 */
const fingerprint = (i: ApprovalItem) => `${i.status}|${i.statusLabel}|${i.actions.map((a) => `${a.kind}:${a.label}`).join(",")}`;

const ageText = (days: number) => (days <= 0 ? "Today" : days === 1 ? "1 day" : `${days} days`);
const ageTone = (days: number) =>
  days >= OLD_DAYS ? "bg-rose-50 text-rose-700 ring-rose-200" : days >= 3 ? "bg-amber-50 text-amber-700 ring-amber-200" : "bg-slate-50 text-slate-600 ring-slate-200";

function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

function matches(item: ApprovalItem, q: string): boolean {
  if (!q) return true;
  const hay = [item.number, item.title, item.party, item.requester, item.statusLabel, APPROVAL_KIND_SINGULAR[item.kind], ...item.notes]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return q.split(/\s+/).every((word) => hay.includes(word));
}

const byStatus = (status: string) => (i: ApprovalItem) =>
  status === "" ? true : status === OLD ? i.ageDays >= OLD_DAYS : i.statusLabel === status;

/**
 * The approvals inbox (/approvals): tabs per kind with counts, search, status chips, totals and the
 * decision buttons. Approve-type actions ask for confirmation, rejections ask for a reason
 * (ReasonDialog), a QC disposition asks for the disposition and a reason. A decided item leaves the
 * list at once; the page data is then refreshed from the server (an item that comes back changed,
 * e.g. a QC now waiting for its disposition, is shown again, and the notice says what is left).
 */
export function ApprovalsInbox({ queue, initialTab, initialQuery }: { queue: ApprovalQueue; initialTab: string | null; initialQuery: string }) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const sections = queue.sections;
  const [tab, setTab] = useState<Tab>(() => kindForTab(initialTab) ?? "ALL");
  const [query, setQuery] = useState(initialQuery);
  const [status, setStatus] = useState<string>("");
  const [done, setDone] = useState<Map<string, string>>(() => new Map());
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [conflicts, setConflicts] = useState<Record<string, Conflict>>({});
  const [flash, setFlash] = useState<Flash | null>(null);
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});

  // A tab the caller has no section for (a link from elsewhere, a right withdrawn) shows "All".
  const current = tab === "ALL" ? null : sections.find((s) => s.kind === tab) ?? null;
  const activeTab: Tab = current ? current.kind : "ALL";

  // Keep ?tab= and ?q= in the address bar (shareable, survives a reload) without a navigation.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (activeTab === "ALL") params.delete("tab");
    else params.set("tab", APPROVAL_KIND_TABS[activeTab]);
    const q = query.trim();
    if (q) params.set("q", q);
    else params.delete("q");
    const search = params.toString();
    const next = `${window.location.pathname}${search ? `?${search}` : ""}`;
    if (next !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(null, "", next);
  }, [activeTab, query]);

  useEffect(() => {
    if (!flash) return;
    const t = window.setTimeout(() => setFlash(null), flash.warn ? 12000 : 6000);
    return () => window.clearTimeout(t);
  }, [flash]);

  const q = query.trim().toLowerCase();
  const isDone = (i: ApprovalItem) => done.get(i.key) === fingerprint(i);
  const waiting = (s: ApprovalSection) => Math.max(0, s.count - s.items.filter(isDone).length);
  const totalWaiting = sections.reduce((n, s) => n + waiting(s), 0);

  /** Open, searched items of the active tab (before the status chip). */
  const inTab = useMemo(() => {
    const pool = activeTab === "ALL" ? sections : sections.filter((s) => s.kind === activeTab);
    return pool.flatMap((s) => s.items.filter((i) => done.get(i.key) !== fingerprint(i) && matches(i, q)));
  }, [sections, activeTab, done, q]);

  const chips = useMemo(() => {
    const counts = new Map<string, number>();
    for (const i of inTab) counts.set(i.statusLabel, (counts.get(i.statusLabel) ?? 0) + 1);
    return [...counts.entries()].map(([label, count]) => ({ label, count }));
  }, [inTab]);
  const oldCount = inTab.filter((i) => i.ageDays >= OLD_DAYS).length;

  function selectTab(next: Tab) {
    setTab(next);
    setStatus("");
  }

  function onTabKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const order: Tab[] = ["ALL", ...sections.map((s) => s.kind)];
    const at = Math.max(0, order.indexOf(activeTab));
    const next = e.key === "Home" ? order[0]
      : e.key === "End" ? order[order.length - 1]
        : order[(at + (e.key === "ArrowRight" ? 1 : order.length - 1)) % order.length];
    selectTab(next);
    tabRefs.current[next]?.focus();
  }

  function clearRowState(key: string) {
    setErrors((e) => without(e, key));
    setConflicts((c) => without(c, key));
  }

  function clearFilters() {
    setQuery("");
    setStatus("");
  }

  /** Runs the call. Resolves on success (and on a 409 that offers a follow-up); throws otherwise. */
  async function run(item: ApprovalItem, action: ApprovalAction, body: Record<string, unknown>) {
    clearRowState(item.key);
    let data: Record<string, unknown>;
    try {
      data = await postAction(action.endpoint, body);
    } catch (error) {
      const options = error instanceof ActionError && error.code ? action.onConflict?.[error.code] : undefined;
      if (options?.length) {
        setConflicts((c) => ({ ...c, [item.key]: { message: (error as Error).message, action, options } }));
        return;
      }
      throw error;
    }
    setDone((d) => new Map(d).set(item.key, fingerprint(item)));
    const verb = action.label === "Send back" ? "sent back" : DONE[action.kind];
    const open = followUp(data);
    setFlash({ text: `${APPROVAL_KIND_SINGULAR[item.kind]} ${item.number} ${verb}.${open ? ` ${open}` : ""}`, warn: Boolean(open) });
    startRefresh(() => router.refresh());
  }

  function start(item: ApprovalItem, action: ApprovalAction) {
    clearRowState(item.key);
    if (action.dispositions?.length) {
      setDialog({ type: "disposition", item, action });
    } else if (action.reason) {
      setDialog({ type: "reason", item, action });
    } else if (action.confirm) {
      setDialog({ type: "confirm", item, action, body: action.body ?? {}, label: action.label, tone: action.tone, message: action.confirm });
    } else {
      run(item, action, action.body ?? {}).catch((error: unknown) => {
        setErrors((e) => ({ ...e, [item.key]: error instanceof Error ? error.message : "Action failed" }));
      });
    }
  }

  function startConflict(item: ApprovalItem, conflict: Conflict, option: ApprovalConflictOption) {
    setDialog({
      type: "confirm", item, action: conflict.action, body: { ...(conflict.action.body ?? {}), ...option.body },
      label: option.label, tone: option.tone, message: `${option.label}: ${item.number}?`,
    });
  }

  const reload = () => startRefresh(() => router.refresh());
  const row = (item: ApprovalItem) => (
    <ItemRow key={item.key} item={item} error={errors[item.key]} conflict={conflicts[item.key]}
      onAction={start} onConflict={startConflict} onDismissConflict={() => clearRowState(item.key)} />
  );

  return (
    <div className="space-y-4">
      <div aria-live="polite">
        {flash && (
          <div className={`flex items-center justify-between gap-3 rounded-lg px-4 py-2.5 text-sm ring-1 ${
            flash.warn ? "bg-amber-50 text-amber-800 ring-amber-200" : "bg-emerald-50 text-emerald-800 ring-emerald-200"
          }`}>
            <span className="inline-flex items-center gap-2">
              {flash.warn ? <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden /> : <CircleCheck className="h-4 w-4 shrink-0" aria-hidden />} {flash.text}
            </span>
            <button type="button" onClick={() => setFlash(null)} aria-label="Dismiss"
              className={`rounded p-1 focus:outline-none focus:ring-2 ${flash.warn ? "text-amber-700 hover:bg-amber-100 focus:ring-amber-300" : "text-emerald-700 hover:bg-emerald-100 focus:ring-emerald-300"}`}>
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
        )}
      </div>

      {sections.length === 0 ? (
        <NoRights />
      ) : (
        <>
          <div role="tablist" aria-label="Approval kinds" onKeyDown={onTabKey} className="-mx-1 flex max-w-full gap-1 overflow-x-auto px-1 pb-1">
            <TabButton refFn={(el) => { tabRefs.current.ALL = el; }} active={activeTab === "ALL"} onClick={() => selectTab("ALL")} label="All" count={totalWaiting} />
            {sections.map((s) => (
              <TabButton key={s.kind} refFn={(el) => { tabRefs.current[s.kind] = el; }} active={activeTab === s.kind} onClick={() => selectTab(s.kind)}
                label={s.label} count={waiting(s)} alert={Boolean(s.error)} />
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-[14rem] flex-1 sm:max-w-sm">
              <span className="sr-only">Search approvals</span>
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search number, party, requester…"
                data-testid="approvals-search"
                className="w-full rounded-md border-0 bg-white py-2 pl-8 pr-3 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500" />
            </label>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by status">
              <Chip active={status === ""} onClick={() => setStatus("")} label="All statuses" count={inTab.length} />
              {chips.length > 1 && chips.map((c) => (
                <Chip key={c.label} active={status === c.label} onClick={() => setStatus(status === c.label ? "" : c.label)} label={c.label} count={c.count} />
              ))}
              {oldCount > 0 && (
                <Chip active={status === OLD} onClick={() => setStatus(status === OLD ? "" : OLD)} label={`Waiting ${OLD_DAYS}+ days`} count={oldCount} warn />
              )}
            </div>
            <div className="ml-auto">
              <Button variant="secondary" size="sm" onClick={reload} disabled={refreshing} title="Reload the inbox">
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden /> {refreshing ? "Refreshing…" : "Refresh"}
              </Button>
            </div>
          </div>

          {current ? (
            <KindTab section={current} items={inTab.filter(byStatus(status))} waitingCount={waiting(current)}
              filtered={Boolean(q) || status !== ""} onClearFilters={clearFilters} onReload={reload} renderItem={row} />
          ) : (
            <AllTab sections={sections} isDone={isDone} q={q} status={status} waiting={waiting} onShowAll={selectTab}
              filtered={Boolean(q) || status !== ""} onClearFilters={clearFilters} onReload={reload} renderItem={row} />
          )}
        </>
      )}

      {dialog?.type === "confirm" && (
        <ConfirmDialog open title={`${dialog.label} — ${dialog.item.number}`} message={dialog.message} confirmLabel={dialog.label} tone={dialog.tone}
          onConfirm={() => run(dialog.item, dialog.action, dialog.body)} onClose={() => setDialog(null)} />
      )}
      {dialog?.type === "reason" && dialog.action.reason && (
        <ReasonDialog open title={dialog.action.reason.title} label={dialog.action.reason.label} message={dialog.action.reason.message}
          minLength={dialog.action.reason.minLength} confirmLabel={dialog.action.reason.confirmLabel ?? dialog.action.label}
          tone={dialog.action.tone === "success" ? "success" : dialog.action.tone === "danger" ? "danger" : "primary"}
          onConfirm={(reason) => run(dialog.item, dialog.action, { ...(dialog.action.body ?? {}), [dialog.action.reason?.key ?? "reason"]: reason })}
          onClose={() => setDialog(null)} />
      )}
      {dialog?.type === "disposition" && dialog.action.dispositions && (
        <DispositionDialog open title={dialog.action.reason?.title ?? `Disposition of ${dialog.item.number}`}
          message={dialog.action.reason?.message ?? dialog.item.notes[0]} options={dialog.action.dispositions} minLength={dialog.action.reason?.minLength ?? 3}
          confirmLabel={dialog.action.reason?.confirmLabel ?? "Post disposition"}
          onConfirm={(choice) => run(dialog.item, dialog.action, { ...(dialog.action.body ?? {}), ...choice })}
          onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

function AllTab({ sections, isDone, q, status, waiting, onShowAll, filtered, onClearFilters, onReload, renderItem }: {
  sections: ApprovalSection[];
  isDone: (item: ApprovalItem) => boolean;
  q: string;
  status: string;
  waiting: (s: ApprovalSection) => number;
  onShowAll: (k: ApprovalKind) => void;
  filtered: boolean;
  onClearFilters: () => void;
  onReload: () => void;
  renderItem: (item: ApprovalItem) => ReactNode;
}) {
  const groups = sections.map((section) => ({
    section,
    items: section.items.filter((i) => !isDone(i) && matches(i, q)).filter(byStatus(status)),
  }));
  const visible = groups.filter((g) => g.items.length > 0 || g.section.error);
  if (!visible.length) return filtered ? <NoMatch onClear={onClearFilters} /> : <CaughtUp kinds={sections.map((s) => s.kind)} />;
  return (
    <div className="space-y-4">
      {visible.map(({ section, items }) => {
        const amount = items.some((i) => i.amount !== null) ? items.reduce((s, i) => s + (i.amount ?? 0), 0) : null;
        const more = items.length > ALL_TAB_PREVIEW || (!filtered && section.truncated);
        return (
          <section key={section.kind} aria-labelledby={`approvals-${section.kind}`} className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
              <h2 id={`approvals-${section.kind}`} className="text-sm font-semibold text-slate-800">
                {section.label}
                <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">{filtered ? items.length : waiting(section)}</span>
              </h2>
              <div className="flex items-center gap-3 text-xs text-slate-500">
                {amount !== null && <span>Total {fmtMoney(amount)}</span>}
                {more && (
                  <button type="button" onClick={() => onShowAll(section.kind)}
                    className="rounded font-medium text-indigo-700 hover:underline focus:outline-none focus:ring-2 focus:ring-indigo-300">
                    Show all
                  </button>
                )}
              </div>
            </header>
            {section.error && <SectionError message={section.error} onReload={onReload} />}
            {items.length > 0 && <ul className="divide-y divide-slate-100">{items.slice(0, ALL_TAB_PREVIEW).map(renderItem)}</ul>}
          </section>
        );
      })}
    </div>
  );
}

function KindTab({ section, items, waitingCount, filtered, onClearFilters, onReload, renderItem }: {
  section: ApprovalSection;
  items: ApprovalItem[];
  waitingCount: number;
  filtered: boolean;
  onClearFilters: () => void;
  onReload: () => void;
  renderItem: (item: ApprovalItem) => ReactNode;
}) {
  const register = APPROVAL_KIND_REGISTERS[section.kind];
  const amount = items.some((i) => i.amount !== null) ? items.reduce((s, i) => s + (i.amount ?? 0), 0) : null;
  return (
    <section aria-labelledby={`approvals-${section.kind}`} className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <h2 id={`approvals-${section.kind}`} className="text-sm font-semibold text-slate-800">{APPROVAL_KIND_LABELS[section.kind]} waiting on you</h2>
        <Link href={register.href} className="inline-flex items-center gap-1 rounded text-xs font-medium text-indigo-700 hover:underline focus:outline-none focus:ring-2 focus:ring-indigo-300">
          {register.label} <ExternalLink className="h-3 w-3" aria-hidden />
        </Link>
      </header>
      {section.error && <SectionError message={section.error} onReload={onReload} />}
      {items.length > 0 ? (
        <>
          <ul className="divide-y divide-slate-100">{items.map(renderItem)}</ul>
          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/60 px-4 py-2.5 text-xs text-slate-600">
            <span>
              {items.length} shown{waitingCount > items.length ? ` of ${waitingCount} waiting` : ""}
              {section.truncated ? " — the oldest are listed; open the register for the rest" : ""}
            </span>
            {amount !== null && <span className="font-medium text-slate-800">Total {fmtMoney(amount)}</span>}
          </footer>
        </>
      ) : filtered ? (
        <NoMatch onClear={onClearFilters} flat />
      ) : section.error ? null : (
        <div className="px-6 py-10 text-center" data-testid="approvals-empty">
          <CircleCheck className="mx-auto h-9 w-9 text-emerald-400" aria-hidden />
          <p className="mt-2 text-sm font-medium text-slate-700">No {APPROVAL_KIND_LABELS[section.kind].toLowerCase()} waiting on you</p>
          <p className="mt-1 text-xs text-slate-500">New ones appear here as soon as they are submitted.</p>
          <div className="mt-4 flex justify-center">
            <Link href={register.href}
              className="inline-flex items-center rounded-md bg-white px-3 py-1.5 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300">
              {register.label}
            </Link>
          </div>
        </div>
      )}
    </section>
  );
}

function TabButton({ active, onClick, label, count, alert, refFn }: {
  active: boolean; onClick: () => void; label: string; count: number; alert?: boolean; refFn: (el: HTMLButtonElement | null) => void;
}) {
  return (
    <button ref={refFn} type="button" role="tab" aria-selected={active} tabIndex={active ? 0 : -1} onClick={onClick}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-300 ${
        active ? "bg-indigo-600 text-white" : "bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50"
      }`}>
      {label}
      <span className={`rounded-full px-1.5 text-[11px] ${active ? "bg-white/20 text-white" : count > 0 ? "bg-indigo-50 text-indigo-700" : "bg-slate-100 text-slate-500"}`}>{count}</span>
      {alert && <TriangleAlert className={`h-3.5 w-3.5 ${active ? "text-white" : "text-amber-500"}`} aria-label="Could not load" />}
    </button>
  );
}

function Chip({ active, onClick, label, count, warn }: { active: boolean; onClick: () => void; label: string; count: number; warn?: boolean }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick}
      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-300 ${
        active ? "bg-slate-800 text-white ring-slate-800" : warn ? "bg-rose-50 text-rose-700 ring-rose-200 hover:bg-rose-100" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"
      }`}>
      {label} <span className={active ? "text-white/80" : "text-slate-400"}>{count}</span>
    </button>
  );
}

function ItemRow({ item, error, conflict, onAction, onConflict, onDismissConflict }: {
  item: ApprovalItem;
  error?: string;
  conflict?: Conflict;
  onAction: (item: ApprovalItem, action: ApprovalAction) => void;
  onConflict: (item: ApprovalItem, conflict: Conflict, option: ApprovalConflictOption) => void;
  onDismissConflict: () => void;
}) {
  const meta = [item.party, item.requester ? `by ${item.requester}` : null, `since ${fmtDate(item.requestedAt)}`].filter(Boolean).join(" · ");
  return (
    <li className="px-4 py-3" data-testid="approval-item" data-kind={item.kind}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={item.link} className="rounded font-medium text-indigo-700 hover:underline focus:outline-none focus:ring-2 focus:ring-indigo-300">{item.number}</Link>
            <Badge status={item.status} label={item.statusLabel} />
            <span title={`Waiting since ${fmtDate(item.requestedAt)}`}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${ageTone(item.ageDays)}`}>
              <Clock className="h-3 w-3" aria-hidden /> {ageText(item.ageDays)}
            </span>
          </div>
          {item.title && <p className="mt-1 break-words text-sm text-slate-700">{item.title}</p>}
          <p className="mt-0.5 text-xs text-slate-500">{meta}</p>
          {item.notes.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {item.notes.map((n) => (
                <li key={n} className="flex items-start gap-1 text-xs text-amber-700">
                  <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" aria-hidden /> <span>{n}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex w-full flex-col items-start gap-2 sm:w-auto sm:items-end">
          {(item.amount !== null || item.qty !== null) && (
            <div className="sm:text-right">
              {item.amount !== null && <div className="text-sm font-semibold text-slate-900">{fmtMoney(item.amount)}</div>}
              {item.qty !== null && <div className="text-xs text-slate-500">{fmtQty(item.qty)}{item.uom ? ` ${item.uom}` : ""}</div>}
            </div>
          )}
          <div className="flex flex-wrap gap-1.5 sm:justify-end">
            {item.actions.map((a) => (
              <Button key={`${a.kind}:${a.label}`} size="sm" variant={a.tone} onClick={() => onAction(item, a)}>{a.label}</Button>
            ))}
            {item.actions.length === 0 && (
              <Link href={item.link}
                className="inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1 text-xs font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300">
                Open <ExternalLink className="h-3 w-3" aria-hidden />
              </Link>
            )}
          </div>
        </div>
      </div>
      {error && <p role="alert" className="mt-2 rounded-md bg-rose-50 px-3 py-1.5 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {conflict && (
        <div role="alert" className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
          <p>{conflict.message}</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {conflict.options.map((o) => (
              <Button key={o.label} size="sm" variant={o.tone} onClick={() => onConflict(item, conflict, o)}>{o.label}</Button>
            ))}
            <Button size="sm" variant="ghost" onClick={onDismissConflict}>Cancel</Button>
          </div>
        </div>
      )}
    </li>
  );
}

function SectionError({ message, onReload }: { message: string; onReload: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-b border-rose-100 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">
      <span className="inline-flex items-center gap-1.5"><TriangleAlert className="h-3.5 w-3.5" aria-hidden /> {message}</span>
      <Button size="sm" variant="secondary" onClick={onReload}>Reload</Button>
    </div>
  );
}

function NoMatch({ onClear, flat }: { onClear: () => void; flat?: boolean }) {
  return (
    <div className={`px-6 py-10 text-center ${flat ? "" : "rounded-xl bg-white shadow-sm ring-1 ring-slate-200"}`}>
      <Search className="mx-auto h-8 w-8 text-slate-300" aria-hidden />
      <p className="mt-2 text-sm font-medium text-slate-700">Nothing matches the search or filter</p>
      <div className="mt-4 flex justify-center">
        <Button variant="secondary" size="sm" onClick={onClear}>Clear search and filters</Button>
      </div>
    </div>
  );
}

function CaughtUp({ kinds }: { kinds: ApprovalKind[] }) {
  return (
    <div className="rounded-xl bg-white px-6 py-12 text-center shadow-sm ring-1 ring-slate-200" data-testid="approvals-empty">
      <CircleCheck className="mx-auto h-10 w-10 text-emerald-400" aria-hidden />
      <h2 className="mt-3 text-base font-semibold text-slate-800">You are all caught up</h2>
      <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">Nothing is waiting for your decision. New submissions show up here.</p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        {kinds.slice(0, 4).map((k) => (
          <Link key={k} href={APPROVAL_KIND_REGISTERS[k].href}
            className="inline-flex items-center rounded-md bg-white px-3 py-1.5 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300">
            {APPROVAL_KIND_REGISTERS[k].label}
          </Link>
        ))}
      </div>
    </div>
  );
}

function NoRights() {
  return (
    <div className="rounded-xl bg-white px-6 py-12 text-center shadow-sm ring-1 ring-slate-200" data-testid="approvals-no-rights">
      <Inbox className="mx-auto h-10 w-10 text-slate-300" aria-hidden />
      <h2 className="mt-3 text-base font-semibold text-slate-800">No approvals come to you</h2>
      <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">
        You hold no approval right yet (PO, indent, BOM, work-order release, QC sign-off, stock-entry or project approval).
        An Admin can grant one under Settings, Approvers.
      </p>
      <div className="mt-5 flex justify-center">
        <Link href="/home"
          className="inline-flex items-center rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-300">
          Back to home
        </Link>
      </div>
    </div>
  );
}
