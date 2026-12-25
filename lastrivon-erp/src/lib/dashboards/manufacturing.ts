import type {
  AssignmentStatus, JobcardStatus, OperationTaskStatus, Prisma, VendorWorkOrderStatus,
} from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { assignmentWhereForUser, jobcardWhereForUser, productionBatchWhereForUser } from "@/lib/scoping";
import { qualityWhereForUser } from "@/server/api/qualitySource";
import { vendorRejectionWhereForUser, vendorWorkOrderWhereForUser } from "@/server/api/vendorFlow";
import { num, r3 } from "./common";
import { dayOffset, istMonthKey, lastMonths, sumByMonth, windowQueryStart } from "./period";

export const JOBCARD_STATUS_ORDER = [
  { key: "DRAFT", label: "Draft", color: "bg-slate-400" },
  { key: "IN_PROGRESS", label: "In progress", color: "bg-sky-500" },
  { key: "ON_HOLD", label: "On hold", color: "bg-amber-400" },
  { key: "COMPLETED", label: "Completed", color: "bg-emerald-600" },
  { key: "CANCELLED", label: "Cancelled", color: "bg-rose-500" },
];

export const WORK_STATUS_ORDER = [
  { key: "NOT_STARTED", label: "Not started", color: "bg-slate-400" },
  { key: "IN_PROGRESS", label: "In progress", color: "bg-sky-500" },
  { key: "TESTING", label: "Testing", color: "bg-violet-500" },
  { key: "COMPLETED", label: "Work completed", color: "bg-emerald-600" },
];

export const QC_SOURCE_LABEL: Record<string, string> = { GRN: "Incoming (GRN)", JOBCARD: "Jobcard", PRODUCTION: "Production batch" };

const OPEN_JC: JobcardStatus[] = ["DRAFT", "IN_PROGRESS", "ON_HOLD"];
const OPEN_ASG: AssignmentStatus[] = ["ASSIGNED", "IN_PROGRESS", "SUBMITTED", "REOPENED"];
const ACTIVE_ASG: AssignmentStatus[] = ["ASSIGNED", "IN_PROGRESS", "REOPENED"];
const OPEN_TASK: OperationTaskStatus[] = ["NOT_STARTED", "IN_PROGRESS", "SUBMITTED", "REOPENED"];
const VWO_OUT: VendorWorkOrderStatus[] = ["ISSUED", "IN_PROGRESS", "SUBMITTED"];

const jcListSelect = {
  id: true, number: true, itemDescription: true, status: true, workStatus: true, priority: true,
  endDate: true, qtyOrdered: true, qtyProduced: true, party: { select: { name: true } },
} satisfies Prisma.JobcardSelect;

/**
 * Manufacturing dashboard data. Every query is row-scoped with the same helpers the list
 * pages use (jobcards, batches, assignments, QC, vendor work orders / rejections), so a
 * Project Engineer or Department Head sees only their own projects.
 */
