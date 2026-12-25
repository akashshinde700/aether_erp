import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { todayISO } from "@/lib/format";
import { PageHeader } from "@/components/ui";
import { dayToDate, storedDay } from "@/lib/oee";
import { ShopFloorTabs } from "@/components/oee/bits";
import { ShiftsManager, type ShiftRow } from "@/components/oee/ShiftsManager";
import { HolidaysManager } from "@/components/oee/HolidaysManager";

export const dynamic = "force-dynamic";

export default async function ShiftsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("oee");
  const sp = await searchParams;
  const tab = sp.tab === "holidays" ? "holidays" : "shifts";
  const canWrite = can(user.role, "oee", "write");
  const thisYear = Number(todayISO().slice(0, 4));
  const askedYear = Number(typeof sp.year === "string" ? sp.year : NaN);
  const year = Number.isInteger(askedYear) && askedYear >= 2000 && askedYear <= 2100 ? askedYear : thisYear;

  const tabLink = (key: string, label: string, count: number) => (
    <Link href={key === "holidays" ? `/shifts?tab=holidays&year=${year}` : "/shifts"} aria-current={tab === key ? "page" : undefined}
      className={`rounded-md px-3 py-1.5 text-sm font-medium ${tab === key ? "bg-indigo-50 text-indigo-700 ring-1 ring-inset ring-indigo-200" : "text-slate-600 hover:bg-slate-100"}`}>
      {label} <span className="ml-1 text-xs tabular-nums text-slate-400">{count}</span>
    </Link>
  );

  const [shifts, workCenters, holidays, shiftCount, holidayCount] = await Promise.all([
    tab === "shifts"
      ? prisma.shift.findMany({
        orderBy: [{ isActive: "desc" }, { startTime: "asc" }, { code: "asc" }],
        include: { workCenter: { select: { code: true, name: true } }, _count: { select: { machineLogs: true } } },
      })
      : Promise.resolve([]),
    tab === "shifts" ? prisma.workCenter.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }) : Promise.resolve([]),
    tab === "holidays"
      ? prisma.holiday.findMany({ where: { date: { gte: dayToDate(`${year}-01-01`), lt: dayToDate(`${year + 1}-01-01`) } }, orderBy: { date: "asc" } })
      : Promise.resolve([]),
    prisma.shift.count({ where: { isActive: true } }),
    prisma.holiday.count({ where: { date: { gte: dayToDate(`${year}-01-01`), lt: dayToDate(`${year + 1}-01-01`) } } }),
  ]);

  const shiftRows: ShiftRow[] = shifts.map((s) => ({
    id: s.id, code: s.code, name: s.name, startTime: s.startTime, endTime: s.endTime, breakMinutes: s.breakMinutes, daysMask: s.daysMask,
    workCenterId: s.workCenterId, workCenterLabel: s.workCenter ? `${s.workCenter.code} · ${s.workCenter.name}` : null,
    isActive: s.isActive, logCount: s._count.machineLogs,
  }));

  return (
    <div>
      <PageHeader title="Shifts & holidays"
        subtitle="The working calendar behind planned production time: shift timings, breaks, working days and plant holidays" />
      <ShopFloorTabs active="shifts" role={user.role} />
      <div className="mb-4 flex gap-1">
        {tabLink("shifts", "Shifts", shiftCount)}
        {tabLink("holidays", `Holidays ${year}`, holidayCount)}
      </div>
      {tab === "shifts" ? (
        <div className="space-y-4">
          <ShiftsManager shifts={shiftRows} workCenters={workCenters} canWrite={canWrite} />
          <p className="text-xs text-slate-500">
            Planned production time of a shift = shift length − break − planned stops (maintenance). A shift whose end time is
            before its start runs past midnight and belongs to the day it starts. A shift without a work centre applies to every
            machine; active shifts that share machines may not overlap.
          </p>
        </div>
      ) : (
        <HolidaysManager year={year} canWrite={canWrite}
          holidays={holidays.map((h) => ({ id: h.id, date: storedDay(h.date), name: h.name }))} />
      )}
    </div>
  );
}
