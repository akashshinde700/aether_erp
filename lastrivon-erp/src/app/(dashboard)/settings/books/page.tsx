import Link from "next/link";
import { BookLock, Boxes, CalendarCheck, Info, Lock, LockOpen, Scale, TriangleAlert } from "lucide-react";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { Card, PageHeader } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { DataTable, type Col, type TableFilter } from "@/components/DataTable";
import { fmtDate, fmtDateTime, fmtMoney, todayISO } from "@/lib/format";
import { booksStatus, type BooksHistoryRow } from "@/server/api/books";
import { stockValuation, type StockValuation } from "@/lib/valuation";
import { BooksControls } from "./BooksControls";

export const dynamic = "force-dynamic";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const ACTION_LABELS: Record<string, string> = {
  BOOKS_LOCK: "Books locked",
  BOOKS_REOPEN: "Books reopened",
  FY_CLOSE: "Financial year closed",
  STOCK_REVALUE: "Stock revaluation",
};

type Details = Record<string, unknown>;

function day(v: unknown): string {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? fmtDate(v) : "open";
}

function text(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** One-line summary of a lock / reopen / close / revaluation audit row. */
function describe(row: BooksHistoryRow): string {
  const d = (row.details && typeof row.details === "object" ? row.details : {}) as Details;
  switch (row.action) {
    case "BOOKS_LOCK": {
      const left = Number(d.unpostedLeft ?? 0);
      return `Locked up to ${day(d.to)} (was ${day(d.from)}). ${text(d.reason)}${left > 0 ? ` · ${left} unposted left in the period` : ""}`;
    }
    case "BOOKS_REOPEN":
      return `Lock moved from ${day(d.from)} to ${day(d.to)}. ${text(d.reason)}`;
    case "FY_CLOSE":
      return `FY ${text(d.fy)} closed: locked up to ${day(d.to)} (was ${day(d.from)}).${d.note ? ` ${text(d.note)}` : ""}`;
    case "STOCK_REVALUE":
      return `As of ${day(d.asOf)}: ${fmtMoney(Number(d.difference ?? 0))} posted (${text(d.journalNumber)}). ${text(d.reason)}`;
    default:
      return typeof row.details === "string" ? row.details : "";
  }
}

export default async function BooksPage() {
  const user = await requirePageAccess("settings");
  const status = await booksStatus(user, prisma, 50);
  let valuation: StockValuation | null = null;
  let valuationError = "";
  try {
    valuation = await stockValuation(todayISO());
  } catch (e) {
    valuationError = e instanceof Error ? e.message : "The stock valuation could not be computed";
  }

  const history = (status.history ?? []).map((h) => ({
    id: h.id,
    at: h.at,
    when: fmtDateTime(h.at),
    action: h.action,
    actionLabel: ACTION_LABELS[h.action] ?? h.action,
    by: h.userEmail ?? "-",
    summary: describe(h),
    href: h.action === "STOCK_REVALUE" && h.entityId ? `/journals/${h.entityId}` : null,
  }));
  const historyCols: Col[] = [
    { key: "when", label: "When", exportKey: "at" },
    { key: "actionLabel", label: "Action", type: "badge" },
    { key: "by", label: "By" },
    { key: "summary", label: "Details" },
  ];
  const historyFilters: TableFilter[] = [
    { key: "action", label: "Action", options: Object.entries(ACTION_LABELS).map(([value, label]) => ({ value, label })) },
  ];

  const diff = valuation?.totals.difference ?? 0;
  const canReopen = user.role === "ADMIN";

  return (
    <div className="space-y-4">
      <PageHeader
        title="Books & financial year"
        subtitle="Lock closed periods, close a financial year and check the stock valuation against the ledger"
        actions={
          <Link href="/settings/books/valuation" className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <Scale className="h-4 w-4" aria-hidden="true" /> Stock valuation
          </Link>
        }
      />

      {!status.hasCompany && (
        <p role="alert" className="flex items-center gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-200">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Set up the company profile in <Link href="/settings" className="font-medium underline">Settings</Link> before locking the books.</span>
        </p>
      )}

      <Card title="Lock status">
        <div className="flex flex-wrap items-start gap-6">
          <div className="flex items-center gap-3">
            <span className={`grid h-11 w-11 place-items-center rounded-xl ring-1 ${status.locked ? "bg-rose-50 text-rose-600 ring-rose-200" : "bg-emerald-50 text-emerald-600 ring-emerald-200"}`} aria-hidden="true">
              {status.locked ? <Lock className="h-5 w-5" /> : <LockOpen className="h-5 w-5" />}
            </span>
            <div>
              <div className="text-sm font-semibold text-slate-900" data-testid="books-lock-state">
                {status.locked && status.lockedUntil ? `Locked up to ${fmtDate(status.lockedUntil)}` : "Books are open"}
              </div>
              <div className="text-xs text-slate-500">
                {status.locked
                  ? "Postings, cancellations and reversals dated on or before this day are refused."
                  : "Every period accepts postings. Lock a period once its returns are filed."}
              </div>
            </div>
          </div>
          <dl className="grid flex-1 grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
            <div><dt className="text-[11px] uppercase tracking-wide text-slate-400">Locked by</dt><dd className="text-slate-700">{status.lockedBy?.name ?? "-"}</dd></div>
            <div><dt className="text-[11px] uppercase tracking-wide text-slate-400">Locked on</dt><dd className="text-slate-700">{status.lockedAt ? fmtDateTime(status.lockedAt) : "-"}</dd></div>
            <div><dt className="text-[11px] uppercase tracking-wide text-slate-400">Current FY</dt><dd className="text-slate-700">FY {status.currentFy}</dd></div>
            <div><dt className="text-[11px] uppercase tracking-wide text-slate-400">FY starts</dt><dd className="text-slate-700">{MONTHS[(status.fyStartMonth - 1 + 12) % 12]}</dd></div>
            {status.reason && (
              <div className="col-span-2 sm:col-span-4"><dt className="text-[11px] uppercase tracking-wide text-slate-400">Reason</dt><dd className="text-slate-700">{status.reason}</dd></div>
            )}
          </dl>
        </div>
      </Card>

      {status.hasCompany && (
        <BooksControls
          canReopen={canReopen}
          status={{ locked: status.locked, lockedUntil: status.lockedUntil, today: status.today, currentFy: status.currentFy, closableFys: status.closableFys }}
        />
      )}

      <Card title="Stock valuation today" actions={<Link href="/settings/books/valuation" className="text-xs font-medium text-indigo-700 hover:underline">Open the valuation</Link>}>
        {valuation ? (
          <>
            <KpiGrid cols={4}>
              <KpiCard
                label="Stock value"
                value={fmtMoney(valuation.totals.value + valuation.totals.outside)}
                sub={valuation.totals.outside > 0
                  ? `${fmtMoney(valuation.totals.value)} in stores + ${fmtMoney(valuation.totals.outside)} with job workers / on challans`
                  : `${valuation.totals.items} item${valuation.totals.items === 1 ? "" : "s"} on hand`}
                icon={<Boxes className="h-4 w-4" />} tone="blue" href="/settings/books/valuation"
              />
              <KpiCard label="Ledger (Stock 1300)" value={fmtMoney(valuation.totals.ledger)} sub="Posted journals up to today" icon={<BookLock className="h-4 w-4" />} tone="violet" />
              <KpiCard label="Difference" value={fmtMoney(diff)} sub={Math.abs(diff) < 0.01 ? "Ledger matches the valuation" : diff > 0 ? "Ledger is short" : "Ledger is over"} icon={<Scale className="h-4 w-4" />} tone={Math.abs(diff) < 0.01 ? "green" : "amber"} />
              <KpiCard label="Items without a rate" value={valuation.totals.zeroRateItems} sub="Valued at 0" icon={<Info className="h-4 w-4" />} tone={valuation.totals.zeroRateItems ? "red" : "slate"} />
            </KpiGrid>
            {!valuation.stockAccount.exists && (
              <p className="mt-3 text-xs text-amber-700">The chart of accounts has no Stock account (1300): a revaluation cannot be posted until it is added.</p>
            )}
          </>
        ) : (
          <p className="text-sm text-rose-700">{valuationError}</p>
        )}
      </Card>

      <Card title="History" actions={<span className="inline-flex items-center gap-1 text-xs text-slate-400"><CalendarCheck className="h-3.5 w-3.5" aria-hidden="true" /> Last {history.length} events</span>}>
        <DataTable
          rows={history}
          columns={historyCols}
          filters={historyFilters}
          rowHrefKey="href"
          exportName="books-history"
          searchable
          searchPlaceholder="Search reasons, users…"
          emptyText="No lock, reopen, close or revaluation yet."
          syncUrl={false}
        />
      </Card>
    </div>
  );
}
