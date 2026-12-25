import Link from "next/link";
import { Info } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { HttpError, posInt } from "@/lib/api";
import { DAY_HOURS_MAX, HOURS_MAX, HOURS_MIN, fmtHours } from "@/lib/pm";
import { PageHeader } from "@/components/ui";
import { TimesheetGrid } from "@/components/pm/TimesheetGrid";
import { ApprovalQueue } from "@/components/pm/ApprovalQueue";
import { approvalQueue, isApprover, loadWeek, timesheetOptions, timesheetUsers } from "@/server/api/pm";

export const dynamic = "force-dynamic";

/** Short stable fingerprint of the week's entries: the grid re-initialises when they change. */
function stamp(parts: string[]): string {
  let h = 5381;
  for (const ch of parts.join(",")) h = ((h << 5) + h + ch.charCodeAt(0)) | 0;
  return (h >>> 0).toString(36);
}

export default async function TimesheetsPage({ searchParams }: { searchParams: Promise<{ week?: string; userId?: string; tab?: string }> }) {
  const user = await requirePageAccess("timesheets");
  const sp = await searchParams;
  const approver = await isApprover(user);
  const tab = sp.tab === "approvals" && approver ? "approvals" : "week";
  const canWrite = can(user.role, "timesheets", "write");

  let requested = posInt(sp.userId);
  let week;
  try {
    week = await loadWeek(user, sp.week ?? null, requested);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    requested = null;
    week = await loadWeek(user, sp.week ?? null, null);
  }
  const [options, users, queue] = await Promise.all([
    tab === "week" ? timesheetOptions(user, week.user.id) : Promise.resolve([]),
    tab === "week" ? timesheetUsers(user) : Promise.resolve(null),
    approver ? approvalQueue(user) : Promise.resolve([]),
  ]);
  const pendingHours = queue.reduce((s, g) => s + g.hours, 0);
  const tabCls = (on: boolean) => `inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium ${on ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-700"}`;

  return (
    <div>
      <PageHeader title="Timesheets" subtitle="Hours worked on projects, booked per week and approved by the project manager. Approved hours cost the project." />
      <nav className="mb-4 flex gap-1 border-b border-slate-200" aria-label="Timesheet sections">
        <Link href={`/pm/timesheets${sp.week ? `?week=${sp.week}` : ""}`} className={tabCls(tab === "week")} aria-current={tab === "week" ? "page" : undefined}>My week</Link>
        {approver && (
          <Link href="/pm/timesheets?tab=approvals" className={tabCls(tab === "approvals")} aria-current={tab === "approvals" ? "page" : undefined}>
            Approvals
            {queue.length > 0 && <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">{queue.length} · {fmtHours(pendingHours)}</span>}
          </Link>
        )}
      </nav>

      {tab === "approvals" ? (
        <ApprovalQueue groups={queue} />
      ) : (
        <div className="space-y-4">
          <div className="flex items-start gap-3 rounded-xl bg-indigo-50/60 p-4 text-sm text-slate-600 ring-1 ring-indigo-100">
            <Info className="mt-0.5 h-5 w-5 shrink-0 text-indigo-600" aria-hidden="true" />
            <p>
              Book {HOURS_MIN}–{HOURS_MAX} hours per row and day, at most {DAY_HOURS_MAX} hours per day in total, on the open projects you are a member of.
              Future days are locked. Save as you go (Ctrl + S), then submit the week — submitted hours are locked until approved, rejected or recalled.
            </p>
          </div>
          {canWrite ? (
            <TimesheetGrid key={`${week.weekStart}-${week.user.id}-${stamp(week.entries.map((e) => `${e.id}:${e.hours}:${e.status}:${e.date}`))}`}
              week={week} projects={options} users={users} meId={user.id} />
          ) : (
            <p className="rounded-xl bg-white p-8 text-center text-sm text-slate-500 shadow-sm ring-1 ring-slate-200">Your role can view timesheets but not book hours.</p>
          )}
        </div>
      )}
    </div>
  );
}
