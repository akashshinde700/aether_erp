import type { ReactNode } from "react";
import Link from "next/link";
import { Factory, HandCoins, IndianRupee, Scale, TrendingDown, TrendingUp, TriangleAlert, Wallet } from "lucide-react";
import { can, moduleForPath } from "@/lib/permissions";
import { fmtDate, fmtDateTime, fmtMoney, fmtQty } from "@/lib/format";
import { PROJECT_STATUS_LABEL, type ProjectStatusKey } from "@/lib/pm";
import {
  COST_HEAD_HINTS,
  HOURS_SOURCE_LABELS,
  MACHINE_RATE_SOURCE_LABELS,
  SUBCONTRACT_KIND_LABELS,
  type CostBudgetRow,
  type CostSheet,
  type MachineTimeLine,
} from "@/lib/projectCost";
import { Badge, Card, LinkButton, PageHeader, cn, tableCls, td, th } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { DetailGrid } from "@/components/DocDetail";
import { CostSheetPrintStyles, PrintButton } from "../PrintButton";

/* ───────── small table helpers ───────── */

type Head = { label: string; right?: boolean };
const num = cn(td, "text-right tabular-nums whitespace-nowrap");
const hours = (h: number) => `${fmtQty(h)} h`;
const pct = (v: number | null) => (v === null ? "-" : `${v.toLocaleString("en-IN")}%`);

