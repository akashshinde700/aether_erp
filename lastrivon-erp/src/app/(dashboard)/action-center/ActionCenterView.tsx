import Link from "next/link";
import type { ReactNode } from "react";
import {
  BellRing, CalendarClock, ChevronRight, CircleAlert, CircleCheckBig, HandCoins, Headset, IndianRupee, ListChecks, Lock,
  OctagonAlert, PackageX, ReceiptText, RotateCcw, ShieldCheck, ShoppingCart, TriangleAlert, Truck, UserCheck, UserX, Wallet, X,
} from "lucide-react";
import { fmtDate } from "@/lib/format";
import { cn } from "@/components/ui";
import { DashHeader, KpiCard, KpiGrid, Panel, fmtInr0, fmtInrCompact, type DashTone } from "@/components/dash";
import {
  ACTION_SECTIONS, ACTION_SEVERITIES, SEVERITY_LABELS,
  type ActionCenter, type ActionItem, type ActionSection, type ActionSectionKey, type ActionSeverity, type TopPartyList,
} from "@/lib/actionCenter";

const ic = "h-4 w-4";

const SEVERITY_STYLE: Record<ActionSeverity, { chip: string; dot: string; tone: DashTone; icon: ReactNode; hint: string }> = {
  CRITICAL: {
    chip: "bg-rose-50 text-rose-700 ring-rose-200", dot: "bg-rose-500", tone: "red",
    icon: <OctagonAlert className={ic} />, hint: "Act today: promises broken, money stuck, SLAs missed",
  },
  HIGH: {
    chip: "bg-orange-50 text-orange-700 ring-orange-200", dot: "bg-orange-500", tone: "orange",
    icon: <TriangleAlert className={ic} />, hint: "Unblock the flow: decisions, checks, shortages",
  },
  MEDIUM: {
    chip: "bg-amber-50 text-amber-800 ring-amber-200", dot: "bg-amber-400", tone: "amber",
    icon: <CircleAlert className={ic} />, hint: "Plan this week: follow-ups, reorders, billing",
  },
};

const SECTION_ICON: Record<ActionSectionKey, ReactNode> = {
  CRM_OVERDUE: <CalendarClock className={ic} />,
  RECEIVABLES_90: <IndianRupee className={ic} />,
  BOOKS_LOCK: <Lock className={ic} />,
  SERVICE_SLA: <Headset className={ic} />,
  CRM_UNASSIGNED: <UserX className={ic} />,
  QC_PENDING: <ShieldCheck className={ic} />,
  MR_SHORTAGES: <PackageX className={ic} />,
  APPROVALS: <UserCheck className={ic} />,
  EWAY_BILLS: <Truck className={ic} />,
  JOBWORK_OVERDUE: <RotateCcw className={ic} />,
  REORDER: <ShoppingCart className={ic} />,
  UNBILLED_DISPATCH: <ReceiptText className={ic} />,
};

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1";

/** ?severity= / ?section= link that keeps the other filter. */
function filterHref(severity: ActionSeverity | null, section: ActionSectionKey | null): string {
  const p = new URLSearchParams();
  if (severity) p.set("severity", severity.toLowerCase());
  if (section) p.set("section", ACTION_SECTIONS[section].slug);
  const qs = p.toString();
  return qs ? `/action-center?${qs}` : "/action-center";
}

function SeverityChip({ severity, count }: { severity: ActionSeverity; count?: number }) {
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset whitespace-nowrap", SEVERITY_STYLE[severity].chip)}>
      <span className={cn("h-1.5 w-1.5 rounded-full", SEVERITY_STYLE[severity].dot)} aria-hidden="true" />
      {SEVERITY_LABELS[severity]}{count !== undefined ? ` · ${count}` : ""}
    </span>
  );
}

/** Ages in the item's own words: days overdue / waiting, or the due date. */
function itemWhen(i: ActionItem): string | null {
  if (i.date && i.days !== null) return fmtDate(i.date);
  return null;
}