export async function loadManufacturingDashboard(user: SessionUser, now: Date = new Date()) {
  const r = (m: string) => can(user.role, m, "read");
  const today = dayOffset(0, now);
  const in14 = dayOffset(14, now);
  const ago30 = dayOffset(-30, now);
  const ago90 = dayOffset(-90, now);
  const months = lastMonths(12, now);
  const since = windowQueryStart(months);
  const thisMonth = months[months.length - 1].key;
  const prevMonth = months[months.length - 2].key;

  const none = { id: -1 };
  const [jc, batch, asg, qc, vwo, rej] = await Promise.all([
    jobcardWhereForUser(user),
    productionBatchWhereForUser(user),
    assignmentWhereForUser(user),
    r("quality") ? qualityWhereForUser(user) : Promise.resolve<Prisma.QualityCheckWhereInput>(none),
    r("vendor-work-orders") ? vendorWorkOrderWhereForUser(user) : Promise.resolve<Prisma.VendorWorkOrderWhereInput>(none),
    r("vendor-rejections") ? vendorRejectionWhereForUser(user) : Promise.resolve<Prisma.VendorRejectionWhereInput>(none),
  ]);
  const openJc: Prisma.JobcardWhereInput = { AND: [jc, { status: { in: OPEN_JC } }] };

  const [
    byStatus, byWork, overdueCount, overdue, upcoming, completed, windowJc,
    batches, batchOpen, qcGroups, qcPending, qcFailed30, asgByDept, asgOverdue, asgReview,
    tasks, departments, vwoOut, vwoLate, vwoList, rejOpen, scrap,
  ] = await Promise.all([
    prisma.jobcard.groupBy({ by: ["status"], where: jc, _count: { _all: true } }),
    prisma.jobcard.groupBy({ by: ["workStatus"], where: openJc, _count: { _all: true } }),
    prisma.jobcard.count({ where: { AND: [openJc, { endDate: { lt: today } }] } }),
    prisma.jobcard.findMany({ where: { AND: [openJc, { endDate: { lt: today } }] }, orderBy: [{ endDate: "asc" }, { id: "asc" }], take: 6, select: jcListSelect }),
    prisma.jobcard.findMany({ where: { AND: [openJc, { endDate: { gte: today, lte: in14 } }] }, orderBy: [{ endDate: "asc" }, { id: "asc" }], take: 8, select: jcListSelect }),
    prisma.jobcard.findMany({
      where: { AND: [jc, { status: "COMPLETED" }] }, orderBy: [{ completedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }], take: 6,
      select: { ...jcListSelect, completedAt: true, qtyRejected: true },
    }),
    prisma.jobcard.findMany({
      where: {
        AND: [jc, {
          OR: [
            { date: { gte: since } }, { completedAt: { gte: since } },
            { status: "COMPLETED", completedAt: null, endDate: { gte: since } },
          ],
        }],
      },
      select: { date: true, status: true, completedAt: true, endDate: true },
    }),
    prisma.productionBatch.findMany({
      where: { AND: [batch, { status: "COMPLETED" }, { OR: [{ completedAt: { gte: since } }, { completedAt: null, date: { gte: since } }] }] },
      select: { date: true, completedAt: true, qtyProduced: true, qtyRejected: true },
    }),
    prisma.productionBatch.groupBy({ by: ["status"], where: { AND: [batch, { status: { in: ["PLANNED", "IN_PROGRESS"] } }] }, _count: { _all: true } }),
    prisma.qualityCheck.groupBy({ by: ["refType", "result"], where: { AND: [qc, { date: { gte: ago90 } }] }, _count: { _all: true } }),
    prisma.qualityCheck.count({ where: { AND: [qc, { result: "PENDING" }] } }),
    prisma.qualityCheck.count({ where: { AND: [qc, { result: "FAIL" }, { date: { gte: ago30 } }] } }),
    prisma.assignment.groupBy({ by: ["departmentId"], where: { AND: [asg, { status: { in: OPEN_ASG } }] }, _count: { _all: true } }),
    prisma.assignment.count({ where: { AND: [asg, { status: { in: ACTIVE_ASG } }, { dueDate: { lt: today } }] } }),
    prisma.assignment.count({ where: { AND: [asg, { status: "SUBMITTED" }] } }),
    prisma.jobcardOperationAssignee.findMany({
      where: { status: { in: OPEN_TASK }, operation: { jobcard: { is: openJc } } },
      select: { operation: { select: { departmentId: true } } },
    }),
    prisma.department.findMany({ select: { id: true, code: true, name: true } }),
    prisma.vendorWorkOrder.count({ where: { AND: [vwo, { status: { in: VWO_OUT } }] } }),
    prisma.vendorWorkOrder.count({ where: { AND: [vwo, { status: { in: VWO_OUT } }, { expectedReturnDate: { lt: today } }] } }),
    prisma.vendorWorkOrder.findMany({
      where: { AND: [vwo, { status: { in: VWO_OUT } }] },
      orderBy: [{ expectedReturnDate: { sort: "asc", nulls: "last" } }, { id: "asc" }], take: 6,
      select: { id: true, number: true, status: true, expectedReturnDate: true, party: { select: { name: true } }, jobcard: { select: { number: true } } },
    }),
    prisma.vendorRejection.findMany({ where: { AND: [rej, { status: { in: ["PENDING", "PARTIAL"] } }] }, select: { qty: true, qtyResolved: true } }),
    prisma.vendorRejectionDisposition.aggregate({
      where: { type: "SCRAP", createdAt: { gte: ago90 }, rejection: { is: rej } }, _sum: { qty: true }, _count: true,
    }),
  ]);

  // Production: completed batches bucketed by completion month (IST).
  const doneOn = (b: { completedAt: Date | null; date: Date }) => b.completedAt ?? b.date;
  const inMonth = (key: string) => batches.filter((b) => istMonthKey(doneOn(b)) === key);
  const sumQty = (rows: typeof batches, f: "qtyProduced" | "qtyRejected") => r3(rows.reduce((s, b) => s + num(b[f]), 0));
  const cur = inMonth(thisMonth);
  const prev = inMonth(prevMonth);
  const produced12 = sumQty(batches, "qtyProduced");
  const rejected12 = sumQty(batches, "qtyRejected");

  // QC over the last 90 days, overall and per source document.
  const qcBy = new Map<string, { pass: number; fail: number; pending: number }>();
  for (const g of qcGroups) {
    const t = qcBy.get(g.refType) ?? { pass: 0, fail: 0, pending: 0 };
    if (g.result === "PASS") t.pass += g._count._all;
    else if (g.result === "FAIL") t.fail += g._count._all;
    else t.pending += g._count._all;
    qcBy.set(g.refType, t);
  }
  const qcTotals = [...qcBy.values()].reduce((s, t) => ({ pass: s.pass + t.pass, fail: s.fail + t.fail, pending: s.pending + t.pending }), { pass: 0, fail: 0, pending: 0 });
  const qcSources = [...qcBy.entries()]
    .map(([key, t]) => ({ key, label: QC_SOURCE_LABEL[key] ?? key, ...t, decided: t.pass + t.fail }))
    .sort((a, b) => (b.pass + b.fail + b.pending) - (a.pass + a.fail + a.pending));

  // Department load: open drawing assignments + open operation tasks per department.
  const load = new Map<number | null, { drawings: number; tasks: number }>();
  for (const g of asgByDept) {
    const t = load.get(g.departmentId) ?? { drawings: 0, tasks: 0 };
    t.drawings += g._count._all;
    load.set(g.departmentId, t);
  }
  for (const t of tasks) {
    const key = t.operation.departmentId;
    const cur2 = load.get(key) ?? { drawings: 0, tasks: 0 };
    cur2.tasks += 1;
    load.set(key, cur2);
  }
  const deptName = new Map(departments.map((d) => [d.id, d]));
  const departmentLoad = [...load.entries()]
    .map(([id, t]) => ({ id, label: id === null ? "No department" : (deptName.get(id)?.name ?? `Department ${id}`), ...t, total: t.drawings + t.tasks }))
    .filter((d) => d.total > 0)
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label))
    .slice(0, 8);

  const statusCount = new Map<string, number>(byStatus.map((g) => [g.status, g._count._all]));
  const openCount = OPEN_JC.reduce((s, k) => s + (statusCount.get(k) ?? 0), 0);
  const batchCount = new Map<string, number>(batchOpen.map((g) => [g.status, g._count._all]));

  const opened = sumByMonth(months, windowJc, (j) => j.date, () => 1);
  // Older jobcards were closed without a completion stamp: fall back to the planned end date.
  const closed = sumByMonth(months, windowJc.filter((j) => j.status === "COMPLETED"), (j) => j.completedAt ?? j.endDate ?? j.date, () => 1);

  return {
    kpi: {
      openJobcards: openCount,
      inProgress: statusCount.get("IN_PROGRESS") ?? 0,
      onHold: statusCount.get("ON_HOLD") ?? 0,
      overdue: overdueCount,
      producedMonth: sumQty(cur, "qtyProduced"), producedPrev: sumQty(prev, "qtyProduced"), batchesMonth: cur.length,
      qcPassPct: qcTotals.pass + qcTotals.fail > 0 ? Math.round((qcTotals.pass / (qcTotals.pass + qcTotals.fail)) * 100) : null,
      qcDecided: qcTotals.pass + qcTotals.fail,
    },
    attention: {
      overdue: overdueCount,
      onHold: statusCount.get("ON_HOLD") ?? 0,
      qcPending, qcFailed30,
      asgOverdue, asgReview,
      vwoOut, vwoLate,
      rejPending: rejOpen.length,
      rejPendingQty: r3(rejOpen.reduce((s, x) => s + num(x.qty) - num(x.qtyResolved), 0)),
      batchesInProgress: batchCount.get("IN_PROGRESS") ?? 0,
      batchesPlanned: batchCount.get("PLANNED") ?? 0,
    },
    byStatus: JOBCARD_STATUS_ORDER.map((o) => ({ ...o, count: statusCount.get(o.key) ?? 0, href: `/jobcards?status=${o.key}` })),
    // Round 3 · B6: list links the dashboard tiles open (the jobcard list reads ?due= and ?status=).
    links: {
      overdue: "/jobcards?due=OVERDUE",
      dueSoon: "/jobcards?due=DUE_SOON",
      onHold: "/jobcards?status=ON_HOLD",
      inProgress: "/jobcards?status=IN_PROGRESS",
      open: "/jobcards?status=DRAFT",
      notReleased: "/jobcards?released=NOT_RELEASED",
    },
    byWork: WORK_STATUS_ORDER.map((o) => ({ ...o, count: byWork.find((g) => g.workStatus === o.key)?._count._all ?? 0 })),
    qc: { ...qcTotals, sources: qcSources },
    quality12: {
      produced: produced12, rejected: rejected12,
      rejectionPct: produced12 + rejected12 > 0 ? Math.round((rejected12 / (produced12 + rejected12)) * 1000) / 10 : null,
      producedMonth: sumQty(cur, "qtyProduced"), rejectedMonth: sumQty(cur, "qtyRejected"),
      scrapQty: r3(num(scrap._sum.qty)), scrapCount: scrap._count,
      vendorPending: rejOpen.length,
    },
    departmentLoad,
    trend: months.map((m, i) => ({ label: m.label, values: [opened[i], closed[i]] })),
    overdueList: overdue,
    upcoming,
    completed,
    vwoList,
  };
}