function Table({ head, children, foot }: { head: Head[]; children: ReactNode; foot?: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className={tableCls}>
        <thead>
          <tr>{head.map((h) => <th key={h.label} className={cn(th, h.right && "!text-right")}>{h.label}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-slate-100">{children}</tbody>
        {foot && <tfoot className="border-t border-slate-200 bg-slate-50 font-medium">{foot}</tfoot>}
      </table>
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-lg bg-slate-50 px-3 py-4 text-center text-sm text-slate-500">{children}</p>;
}

function Note({ children, tone = "slate" }: { children: ReactNode; tone?: "slate" | "amber" }) {
  return <p className={cn("mt-2 text-xs", tone === "amber" ? "text-amber-700" : "text-slate-500")}>{children}</p>;
}

function UsedBar({ row }: { row: CostBudgetRow }) {
  if (row.usedPct === null) return <span className="text-xs text-slate-400">-</span>;
  const width = Math.max(0, Math.min(100, row.usedPct));
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-slate-100" aria-hidden="true">
        <div className={cn("h-full rounded-full", row.over ? "bg-rose-500" : row.usedPct >= 90 ? "bg-amber-500" : "bg-emerald-500")} style={{ width: `${width}%` }} />
      </div>
      <span className={cn("tabular-nums text-xs", row.over ? "font-semibold text-rose-700" : "text-slate-600")}>{row.usedPct}%</span>
    </div>
  );
}

/**
 * A document number, linked when the reader's role can open that page and, when `open` is given
 * (openableProjectHrefs), the href is in it: a record outside the reader's row scope stays plain text.
 */
function Doc({ href, role, open, children }: { href: string | null; role: string; open?: ReadonlySet<string>; children: ReactNode }) {
  // The page module is matched on the path alone (a list link may carry a ?q= search).
  const pageModule = href ? moduleForPath(href.split(/[?#]/)[0]) : null;
  const linked = href !== null && (pageModule === null || can(role, pageModule, "read")) && (!open || open.has(href));
  return linked
    ? <Link href={href} className="font-medium text-indigo-700 hover:underline">{children}</Link>
    : <span className="font-medium text-slate-800">{children}</span>;
}

const jobcardHref = (id: number) => `/jobcards/${id}`;
const materialDocHref = (l: { source: string; docId: number }) => (l.source === "ISSUE_SLIP" ? `/issue-slips/${l.docId}` : `/production/${l.docId}`);
const salesOrderHref = (p: CostSheet["project"]) => (p.salesOrderId && p.salesOrderNo ? `/sales-orders/${p.salesOrderId}` : null);
const bomHref = (id: number) => `/boms/${id}`;
const requirementHref = (id: number) => `/material-requirements/${id}`;
const indentHref = (id: number) => `/requisitions/${id}`;
const vendorBillHref = (id: number) => `/vendor-bills/${id}`;

/**
 * Every document href the sheet links through Doc. The page passes them to openableProjectHrefs once
 * and hands the openable ones back as `openHrefs`.
 */
export function costSheetHrefs(s: CostSheet): string[] {
  const hrefs: (string | null)[] = [
    salesOrderHref(s.project),
    ...s.revenue.lines.map((l) => l.href),
    ...s.commitments.lines.map((l) => l.href),
    ...s.material.lines.flatMap((l) => [jobcardHref(l.jobcardId), materialDocHref(l)]),
    ...s.machine.operations.map((o) => jobcardHref(o.jobcardId)),
    ...s.machine.jobcardLogs.map((l) => jobcardHref(l.jobcardId)),
    ...s.subcontract.lines.map((l) => l.href),
    ...s.subcontract.excluded.map((b) => vendorBillHref(b.id)),
    ...s.standardVsActual.rows.flatMap((r) => [jobcardHref(r.jobcardId), r.bomId ? bomHref(r.bomId) : null]),
    ...s.mrShortages.lines.flatMap((l) => [requirementHref(l.requirementId), l.indentId && l.indentNo ? indentHref(l.indentId) : null]),
  ];
  return [...new Set(hrefs.filter((h): h is string => Boolean(h)))];
}

function rateText(lines: MachineTimeLine[]): string {
  const seen = [...new Set(lines.map((l) => (l.rateSource === "NONE" ? "No rate" : `${l.rateBasis ?? ""} ${fmtMoney(l.rate)}/h`.trim())))];
  return seen.length ? seen.join(", ") : "-";
}

/* ───────── view ───────── */

/**
 * The printable cost sheet of one project (server component, no data access): the page loads the
 * sheet after the access check and passes the reader's role, which decides the links shown, and the
 * openable document hrefs (openableProjectHrefs over costSheetHrefs), which add the row scope.
 */
export function CostSheetView({ sheet: s, role, openHrefs }: { sheet: CostSheet; role: string; openHrefs?: ReadonlySet<string> }) {
  const p = s.project;
  const canPm = can(role, "pm", "read");
  const canSettings = can(role, "settings", "read");

  const budgetRows = s.budgetRows;
  const hasBaseline = s.baseline !== null;
  const costUsed = s.progress.costUsedPct;
  const committedLines = s.commitments.lines;

  return (
    <div className="cost-sheet">
      <CostSheetPrintStyles />
      <PageHeader
        title={`Cost sheet · ${p.code}`}
        subtitle={`${p.name} · ${p.partyName ?? "Internal project"}`}
        actions={
          <div className="flex flex-wrap gap-2 print:hidden">
            <LinkButton href="/project-costing" label="All projects" variant="secondary" />
            {canPm && <LinkButton href={`/pm/projects/${p.id}`} label="Open project" variant="secondary" />}
            <PrintButton />
          </div>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Badge status={p.stage === "RUNNING" ? "ACTIVE" : p.stage} label={p.stageLabel} />
        <Badge status={p.status} label={`Status: ${PROJECT_STATUS_LABEL[p.status as ProjectStatusKey] ?? p.status}`} />
        <span className="text-xs text-slate-500">Generated {fmtDateTime(s.generatedAt)} (IST) · amounts are taxable values, before GST</span>
      </div>

      <Card className="cost-sheet-keep mb-4">
        <DetailGrid
          items={[
            { label: "Customer", value: p.partyName ?? "Internal" },
            { label: "Project manager", value: p.managerName ?? "-" },
            { label: "Sales order", value: p.salesOrderId && p.salesOrderNo ? <Doc role={role} open={openHrefs} href={salesOrderHref(p)}>{p.salesOrderNo}</Doc> : "-" },
            { label: "Contract value", value: p.contractValue > 0 ? fmtMoney(p.contractValue) : "Not set" },
            { label: "Start", value: p.startDate ? fmtDate(p.startDate) : "-" },
            { label: p.revisedEndDate ? "End (revised)" : "End", value: fmtDate(p.revisedEndDate ?? p.endDate) },
            { label: "Overhead rate", value: s.overheadPct > 0 ? `${s.overheadPct}% of labour + machine` : "Not set (0%)" },
            { label: "Closed", value: p.closedAt ? fmtDate(p.closedAt) : "-" },
          ]}
        />
      </Card>

      <KpiGrid cols={6} className="cost-sheet-keep mb-4">
        <KpiCard label="Revenue (net)" value={fmtMoney(s.revenue.net)} sub={`invoiced ${fmtMoney(s.revenue.invoiced)}`} icon={<IndianRupee className="h-5 w-5" />} tone="blue" />
        <KpiCard label="Cost to date" value={fmtMoney(s.totalCost)} sub={costUsed === null ? "no budget set" : `${costUsed}% of budget`} icon={<Wallet className="h-5 w-5" />}
          tone={costUsed !== null && costUsed > 100 ? "red" : "violet"} />
        <KpiCard label="Profit to date" value={fmtMoney(s.profit)} sub={s.marginPct === null ? "nothing billed yet" : `${s.marginPct}% margin`}
          icon={s.profit < 0 ? <TrendingDown className="h-5 w-5" /> : <TrendingUp className="h-5 w-5" />} tone={s.profit < 0 ? "red" : "green"} />
        <KpiCard label="Contract margin" value={s.contractMargin === null ? "-" : fmtMoney(s.contractMargin)}
          sub={s.contractMarginAfterCommitments === null ? "no contract value" : `${fmtMoney(s.contractMarginAfterCommitments)} after commitments`}
          icon={<Scale className="h-5 w-5" />} tone={s.contractMarginAfterCommitments !== null && s.contractMarginAfterCommitments < 0 ? "red" : "teal"} />
        <KpiCard label="Open commitments" value={fmtMoney(s.commitments.committed)}
          sub={s.commitments.pipeline > 0 ? `+ ${fmtMoney(s.commitments.pipeline)} awaiting approval` : "not cost until received and billed"}
          icon={<HandCoins className="h-5 w-5" />} tone="amber" />
        <KpiCard label="Progress" value={`${s.progress.pct}%`}
          sub={`${s.progress.production.pct === null ? "no jobcards" : `${s.progress.production.pct}% produced`} · ${s.progress.billingPct === null ? "no contract value" : `${s.progress.billingPct}% billed`}`}
          icon={<Factory className="h-5 w-5" />} tone="slate" />
      </KpiGrid>

      {s.warnings.length > 0 && (
        <div className="cost-sheet-keep mb-4 rounded-xl bg-amber-50 p-4 ring-1 ring-amber-200" role="status">
          <div className="flex items-center gap-2 text-sm font-semibold text-amber-800">
            <TriangleAlert className="h-4 w-4" aria-hidden="true" /> Check before relying on these numbers
          </div>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-amber-800">
            {s.warnings.map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        </div>
      )}

      <Card title="Budget vs actual" className="cost-sheet-keep mb-4">
        <Table
          head={[
            { label: "Head" },
            ...(hasBaseline ? [{ label: "Baseline", right: true }] : []),
            { label: "Budget", right: true },
            { label: "Actual", right: true },
            { label: "Variance", right: true },
            { label: "Used" },
          ]}
        >
          {budgetRows.map((r) => (
            <tr key={r.key} className={cn(r.key === "total" && "bg-slate-50 font-semibold")}>
              <td className={td}>
                <div className="font-medium text-slate-900">{r.label}</div>
                {r.key !== "total" && <div className="text-[11px] text-slate-500 print:hidden">{COST_HEAD_HINTS[r.key]}</div>}
              </td>
              {hasBaseline && <td className={num}>{r.baseline === null ? "-" : fmtMoney(r.baseline)}</td>}
              <td className={num}>{r.budget === null ? <span className="text-xs text-slate-400">No budget head</span> : fmtMoney(r.budget)}</td>
              <td className={num}>{fmtMoney(r.actual)}</td>
              <td className={cn(num, r.variance !== null && r.variance < 0 && "text-rose-700")}>{r.variance === null ? "-" : fmtMoney(r.variance)}</td>
              <td className={td}>
                <div className="flex flex-wrap items-center gap-2">
                  <UsedBar row={r} />
                  {r.over && <Badge status="OVERDUE" label="Over budget" />}
                  {r.unbudgeted && r.key !== "total" && <Badge status="PENDING_APPROVAL" label="Unbudgeted" />}
                </div>
              </td>
            </tr>
          ))}
        </Table>
        {hasBaseline && <Note>Baseline: the budget frozen when the project was approved.</Note>}
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card title={`Revenue · ${fmtMoney(s.revenue.net)}`} className="mb-0">
          {s.revenue.lines.length === 0 ? (
            <Empty>No issued invoice against the project&apos;s sales order or jobcards yet.</Empty>
          ) : (
            <Table
              head={[{ label: "Document" }, { label: "Type" }, { label: "Date" }, { label: "Against" }, { label: "Amount", right: true }]}
              foot={
                <>
                  <tr><td className={td} colSpan={4}>Invoiced</td><td className={num}>{fmtMoney(s.revenue.invoiced)}</td></tr>
                  {s.revenue.returns > 0 && <tr><td className={td} colSpan={4}>Less sales returns</td><td className={num}>− {fmtMoney(s.revenue.returns)}</td></tr>}
                  {s.revenue.creditNotes > 0 && <tr><td className={td} colSpan={4}>Less credit notes</td><td className={num}>− {fmtMoney(s.revenue.creditNotes)}</td></tr>}
                  {s.revenue.debitNotes > 0 && <tr><td className={td} colSpan={4}>Add debit notes</td><td className={num}>{fmtMoney(s.revenue.debitNotes)}</td></tr>}
                  <tr><td className={cn(td, "font-semibold")} colSpan={4}>Net revenue</td><td className={cn(num, "font-semibold")}>{fmtMoney(s.revenue.net)}</td></tr>
                </>
              }
            >
              {s.revenue.lines.map((l) => (
                <tr key={`${l.kind}-${l.id}`}>
                  <td className={td}><Doc role={role} open={openHrefs} href={l.href}>{l.number}</Doc></td>
                  <td className={td}>
                    <Badge status={l.kind === "INVOICE" ? "ISSUED" : l.kind === "DEBIT_NOTE" ? "PLANNING" : "CANCELLED"}
                      label={{ INVOICE: "Invoice", RETURN: "Sales return", CREDIT_NOTE: "Credit note", DEBIT_NOTE: "Debit note" }[l.kind]} />
                  </td>
                  <td className={cn(td, "whitespace-nowrap")}>{fmtDate(l.date)}</td>
                  <td className={td}>{l.invoiceNo ?? "-"}</td>
                  <td className={cn(num, l.amount < 0 && "text-rose-700")}>{l.amount < 0 ? `− ${fmtMoney(-l.amount)}` : fmtMoney(l.amount)}</td>
                </tr>
              ))}
            </Table>
          )}
        </Card>

        <Card title={`Commitments · ${fmtMoney(s.commitments.committed)}`} className="mb-0">
          {committedLines.length === 0 ? (
            <Empty>No open purchase order or vendor work order for this project.</Empty>
          ) : (
            <Table
              head={[{ label: "Document" }, { label: "Date" }, { label: "Party" }, { label: "Status" }, { label: "Open value", right: true }]}
              foot={
                <>
                  <tr><td className={td} colSpan={4}>Committed (approved, not received)</td><td className={num}>{fmtMoney(s.commitments.committed)}</td></tr>
                  {s.commitments.pipeline > 0 && <tr><td className={td} colSpan={4}>Awaiting approval (not committed yet)</td><td className={num}>{fmtMoney(s.commitments.pipeline)}</td></tr>}
                </>
              }
            >
              {committedLines.map((l) => (
                <tr key={`${l.kind}-${l.id}`} className={cn(l.pipeline && "text-slate-500")}>
                  <td className={td}><Doc role={role} open={openHrefs} href={l.href}>{l.number}</Doc> <span className="text-[11px] text-slate-500">{l.kind === "PO" ? "PO" : "Work order"}</span></td>
                  <td className={cn(td, "whitespace-nowrap")}>{fmtDate(l.date)}</td>
                  <td className={td}>{l.party}</td>
                  <td className={td}><Badge status={l.status} /></td>
                  <td className={num}>{fmtMoney(l.openValue)}</td>
                </tr>
              ))}
            </Table>
          )}
          <Note>Open order value is shown apart from cost: it becomes material when the stock is issued, or subcontract when the work is received.</Note>
        </Card>
      </div>

      <h2 className="mb-3 mt-6 text-sm font-semibold uppercase tracking-wide text-slate-500">Cost by head</h2>

      <Card title={`Material · ${fmtMoney(s.material.total)}`} className="mb-4">
        {s.material.lines.length === 0 ? (
          <Empty>No material issued to the project&apos;s jobcards yet.</Empty>
        ) : (
          <Table
            head={[{ label: "Jobcard" }, { label: "Document" }, { label: "Item" }, { label: "Qty", right: true }, { label: "Rate", right: true }, { label: "Value", right: true }]}
            foot={<tr><td className={td} colSpan={5}>Total material</td><td className={num}>{fmtMoney(s.material.total)}</td></tr>}
          >
            {s.material.lines.map((l, i) => (
              <tr key={`${l.source}-${l.docId}-${l.itemId}-${i}`}>
                <td className={td}><Doc role={role} open={openHrefs} href={jobcardHref(l.jobcardId)}>{l.jobcardNo}</Doc></td>
                <td className={td}>
                  <Doc role={role} open={openHrefs} href={materialDocHref(l)}>{l.docNo}</Doc>
                  <span className="ml-1 text-[11px] text-slate-500">{l.source === "ISSUE_SLIP" ? "Issue slip" : "Production"}</span>
                </td>
                <td className={td}><span className="font-medium text-slate-800">{l.itemCode}</span> <span className="text-slate-500">{l.itemName}</span></td>
                <td className={num}>{fmtQty(l.qty)} {l.uom ?? ""}</td>
                <td className={num}>{l.rate > 0 ? fmtMoney(l.rate) : <span className="text-amber-700">No rate</span>}</td>
                <td className={num}>{fmtMoney(l.value)}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card title={`Labour · ${fmtMoney(s.labour.total)}`} className="mb-0">
          {s.labour.lines.length === 0 ? (
            <Empty>No timesheet hours booked on this project yet.</Empty>
          ) : (
            <Table
              head={[{ label: "Person" }, { label: "Approved", right: true }, { label: "Awaiting approval", right: true }, ...(s.labour.showRates ? [{ label: "Cost", right: true }] : [])]}
              foot={
                <tr>
                  <td className={td}>Total</td>
                  <td className={num}>{hours(s.labour.approvedHours)}</td>
                  <td className={num}>{hours(s.labour.pendingHours)}</td>
                  {s.labour.showRates && <td className={num}>{fmtMoney(s.labour.total)}</td>}
                </tr>
              }
            >
              {s.labour.lines.map((l) => (
                <tr key={l.userId}>
                  <td className={td}>{l.name}</td>
                  <td className={num}>{hours(l.approvedHours)}</td>
                  <td className={num}>{hours(l.pendingHours)}</td>
                  {s.labour.showRates && <td className={num}>{fmtMoney(l.cost ?? 0)}</td>}
                </tr>
              ))}
            </Table>
          )}
          <Note>Only approved hours are cost. {s.labour.showRates ? "" : "Each person's cost is shown to the project's managers only."}</Note>
        </Card>

        <Card title={`Other expenses · ${fmtMoney(s.other.total)}`} className="mb-0">
          {s.other.lines.length === 0 ? (
            <Empty>No expense booked to this project.</Empty>
          ) : (
            <Table
              head={[{ label: "Expense" }, { label: "Date" }, { label: "Category" }, { label: "Amount", right: true }]}
              foot={<tr><td className={td} colSpan={3}>Total (before input GST)</td><td className={num}>{fmtMoney(s.other.total)}</td></tr>}
            >
              {s.other.lines.map((l) => (
                <tr key={l.id}>
                  <td className={td}><span className="font-medium text-slate-800">{l.number}</span> <span className="text-slate-500">{l.description}</span></td>
                  <td className={cn(td, "whitespace-nowrap")}>{fmtDate(l.date)}</td>
                  <td className={td}>{l.category}</td>
                  <td className={num}>{fmtMoney(l.amount)}</td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      </div>

      <Card title={`Machine · ${fmtMoney(s.machine.total)} · ${hours(s.machine.hours)}`} className="mb-4 mt-4">
        {s.machine.operations.length === 0 && s.machine.jobcardLogs.length === 0 ? (
          <Empty>No machine time logged on the project&apos;s jobcards yet.</Empty>
        ) : (
          <>
            {s.machine.operations.length > 0 && (
              <Table
                head={[
                  { label: "Jobcard" }, { label: "Operation" }, { label: "Machine / work centre" }, { label: "Estimate", right: true },
                  { label: "Logged", right: true }, { label: "Entries", right: true }, { label: "Counted from" }, { label: "Hours", right: true },
                  { label: "Rate" }, { label: "Cost", right: true },
                ]}
              >
                {s.machine.operations.map((o) => (
                  <tr key={o.operationId}>
                    <td className={td}><Doc role={role} open={openHrefs} href={jobcardHref(o.jobcardId)}>{o.jobcardNo}</Doc></td>
                    <td className={td}><span className="text-slate-500">{o.sequence}</span> {o.processName}</td>
                    <td className={td}>{[o.machine, o.workCenter].filter(Boolean).join(" · ") || "-"}</td>
                    <td className={num}>{o.estimatedHours === null ? "-" : hours(o.estimatedHours)}</td>
                    <td className={cn(num, o.source !== "LOG" && "text-slate-400")}>{hours(o.logHours)}</td>
                    <td className={cn(num, o.source !== "ENTRY" && "text-slate-400")}>{hours(o.entryHours)}</td>
                    <td className={td}><Badge status={o.source === "LOG" ? "ACTIVE" : o.source === "ENTRY" ? "PLANNING" : "DRAFT"} label={HOURS_SOURCE_LABELS[o.source]} /></td>
                    <td className={num}>{hours(o.hours)}</td>
                    <td className={cn(td, "text-xs")}>
                      {rateText(o.lines)}
                      {o.uncostedHours > 0 && <div className="text-amber-700">{hours(o.uncostedHours)} without a rate</div>}
                    </td>
                    <td className={num}>{fmtMoney(o.cost)}</td>
                  </tr>
                ))}
              </Table>
            )}
            {s.machine.jobcardLogs.length > 0 && (
              <div className="mt-4">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Machine logs without an operation</p>
                <Table head={[{ label: "Jobcard" }, { label: "Date" }, { label: "Machine" }, { label: "Hours", right: true }, { label: "Rate" }, { label: "Cost", right: true }]}>
                  {s.machine.jobcardLogs.map((l) => (
                    <tr key={l.id}>
                      <td className={td}><Doc role={role} open={openHrefs} href={jobcardHref(l.jobcardId)}>{l.jobcardNo}</Doc></td>
                      <td className={cn(td, "whitespace-nowrap")}>{fmtDate(l.date)}</td>
                      <td className={td}>{l.machine ?? "-"}</td>
                      <td className={num}>{hours(l.hours)}</td>
                      <td className={cn(td, "text-xs")}>{l.rateSource === "NONE" ? "No rate" : `${MACHINE_RATE_SOURCE_LABELS[l.rateSource]} ${fmtMoney(l.rate)}/h`}</td>
                      <td className={num}>{fmtMoney(l.cost)}</td>
                    </tr>
                  ))}
                </Table>
              </div>
            )}
          </>
        )}
        <Note>
          Each operation is counted once: from its machine-log run time when it has any, else from its operation entries. Rate: the machine hour rate,
          else the work centre cost per hour.{s.machine.uncostedHours > 0 ? ` ${hours(s.machine.uncostedHours)} carry no rate.` : ""}
        </Note>
      </Card>

      <Card title={`Subcontract / jobwork · ${fmtMoney(s.subcontract.total)}`} className="mb-4">
        {s.subcontract.lines.length === 0 ? (
          <Empty>No non-stock or jobwork bill and no unbilled jobwork receipt for this project.</Empty>
        ) : (
          <Table
            head={[{ label: "Type" }, { label: "Document" }, { label: "Date" }, { label: "Vendor" }, { label: "Work order" }, { label: "Netted", right: true }, { label: "Amount", right: true }]}
            foot={
              <>
                <tr><td className={td} colSpan={6}>Billed (after returns and supplier notes)</td><td className={num}>{fmtMoney(s.subcontract.billed)}</td></tr>
                {s.subcontract.accrued > 0 && <tr><td className={td} colSpan={6}>Received, not billed yet (accrued at the GRN rate)</td><td className={num}>{fmtMoney(s.subcontract.accrued)}</td></tr>}
                <tr><td className={cn(td, "font-semibold")} colSpan={6}>Total subcontract</td><td className={cn(num, "font-semibold")}>{fmtMoney(s.subcontract.total)}</td></tr>
              </>
            }
          >
            {s.subcontract.lines.map((l, i) => (
              <tr key={`${l.kind}-${l.id}-${i}`}>
                <td className={td}><Badge status={l.kind === "ACCRUED" ? "PENDING_APPROVAL" : "ISSUED"} label={SUBCONTRACT_KIND_LABELS[l.kind]} /></td>
                <td className={td}>
                  <Doc role={role} open={openHrefs} href={l.href}>{l.docNo}</Doc>
                  {l.description && <div className="text-[11px] text-slate-500">{l.description}</div>}
                </td>
                <td className={cn(td, "whitespace-nowrap")}>{fmtDate(l.date)}</td>
                <td className={td}>{l.party}</td>
                <td className={td}>{l.vendorWorkOrderNo ?? "-"}</td>
                <td className={num}>{l.adjustments > 0 ? `− ${fmtMoney(l.adjustments)}` : "-"}</td>
                <td className={num}>{fmtMoney(l.amount)}</td>
              </tr>
            ))}
          </Table>
        )}
        {s.subcontract.excluded.length > 0 && (
          <div className="mt-4">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Bills booked to the project but not counted here</p>
            <Table head={[{ label: "Bill" }, { label: "Date" }, { label: "Vendor" }, { label: "Why" }, { label: "Amount", right: true }]}>
              {s.subcontract.excluded.map((b, i) => (
                <tr key={`${b.id}-${i}`} className="text-slate-500">
                  <td className={td}><Doc role={role} open={openHrefs} href={vendorBillHref(b.id)}>{b.number}</Doc></td>
                  <td className={cn(td, "whitespace-nowrap")}>{fmtDate(b.date)}</td>
                  <td className={td}>{b.party}</td>
                  <td className={cn(td, "text-xs")}>{b.reason}</td>
                  <td className={num}>{fmtMoney(b.amount)}</td>
                </tr>
              ))}
            </Table>
          </div>
        )}
      </Card>

      <Card title={`Overhead · ${fmtMoney(s.overhead.total)}`} className="cost-sheet-keep mb-4">
        <p className="text-sm text-slate-700">
          {s.overhead.pct > 0
            ? <>{s.overhead.pct}% × (labour {fmtMoney(s.heads.labour)} + machine {fmtMoney(s.heads.machine)} = {fmtMoney(s.overhead.base)}) = <span className="font-semibold">{fmtMoney(s.overhead.total)}</span></>
            : "No overhead rate is set for the company, so no overhead is absorbed."}
        </p>
        {canSettings && (
          <Note>
            The overhead rate is set in <Link href="/settings/workflow" className="text-indigo-700 hover:underline print:no-underline">Workflow controls</Link> (Projects).
          </Note>
        )}
      </Card>

      <h2 className="mb-3 mt-6 text-sm font-semibold uppercase tracking-wide text-slate-500">Material control</h2>

      <Card title={`Standard vs actual material · variance ${fmtMoney(s.standardVsActual.variance)}`} className="mb-4">
        {s.standardVsActual.rows.length === 0 ? (
          <Empty>No jobcard of this project has a BOM or produced quantity yet.</Empty>
        ) : (
          <Table
            head={[
              { label: "Jobcard" }, { label: "Item" }, { label: "BOM" }, { label: "Standard / unit", right: true }, { label: "Produced", right: true },
              { label: "Standard", right: true }, { label: "Actual", right: true }, { label: "Variance", right: true }, { label: "%", right: true },
            ]}
            foot={
              <tr>
                <td className={td} colSpan={5}>Total</td>
                <td className={num}>{fmtMoney(s.standardVsActual.standard)}</td>
                <td className={num}>{fmtMoney(s.standardVsActual.actual)}</td>
                <td className={cn(num, s.standardVsActual.variance > 0 && "text-rose-700")}>{fmtMoney(s.standardVsActual.variance)}</td>
                <td className={num} />
              </tr>
            }
          >
            {s.standardVsActual.rows.map((r) => (
              <tr key={r.jobcardId}>
                <td className={td}><Doc role={role} open={openHrefs} href={jobcardHref(r.jobcardId)}>{r.jobcardNo}</Doc></td>
                <td className={td}>{r.item}</td>
                <td className={td}>
                  {r.bomId ? <Doc role={role} open={openHrefs} href={bomHref(r.bomId)}>{r.bomCode ?? `BOM ${r.bomId}`}</Doc> : <span className="text-slate-400">No BOM</span>}
                  {r.costBasis !== "NONE" && <div className="text-[11px] text-slate-500">{r.costBasis === "FROZEN" ? "cost frozen at approval" : "live roll-up"}</div>}
                </td>
                <td className={num}>{fmtMoney(r.standardPerUnit)}</td>
                <td className={num}>{fmtQty(r.produced)}</td>
                <td className={num}>{fmtMoney(r.standard)}</td>
                <td className={num}>{fmtMoney(r.actual)}</td>
                <td className={cn(num, r.variance > 0.005 && "text-rose-700", r.variance < -0.005 && "text-emerald-700")}>{fmtMoney(r.variance)}</td>
                <td className={num}>{pct(r.variancePct)}</td>
              </tr>
            ))}
          </Table>
        )}
        <Note>Standard = BOM standard cost per unit × good quantity produced (rework output is not counted again). A positive variance means more material was used than the standard.</Note>
      </Card>

      <Card title={`Open material shortages · ${fmtMoney(s.mrShortages.value)}`} className="mb-4">
        {s.mrShortages.lines.length === 0 ? (
          <Empty>No open material requirement of this project is short.</Empty>
        ) : (
          <Table
            head={[
              { label: "Requirement" }, { label: "Jobcard" }, { label: "Item" }, { label: "Required", right: true }, { label: "Reserved", right: true },
              { label: "Issued", right: true }, { label: "Short", right: true }, { label: "Est. value", right: true }, { label: "Indent" },
            ]}
          >
            {s.mrShortages.lines.map((l, i) => (
              <tr key={`${l.requirementId}-${l.itemId}-${i}`}>
                <td className={td}><Doc role={role} open={openHrefs} href={requirementHref(l.requirementId)}>{l.requirementNo}</Doc></td>
                <td className={td}>{l.jobcardNo ?? "-"}</td>
                <td className={td}><span className="font-medium text-slate-800">{l.itemCode}</span> <span className="text-slate-500">{l.itemName}</span></td>
                <td className={num}>{fmtQty(l.requiredQty)}</td>
                <td className={num}>{fmtQty(l.reservedQty)}</td>
                <td className={num}>{fmtQty(l.issuedQty)}</td>
                <td className={cn(num, "font-semibold text-rose-700")}>{fmtQty(l.shortQty)} {l.uom ?? ""}</td>
                <td className={num}>{fmtMoney(l.value)}</td>
                <td className={td}>
                  {l.indentId && l.indentNo ? <><Doc role={role} open={openHrefs} href={indentHref(l.indentId)}>{l.indentNo}</Doc> {l.indentStatus && <Badge status={l.indentStatus} />}</> : <span className="text-slate-400">Not raised</span>}
                </td>
              </tr>
            ))}
          </Table>
        )}
        <Note>Shortage value is an estimate at the item rate; it is not cost until the material is issued.</Note>
      </Card>
    </div>
  );
}
