import Link from "next/link";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import type { SessionUser } from "@/lib/auth";
import { todayISO } from "@/lib/format";
import { LinkButton, PageHeader } from "@/components/ui";
import { addDays, addLog, dayToDate, emptyTotals, fmtDuration, fmtPct, oeeFactors } from "@/lib/oee";
import { machineLogInclude, machineLogView, machineLogWhereForUser } from "@/server/api/oee";
import { ShopFloorTabs } from "./bits";
import { ProductionLogList } from "./ProductionLogList";

const PERIODS = [7, 30, 90] as const;

/** Production log register (server component) shared by /downtime/logs and /oee/logs. */
export async function ProductionLogsView({ user, basePath, sp }: {
  user: SessionUser;
  basePath: string;
  sp: Record<string, string | string[] | undefined>;
}) {
  const days = PERIODS.find((d) => String(d) === sp.days) ?? 30;
  const today = todayISO();
  const from = addDays(today, -(days - 1));
  const machineId = Number(sp.machineId) || null;
  const rows = await prisma.machineLog.findMany({
    where: {
      AND: [
        { date: { gte: dayToDate(from), lte: dayToDate(today) }, ...(machineId ? { machineId } : {}) },
        await machineLogWhereForUser(user),
      ],
    },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take: 3000,
    include: machineLogInclude,
  });
  const views = rows.map(machineLogView);
  const totals = emptyTotals();
  for (const r of views) addLog(totals, r);
  const f = oeeFactors(totals);
  const canWrite = can(user.role, "downtime", "write");
  const machine = machineId ? views.find((v) => v.machineId === machineId)?.machine ?? null : null;
  const qs = (d: number) => `${basePath}?days=${d}${machineId ? `&machineId=${machineId}` : ""}`;

  return (
    <div>
      <PageHeader title="Production logs"
        subtitle="One line per machine per shift: planned and run minutes, ideal cycle time and good / rejected quantity. OEE is worked out from these."
        actions={canWrite ? <LinkButton href="/downtime/logs/new" label="Log production" /> : undefined} />
      <ShopFloorTabs active="logs" role={user.role} />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
          <span>{views.length} log(s){machine ? ` for ${machine.code}` : ""} · planned {fmtDuration(totals.plannedMinutes)} · run {fmtDuration(totals.runMinutes)}</span>
          <span className="text-slate-300">|</span>
          <span>A {fmtPct(f.availability)} · P {fmtPct(f.performance)} · Q {fmtPct(f.quality)} · <b className="text-slate-800">OEE {fmtPct(f.oee)}</b></span>
          {machine && <Link href={basePath} className="text-xs text-indigo-600 hover:underline">All machines</Link>}
        </div>
        <div className="flex gap-1" role="group" aria-label="Period">
          {PERIODS.map((d) => (
            <Link key={d} href={qs(d)} aria-current={d === days ? "page" : undefined}
              className={`rounded-full px-2.5 py-1 text-xs ${d === days ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}`}>{d} days</Link>
          ))}
        </div>
      </div>
      <ProductionLogList rows={views} emptyAction={canWrite ? { href: "/downtime/logs/new", label: "Log production" } : undefined} />
    </div>
  );
}
