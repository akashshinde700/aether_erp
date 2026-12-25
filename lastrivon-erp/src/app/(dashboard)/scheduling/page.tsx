import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { fmtDate, fmtQty, todayISO } from "@/lib/format";
import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import Link from "next/link";
import { CalendarClock, AlertTriangle, Factory, type LucideIcon } from "lucide-react";

export const dynamic = "force-dynamic";

/** Shop-floor scheduling: a two-week board of scoped jobcards by start/end dates. */
export default async function SchedulingPage() {
  const user = await requirePageAccess("scheduling");
  const jcScope = await jobcardWhereForUser(user);
  const canReadProduction = can(user.role, "production", "read");
  const isRowScoped = user.role === "OPERATOR" || user.role === "PROJECT_ENGINEER" || user.role === "DEPARTMENT_HEAD";
  const [jobcards, batches] = await Promise.all([
    prisma.jobcard.findMany({
      where: { AND: [jcScope, { status: { in: ["DRAFT", "IN_PROGRESS"] } }] },
      include: { party: { select: { name: true } }, assignedOperator: { select: { name: true } } },
      orderBy: { startDate: "asc" },
    }),
    canReadProduction
      ? prisma.productionBatch.findMany({
          where: {
            status: { in: ["PLANNED", "IN_PROGRESS"] },
            ...(isRowScoped ? { jobcard: { is: jcScope } } : {}),
          },
          include: { item: { select: { code: true, name: true } }, jobcard: { select: { number: true } } },
          orderBy: { date: "asc" },
        })
      : Promise.resolve([]),
  ]);

  // 14-day board from today
  // Stored dates are UTC midnight of the calendar day, so "today" must be too (IST calendar day).
  const today = new Date(`${todayISO()}T00:00:00.000Z`);
  const days = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(today); d.setUTCDate(today.getUTCDate() + i);
    return d;
  });
  const dayKey = (d: Date) => d.toISOString().slice(0, 10);
  const startOf = (d: Date | null) => (d ? Math.max(0, Math.ceil((new Date(d).setUTCHours(0, 0, 0, 0) - today.getTime()) / 86400000)) : null);

  const withDates = jobcards.filter((j) => j.startDate);
  const scheduled = withDates.filter((j) => {
    const s = startOf(j.startDate); const e = startOf(j.endDate);
    return s !== null && s < 14 && (e === null || e >= 0 || true) && (j.endDate ? startOf(j.endDate)! >= 0 : true);
  }).filter((j) => startOf(j.startDate)! < 14);

  const unscheduled = jobcards.filter((j) => !j.startDate);
  const overdue = jobcards.filter((j) => j.endDate && new Date(j.endDate) < today);

  // machine load for batches this week (qty by machine)
  const machineLoad = new Map<string, { planned: number; batches: number }>();
  for (const b of batches) {
    const key = b.machineName ?? "Unassigned machine";
    const t = machineLoad.get(key) ?? { planned: 0, batches: 0 };
    t.planned += Number(b.qtyPlanned);
    t.batches += 1;
    machineLoad.set(key, t);
  }
  const maxPlanned = Math.max(...[...machineLoad.values()].map((m) => m.planned), 1);
  const todayKey = dayKey(today);
  const todayBatches = batches.filter((b) => b.date.toISOString().slice(0, 10) === todayKey);
  // the open queue: today first, then upcoming, then overdue/unstarted planned
  const others = batches
    .filter((b) => b.date.toISOString().slice(0, 10) !== todayKey)
    .sort((a, b) => a.date.getTime() - b.date.getTime())
    .slice(0, 10);

  return (
    <div className="space-y-5">
      <PageHeader title="Scheduling" subtitle="Two-week jobcard board · today's batches · machine load (planned batches)" />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Stat icon={CalendarClock} label="Scheduled jobcards (2 weeks)" value={scheduled.length} />
        <Stat icon={Factory} label="Open production batches" value={batches.length} tone="amber" />
        <Stat icon={AlertTriangle} label="Overdue jobcards" value={overdue.length} tone="rose" />
      </div>

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Jobcard board — next 14 days</div>
        <div className="min-w-[900px] p-4">
          <div className="mb-2 grid grid-cols-14 gap-1">
            {days.map((d, i) => (
              <div key={i} className={`rounded px-1 py-1 text-center text-[10px] ${i === 0 ? "bg-indigo-50 font-bold text-indigo-700" : "text-slate-400"}`}>
                {d.toLocaleDateString("en-IN", { weekday: "short", timeZone: "UTC" })}
                <div className={i === 0 ? "text-indigo-600" : "text-slate-500"}>{d.getUTCDate()}/{d.getUTCMonth() + 1}</div>
              </div>
            ))}
          </div>
          <div className="space-y-1.5">
            {scheduled.length === 0 && <p className="px-2 py-6 text-sm text-slate-400">No jobcards with a start date in the next two weeks.</p>}
            {scheduled.map((j) => {
              const s = startOf(j.startDate)!;
              const e = j.endDate ? Math.min(13, Math.max(s, startOf(j.endDate)!)) : Math.min(13, s + 2);
              const span = e - s + 1;
              const overdueJ = j.endDate && new Date(j.endDate) < today;
              return (
                <div key={j.id} className="flex items-center gap-2">
                  <Link href={`/jobcards/${j.id}`} className="w-56 shrink-0 truncate text-xs font-medium text-indigo-700 hover:underline">
                    {j.number} · {j.itemDescription}
                  </Link>
                  <div className="grid flex-1 grid-cols-14 gap-1">
                    <div className="relative" style={{ gridColumn: `${s + 1} / span ${span}` }}>
                      <div className={`truncate rounded-md px-2 py-1.5 text-[11px] font-medium text-white ${overdueJ ? "bg-rose-500" : j.status === "IN_PROGRESS" ? "bg-indigo-600" : "bg-slate-400"}`}
                        title={`${j.number} · ${j.itemDescription} · ${j.assignedOperator?.name ?? "unassigned"}`}>
                        {j.number} · {j.party?.name ?? "internal"} · {fmtQty(Number(j.qtyOrdered))} pcs
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Batches — open queue (today highlighted)</div>
          <div className="divide-y divide-slate-50">
            {batches.length === 0 && <p className="px-4 py-6 text-sm text-slate-400">No planned batches.</p>}
            {todayBatches.map((b) => (
              <BatchRow key={`t${b.id}`} b={b} today />
            ))}
            {others.map((b) => (
              <BatchRow key={b.id} b={b} />
            ))}
          </div>
        </div>

        <div className="space-y-5">
          <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <div className="mb-3 text-sm font-semibold text-slate-800">Machine load (planned qty)</div>
            <div className="space-y-2.5">
              {machineLoad.size === 0 && <p className="text-xs text-slate-400">No planned batches.</p>}
              {[...machineLoad.entries()].map(([machine, m]) => (
                <div key={machine} className="flex items-center gap-3 text-xs">
                  <span className="w-36 truncate text-slate-600">{machine}</span>
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100">
                    <div className="h-full rounded-full bg-indigo-500" style={{ width: `${Math.round((m.planned / maxPlanned) * 100)}%` }} />
                  </div>
                  <span className="tabular-nums text-slate-400">{fmtQty(m.planned)} pcs / {m.batches} batch{m.batches > 1 ? "es" : ""}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <div className="mb-2 text-sm font-semibold text-slate-800">Awaiting schedule</div>
            <div className="space-y-1.5">
              {unscheduled.length === 0 && <p className="text-xs text-slate-400">Every open jobcard has a start date.</p>}
              {unscheduled.map((j) => (
                <Link key={j.id} href={`/jobcards/${j.id}`} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-slate-50">
                  <span className="font-medium text-indigo-700">{j.number}</span>
                  <span className="truncate text-slate-500">{j.itemDescription}</span>
                  <Badge status={j.status} />
                </Link>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

type BatchSummary = {
  id: number;
  date: Date;
  number: string;
  status: string;
  qtyPlanned: unknown;
  machineName: string | null;
  item: { code: string; name: string };
  jobcard: { number: string } | null;
};

function BatchRow({ b, today }: { b: BatchSummary; today?: boolean }) {
  return (
    <Link href={`/production/${b.id}`} className={`flex items-center gap-3 px-4 py-3 text-xs hover:bg-slate-50 ${today ? "bg-indigo-50/40" : ""}`}>
      <span className="w-24 shrink-0 text-slate-500">{fmtDate(b.date)}</span>
      <span className="w-28 shrink-0 font-medium text-indigo-700">{b.number}</span>
      <span className="flex-1 truncate text-slate-600">{b.item.code} · {b.item.name}{b.jobcard ? ` · ${b.jobcard.number}` : ""}</span>
      <Badge status={b.status} />
      <span className="tabular-nums text-slate-400">{fmtQty(Number(b.qtyPlanned))}</span>
      <span className="w-24 truncate text-slate-400">{b.machineName ?? "-"}</span>
    </Link>
  );
}

function Stat({ icon: Icon, label, value, tone = "indigo" }: { icon: LucideIcon; label: string; value: number; tone?: string }) {
  const tones: Record<string, string> = {
    indigo: "bg-indigo-50 text-indigo-700", amber: "bg-amber-50 text-amber-700", rose: "bg-rose-50 text-rose-700",
  };
  return (
    <div className="flex items-center gap-4 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <div className={`flex h-11 w-11 items-center justify-center rounded-lg ${tones[tone]}`}><Icon className="h-5 w-5" /></div>
      <div>
        <div className="text-2xl font-bold tabular-nums text-slate-900">{value}</div>
        <div className="text-xs text-slate-500">{label}</div>
      </div>
    </div>
  );
}