function ItemRow({ item }: { item: ActionItem }) {
  const when = itemWhen(item);
  return (
    <li>
      <Link href={item.href} className={cn("flex items-start gap-3 rounded-lg px-3 py-2.5 hover:bg-slate-50", focusRing)}>
        <span className={cn("mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg ring-1", SEVERITY_STYLE[item.severity].chip)} aria-hidden="true">
          {SECTION_ICON[item.section]}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-semibold text-slate-800 break-words">{item.title}</span>
            <span className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{ACTION_SECTIONS[item.section].label}</span>
          </span>
          <span className="mt-0.5 block text-xs text-slate-500 break-words">{item.detail}</span>
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1 text-right">
          {item.amount !== null ? <span className="text-xs font-semibold tabular-nums text-slate-800">{fmtInr0(item.amount)}</span> : null}
          {item.count > 1 ? <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-bold tabular-nums text-slate-700">{item.count}</span> : null}
          {when ? <span className="text-[11px] text-slate-400">{when}</span> : null}
          <SeverityChip severity={item.severity} />
        </span>
        <ChevronRight className="mt-2 h-4 w-4 shrink-0 text-slate-300" aria-hidden="true" />
      </Link>
    </li>
  );
}

function SectionRow({ section, active, severity }: { section: ActionSection; active: boolean; severity: ActionSeverity | null }) {
  const clear = section.count === 0 && !section.error;
  return (
    <li className={cn("rounded-lg px-3 py-2.5", active && "bg-indigo-50/60 ring-1 ring-indigo-200")}>
      <div className="flex items-start gap-3">
        <span className={cn("mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg ring-1",
          clear ? "bg-emerald-50 text-emerald-600 ring-emerald-200" : SEVERITY_STYLE[section.severity].chip)} aria-hidden="true">
          {SECTION_ICON[section.key]}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={filterHref(severity, active ? null : section.key)} className={cn("text-sm font-semibold text-slate-800 hover:text-indigo-700", focusRing)}
              aria-pressed={active} title={active ? "Show every area" : `Show only ${section.label.toLowerCase()}`}>
              {section.label}
            </Link>
            {clear
              ? <span className="text-[11px] font-medium text-emerald-600">All clear</span>
              // One chip per level: "Critical · 1  High · 2", not "Critical · 3" for a mixed area.
              : section.error ? null : ACTION_SEVERITIES.filter((s) => section.bySeverity[s] > 0).map((s) => <SeverityChip key={s} severity={s} count={section.bySeverity[s]} />)}
          </div>
          {section.error
            ? <p className="mt-0.5 text-xs text-rose-600" role="alert">{section.error}</p>
            : <p className="mt-0.5 text-xs text-slate-500">{section.description}{section.amount !== null && section.count ? ` · ${fmtInrCompact(section.amount)}` : ""}</p>}
        </div>
        <Link href={section.href} className={cn("shrink-0 text-xs font-semibold text-indigo-600 hover:text-indigo-800", focusRing)} aria-label={`Open ${section.label.toLowerCase()}`}>
          Open
        </Link>
      </div>
    </li>
  );
}

function TopPartiesPanel({ list, icon, tone, empty }: { list: TopPartyList; icon: ReactNode; tone: DashTone; empty: string }) {
  const sideWord = list.side === "CUSTOMER" ? "owe us" : "we owe";
  return (
    <Panel title={`${list.label} (top ${list.parties.length || 10})`} icon={icon} tone={tone} viewAllHref={list.href} bodyClassName="p-0">
      {list.error ? (
        <p className="px-4 py-6 text-sm text-rose-600" role="alert">{list.error}</p>
      ) : list.parties.length === 0 ? (
        <p className="px-4 py-6 text-sm text-slate-400">{empty}</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="relative min-w-full text-sm">
              <caption className="sr-only">{list.label}: parties ranked by overdue amount, then by balance</caption>
              <thead>
                <tr className="border-b border-slate-100 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th scope="col" className="px-4 py-2">Party</th>
                  <th scope="col" className="px-3 py-2 text-right">Outstanding</th>
                  <th scope="col" className="px-3 py-2 text-right">Overdue</th>
                  <th scope="col" className="px-3 py-2 text-right">Over 90 days</th>
                  <th scope="col" className="px-4 py-2 text-right">Oldest</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {list.parties.map((p) => (
                  <tr key={p.partyId} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2">
                      <Link href={p.href} className={cn("font-medium text-slate-800 hover:text-indigo-700 hover:underline", focusRing)}>{p.party}</Link>
                      <span className="block text-[11px] text-slate-400">{p.documents} open document{p.documents === 1 ? "" : "s"}</span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-800">{fmtInr0(p.outstanding)}</td>
                    <td className={cn("px-3 py-2 text-right tabular-nums", p.overdue > 0 ? "font-semibold text-orange-700" : "text-slate-400")}>{p.overdue > 0 ? fmtInr0(p.overdue) : "-"}</td>
                    <td className={cn("px-3 py-2 text-right tabular-nums", p.over90 > 0 ? "font-semibold text-rose-700" : "text-slate-400")}>{p.over90 > 0 ? fmtInr0(p.over90) : "-"}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-slate-600">{p.oldestDays > 0 ? `${p.oldestDays} d` : "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="border-t border-slate-100 px-4 py-2 text-xs text-slate-500">
            {list.partyCount} part{list.partyCount === 1 ? "y" : "ies"} {sideWord} {fmtInrCompact(list.outstanding)} · {fmtInrCompact(list.overdue)} overdue (as of {fmtDate(list.asOf)})
          </p>
        </>
      )}
    </Panel>
  );
}

/**
 * Action centre view: one prioritised list of what needs attention today (CRITICAL → HIGH → MEDIUM),
 * the areas it comes from, and the top receivables / payables. Pure rendering of actionCenter()
 * (the page loads it for the signed-in user); ?severity= and ?section= arrive already parsed.
 */
export function ActionCenterView({ ac, severity, sectionKey }: { ac: ActionCenter; severity: ActionSeverity | null; sectionKey: ActionSectionKey | null }) {
  const visibleSection = sectionKey && ac.sections.some((s) => s.key === sectionKey) ? sectionKey : null;

  const shown = ac.items.filter((i) => (!severity || i.severity === severity) && (!visibleSection || i.section === visibleSection));
  const groups = ACTION_SEVERITIES.map((sev) => ({ sev, items: shown.filter((i) => i.severity === sev) })).filter((g) => g.items.length);
  const truncated = ac.sections.filter((s) => s.truncated && (!visibleSection || s.key === visibleSection));
  const errors = ac.sections.filter((s) => s.error);
  const filtered = Boolean(severity || visibleSection);

  return (
    <div>
      <DashHeader title="Action centre" subtitle="Everything that needs attention today, most urgent first — only the areas your role can open" />

      {ac.sections.length === 0 && !ac.receivables && !ac.payables ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <CircleCheckBig className="mx-auto h-10 w-10 text-emerald-500" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-slate-800">Nothing to track for your role</h2>
          <p className="mt-1 text-sm text-slate-500">Your work items are on your home page.</p>
          <Link href="/home" className={cn("mt-4 inline-flex items-center gap-1 text-sm font-semibold text-indigo-600 hover:text-indigo-800", focusRing)}>
            Go to home <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </div>
      ) : (
        <>
          <KpiGrid cols={4}>
            {ACTION_SEVERITIES.map((sev) => (
              <KpiCard key={sev} label={SEVERITY_LABELS[sev]} value={ac.counts[sev]} tone={ac.counts[sev] ? SEVERITY_STYLE[sev].tone : "green"}
                icon={SEVERITY_STYLE[sev].icon} sub={SEVERITY_STYLE[sev].hint} href={filterHref(severity === sev ? null : sev, visibleSection)} />
            ))}
            <KpiCard label="Areas tracked" value={ac.sections.length} tone="blue" icon={<ListChecks className={ic} />}
              sub={`${ac.sections.filter((s) => s.count === 0 && !s.error).length} all clear`} href={filterHref(null, null)} />
          </KpiGrid>

          <nav className="mt-4 flex flex-wrap items-center gap-2" aria-label="Filter by severity">
            {[null, ...ACTION_SEVERITIES].map((sev) => {
              const active = severity === sev;
              const count = sev ? ac.counts[sev] : ac.total;
              return (
                <Link key={sev ?? "ALL"} href={filterHref(sev, visibleSection)} aria-current={active ? "page" : undefined}
                  className={cn("inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ring-1 ring-inset", focusRing,
                    active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-200 hover:bg-slate-50")}>
                  {sev ? <span className={cn("h-1.5 w-1.5 rounded-full", SEVERITY_STYLE[sev].dot)} aria-hidden="true" /> : null}
                  {sev ? SEVERITY_LABELS[sev] : "All"} <span className="tabular-nums opacity-80">{count}</span>
                </Link>
              );
            })}
            {visibleSection ? (
              <Link href={filterHref(severity, null)} className={cn("inline-flex items-center gap-1 rounded-full bg-indigo-50 px-3 py-1 text-xs font-semibold text-indigo-700 ring-1 ring-inset ring-indigo-200 hover:bg-indigo-100", focusRing)}>
                {ACTION_SECTIONS[visibleSection].label} <X className="h-3.5 w-3.5" aria-label="Clear the area filter" />
              </Link>
            ) : null}
          </nav>

          {errors.length ? (
            <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200" role="alert">
              {errors.map((s) => s.label).join(", ")} could not be loaded; the rest of the list is complete. Refresh to try again.
            </p>
          ) : null}

          <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Panel title={filtered ? "Filtered list" : "Priority list"} icon={<BellRing className="h-3.5 w-3.5" />} tone="red" className="xl:col-span-2" bodyClassName="p-2">
              {groups.length ? (
                <div className="space-y-3">
                  {groups.map((g) => (
                    <section key={g.sev} aria-label={`${SEVERITY_LABELS[g.sev]} items`}>
                      <h3 className="flex items-center gap-2 px-3 pt-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                        <SeverityChip severity={g.sev} count={g.items.length} />
                      </h3>
                      <ul className="mt-1 divide-y divide-slate-100">
                        {g.items.map((i) => <ItemRow key={i.key} item={i} />)}
                      </ul>
                    </section>
                  ))}
                  {truncated.length ? (
                    <p className="px-3 pb-2 text-xs text-slate-500">
                      Showing the first items of each area.{" "}
                      {truncated.map((s, k) => (
                        <span key={s.key}>
                          {k ? ", " : ""}
                          <Link href={s.href} className={cn("font-semibold text-indigo-600 hover:text-indigo-800", focusRing)}>all {s.count} {s.label.toLowerCase()}</Link>
                        </span>
                      ))}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="px-4 py-10 text-center">
                  <CircleCheckBig className="mx-auto h-9 w-9 text-emerald-500" aria-hidden="true" />
                  <p className="mt-2 text-sm font-semibold text-slate-800">{ac.total === 0 ? "All clear — nothing needs attention right now" : "Nothing at this level"}</p>
                  <p className="mt-1 text-xs text-slate-500">{ac.total === 0 ? `Checked ${ac.sections.length} area${ac.sections.length === 1 ? "" : "s"} for ${fmtDate(ac.asOf)}.` : "Other levels or areas still have items."}</p>
                  {filtered ? (
                    <Link href="/action-center" className={cn("mt-3 inline-flex items-center gap-1 text-sm font-semibold text-indigo-600 hover:text-indigo-800", focusRing)}>
                      Show everything <ChevronRight className="h-4 w-4" aria-hidden="true" />
                    </Link>
                  ) : null}
                </div>
              )}
            </Panel>

            <Panel title="By area" icon={<ListChecks className="h-3.5 w-3.5" />} tone="blue" bodyClassName="p-2">
              <ul className="space-y-1">
                {ac.sections.map((s) => <SectionRow key={s.key} section={s} active={visibleSection === s.key} severity={severity} />)}
              </ul>
            </Panel>
          </div>

          {ac.receivables || ac.payables ? (
            <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
              {ac.receivables ? <TopPartiesPanel list={ac.receivables} icon={<HandCoins className="h-3.5 w-3.5" />} tone="green" empty="No customer owes anything right now." /> : null}
              {ac.payables ? <TopPartiesPanel list={ac.payables} icon={<Wallet className="h-3.5 w-3.5" />} tone="orange" empty="No supplier is waiting for a payment." /> : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
