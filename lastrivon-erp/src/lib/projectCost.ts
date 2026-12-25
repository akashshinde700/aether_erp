/**
 * Round 3 · C2 projectCosting: the cost-sheet heads, their labels and the pure arithmetic shared by
 * the API (src/server/api/projectCost.ts), the /project-costing pages and the tests. Client-safe
 * (no Prisma client, no server imports: type-only imports and lib/permissions only).
 *
 * A project's cost sheet:
 *   material     round-2 projectCosts (stock issued to the project's jobcards at the item rate)
 *   labour       round-2 projectCosts (approved timesheet hours × the booked cost rate)
 *   machine      per operation: MachineLog runMinutes / 60 when it has logs with run time, else the
 *                sum of its JobcardOperationEntry hours (never both), × the hour rate of the machine
 *                that ran, else the work centre's cost per hour
 *   subcontract  non-stock (direct) and jobwork vendor bills booked to the project, the bills of the
 *                vendor work orders of its jobcards, and jobwork received but not billed yet (accrued
 *                at the GRN rate). Stock purchase bills are not cost here: that material is counted
 *                when it is issued to a jobcard.
 *   other        round-2 projectCosts (expenses booked to the project, before input GST)
 *   overhead     (labour + machine) × Company.overheadPct / 100
 * A purchase return reduces only the bill piece it returns (by GRN line); supplier notes are shared
 * pro rata over the bill.
 * Open purchase-order and vendor work-order value is a commitment, shown apart from cost: POs booked
 * to the project or feeding its work orders, and the lines of untagged POs that order its indents;
 * a work order's rejected pieces are not open on it (a rework order commits them once).
 * Revenue: taxable value of the issued invoices of the project's sales order and jobcards (including
 * invoices without the order link that bill the order's delivery / dispatch challans), less
 * processed sales returns and posted credit notes against those invoices, plus posted debit notes.
 */
import type { Prisma } from "@prisma/client";
import type { SessionUser } from "./auth";
import type { BaselineBudget } from "./pm";
import { can } from "./permissions";

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const round3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

/* ───────── access ───────── */

/**
 * Projects the caller may cost: everything for Admin / Manager; a Project Engineer's own projects.
 * Here (not in server/api/projectCost.ts, which re-exports it) so the pm API can decide the
 * project page's costing link without importing the costing API, which imports the pm API.
 */
export function costingScope(user: Pick<SessionUser, "id" | "role">): Prisma.ProjectWhereInput {
  if (user.role === "ADMIN" || user.role === "MANAGER") return {};
  if (user.role === "PROJECT_ENGINEER" && can(user.role, "project-costing", "read")) {
    return { OR: [{ managerId: user.id }, { createdById: user.id }, { members: { some: { userId: user.id } } }] };
  }
  return { id: -1 };
}

/* ───────── heads ───────── */

export const COST_HEADS = ["material", "labour", "machine", "subcontract", "other", "overhead"] as const;
export type CostHead = (typeof COST_HEADS)[number];
export type HeadAmounts = Record<CostHead, number>;

export const COST_HEAD_LABELS: Record<CostHead, string> = {
  material: "Material",
  labour: "Labour",
  machine: "Machine",
  subcontract: "Subcontract / jobwork",
  other: "Other expenses",
  overhead: "Overhead",
};

export const COST_HEAD_HINTS: Record<CostHead, string> = {
  material: "Stock issued to the project's jobcards at the item rate (issue slips net of returns, plus production consumption from a store)",
  labour: "Approved timesheet hours × the cost rate booked with each entry",
  machine: "Machine-log run time (else operation-entry hours) × the machine hour rate (else the work centre cost per hour)",
  subcontract: "Non-stock and jobwork vendor bills, plus jobwork received but not billed yet",
  other: "Expenses booked to the project, before input GST",
  overhead: "(Labour + machine) × the company overhead %",
};

/** The five heads a project carries a budget for (Project.budgetMaterial … budgetOverhead). */
export const BUDGETED_HEADS = ["material", "labour", "machine", "other", "overhead"] as const;
export type BudgetedHead = (typeof BUDGETED_HEADS)[number];
export type HeadBudget = Record<BudgetedHead, number>;

export function emptyHeads(): HeadAmounts {
  return { material: 0, labour: 0, machine: 0, subcontract: 0, other: 0, overhead: 0 };
}

export function totalOfHeads(h: HeadAmounts): number {
  return round2(COST_HEADS.reduce((s, k) => s + (Number.isFinite(h[k]) ? h[k] : 0), 0));
}

export function budgetTotal(b: HeadBudget): number {
  return round2(BUDGETED_HEADS.reduce((s, k) => s + (Number.isFinite(b[k]) ? b[k] : 0), 0));
}

/** Overhead absorbed on labour and machine cost. A negative or missing percentage absorbs nothing. */
export function overheadOf(labour: number, machine: number, pct: number): number {
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  return round2((labour + machine) * pct / 100);
}

/** Margin % of revenue (one decimal); null without revenue. */
export function marginPct(profit: number, revenue: number): number | null {
  if (!Number.isFinite(revenue) || revenue <= 0.005) return null;
  return Math.round((profit / revenue) * 1000) / 10;
}

/** Share of a whole in whole percent; null when there is no whole. */
export function pctOf(part: number, whole: number): number | null {
  if (!Number.isFinite(whole) || whole <= 0.005) return null;
  return Math.round((part / whole) * 100);
}

/* ───────── budget vs actual ───────── */

export type CostBudgetRow = {
  key: CostHead | "total";
  label: string;
  /** Current budget; null for subcontract, which has no budget head of its own. */
  budget: number | null;
  /** Budget frozen when the project was approved (baseline lock); null without a baseline. */
  baseline: number | null;
  actual: number;
  /** budget − actual; null without a budget head. */
  variance: number | null;
  usedPct: number | null;
  over: boolean;
  /** Actual cost on a head without a budget (subcontract, or a head budgeted at 0). */
  unbudgeted: boolean;
};

/**
 * One row per cost head plus the total: the five budget heads against their actual, subcontract as
 * an actual without a budget head, and the baseline (when locked) beside the current budget.
 */
export function costBudgetRows(budget: HeadBudget, actual: HeadAmounts, baseline: BaselineBudget | null = null): CostBudgetRow[] {
  const rows: CostBudgetRow[] = COST_HEADS.map((key) => {
    const a = round2(actual[key] ?? 0);
    const budgeted = (BUDGETED_HEADS as readonly string[]).includes(key);
    const b = budgeted ? round2(budget[key as BudgetedHead] ?? 0) : null;
    const base = baseline && budgeted ? round2(baseline[key as BudgetedHead] ?? 0) : null;
    return {
      key,
      label: COST_HEAD_LABELS[key],
      budget: b,
      baseline: base,
      actual: a,
      variance: b === null ? null : round2(b - a),
      usedPct: b === null ? null : pctOf(a, b),
      over: b !== null && b > 0 && a > b + 0.005,
      unbudgeted: a > 0.005 && (b === null || b <= 0.005),
    };
  });
  const totalBudget = budgetTotal(budget);
  const totalActual = totalOfHeads(actual);
  const baseTotal = baseline ? round2(BUDGETED_HEADS.reduce((s, k) => s + (baseline[k] ?? 0), 0)) : null;
  rows.push({
    key: "total",
    label: "Total",
    budget: totalBudget,
    baseline: baseTotal,
    actual: totalActual,
    variance: round2(totalBudget - totalActual),
    usedPct: pctOf(totalActual, totalBudget),
    over: totalBudget > 0 && totalActual > totalBudget + 0.005,
    unbudgeted: totalActual > 0.005 && totalBudget <= 0.005,
  });
  return rows;
}

/* ───────── machine rates ───────── */

export type MachineRateSource = "MACHINE" | "WORK_CENTER" | "NONE";
export const MACHINE_RATE_SOURCE_LABELS: Record<MachineRateSource, string> = {
  MACHINE: "Machine hour rate",
  WORK_CENTER: "Work centre cost / hour",
  NONE: "No rate",
};

export type RateMachine = { code: string; hourRate: unknown; workCenter?: RateWorkCenter | null } | null | undefined;
export type RateWorkCenter = { code: string; costPerHour: unknown } | null | undefined;

const positive = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Hour rate of one piece of machine time: the hour rate of the machine that ran (the record's own
 * machine, else the operation's), else the cost per hour of the work centre (the record's own, else
 * that machine's, else the operation's), else 0 ("No rate", flagged as uncosted hours).
 */
export function machineHourRate(input: {
  recordMachine?: RateMachine;
  recordWorkCenter?: RateWorkCenter;
  opMachine?: RateMachine;
  opWorkCenter?: RateWorkCenter;
}): { rate: number; source: MachineRateSource; basis: string | null } {
  const machine = input.recordMachine ?? input.opMachine ?? null;
  const mRate = positive(machine?.hourRate);
  if (machine && mRate !== null) return { rate: mRate, source: "MACHINE", basis: machine.code };
  const centres = [input.recordWorkCenter, machine?.workCenter, input.opWorkCenter];
  for (const wc of centres) {
    const r = positive(wc?.costPerHour);
    if (wc && r !== null) return { rate: r, source: "WORK_CENTER", basis: wc.code };
  }
  return { rate: 0, source: "NONE", basis: null };
}

export type HoursSource = "LOG" | "ENTRY" | "NONE";
export const HOURS_SOURCE_LABELS: Record<HoursSource, string> = {
  LOG: "Machine log",
  ENTRY: "Operation entries",
  NONE: "No time booked",
};

/* ───────── revenue ───────── */

/** Taxable value of a credit / debit note: its subtotal, else the amount less GST and round-off (old notes). */
export function noteTaxable(n: { subtotal: unknown; amount: unknown; cgst?: unknown; sgst?: unknown; igst?: unknown; roundOff?: unknown }): number {
  const sub = Number(n.subtotal ?? 0);
  if (Number.isFinite(sub) && Math.abs(sub) > 0.005) return round2(sub);
  const amount = Number(n.amount ?? 0);
  const tax = Number(n.cgst ?? 0) + Number(n.sgst ?? 0) + Number(n.igst ?? 0) + Number(n.roundOff ?? 0);
  return round2(Math.max(0, amount - (Number.isFinite(tax) ? tax : 0)));
}

/** Net revenue = invoiced taxable − returns − credit notes + debit notes. */
export function netRevenue(r: { invoiced: number; returns: number; creditNotes: number; debitNotes: number }): number {
  return round2(r.invoiced - r.returns - r.creditNotes + r.debitNotes);
}

/* ───────── statuses used by the sheet ───────── */

/** Invoices that count as revenue (issued; not draft or cancelled). */
export const REVENUE_INVOICE_EXCLUDED = ["DRAFT", "CANCELLED"] as const;
/** Dispatch challans that shipped: an unlinked invoice they shipped against is their order's revenue. */
export const SHIPPED_DISPATCH_STATUSES = ["DISPATCHED", "DELIVERED"] as const;
/** Purchase orders whose open value is a commitment. */
export const COMMITTED_PO_STATUSES = ["APPROVED", "PARTIALLY_RECEIVED"] as const;
/** Purchase orders still in approval: shown apart, not committed yet. */
export const PIPELINE_PO_STATUSES = ["DRAFT", "PENDING_APPROVAL"] as const;
/** Vendor work orders (without a PO) whose open value is a commitment. */
export const COMMITTED_VWO_STATUSES = ["ISSUED", "IN_PROGRESS", "SUBMITTED"] as const;

export type SubcontractKind = "DIRECT" | "JOBWORK" | "ACCRUED";
export const SUBCONTRACT_KIND_LABELS: Record<SubcontractKind, string> = {
  DIRECT: "Non-stock bill",
  JOBWORK: "Jobwork bill",
  ACCRUED: "Received, not billed",
};

/* ───────── shapes returned by the API ───────── */

export type MachineTimeLine = {
  kind: "LOG" | "ENTRY";
  id: number;
  date: string;
  hours: number;
  rate: number;
  rateSource: MachineRateSource;
  rateBasis: string | null;
  cost: number;
  machine: string | null;
};

export type MachineOperationLine = {
  operationId: number;
  jobcardId: number;
  jobcardNo: string;
  sequence: number;
  processName: string;
  status: string;
  machine: string | null;
  workCenter: string | null;
  estimatedHours: number | null;
  /** Hours from machine logs (run minutes / 60) and from operation entries; only one of them is costed. */
  logHours: number;
  entryHours: number;
  source: HoursSource;
  hours: number;
  cost: number;
  uncostedHours: number;
  lines: MachineTimeLine[];
};

export type SubcontractLine = {
  kind: SubcontractKind;
  /** Vendor bill id (DIRECT / JOBWORK) or GRN line id (ACCRUED). */
  id: number;
  docId: number;
  docNo: string;
  href: string;
  date: string;
  party: string;
  vendorWorkOrderNo: string | null;
  description: string;
  /** Taxable value counted (after returns and supplier notes for bills). */
  amount: number;
  /** Bills: returns and supplier notes netted off (taxable). */
  adjustments: number;
};

export type ExcludedBillLine = { id: number; number: string; date: string; party: string; amount: number; reason: string };

export type CommitmentLine = {
  kind: "PO" | "VWO";
  id: number;
  number: string;
  href: string;
  date: string;
  status: string;
  party: string;
  /** Open (ordered − received − short-closed) value, taxable. */
  openValue: number;
  /** PO in draft / pending approval: listed, not in the committed total. */
  pipeline: boolean;
};

export type RevenueLine = {
  kind: "INVOICE" | "RETURN" | "CREDIT_NOTE" | "DEBIT_NOTE";
  id: number;
  number: string;
  href: string | null;
  date: string;
  status: string;
  /** Signed taxable value: invoices and debit notes add, returns and credit notes subtract. */
  amount: number;
  invoiceNo: string | null;
};

export type MaterialCostLine = {
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  qty: number;
  rate: number;
  value: number;
  source: "ISSUE_SLIP" | "PRODUCTION";
  docId: number;
  docNo: string;
  jobcardId: number;
  jobcardNo: string;
};

export type LabourCostLine = {
  userId: number;
  name: string;
  approvedHours: number;
  pendingHours: number;
  /** Shown to the project's managers only (rates are theirs to see), else null. */
  cost: number | null;
};

export type OtherCostLine = { id: number; number: string; date: string; category: string; description: string; amount: number };

export type MrShortageLine = {
  requirementId: number;
  requirementNo: string;
  status: string;
  jobcardNo: string | null;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  requiredQty: number;
  reservedQty: number;
  issuedQty: number;
  shortQty: number;
  /** Shortage × the item rate (an estimate). */
  value: number;
  indentNo: string | null;
  indentId: number | null;
  indentStatus: string | null;
};

export type StandardVsActualRow = {
  jobcardId: number;
  jobcardNo: string;
  item: string;
  bomId: number | null;
  bomCode: string | null;
  /** FROZEN = cost frozen at BOM approval; ROLLUP = live BOM roll-up; NONE = no BOM. */
  costBasis: "FROZEN" | "ROLLUP" | "NONE";
  standardPerUnit: number;
  produced: number;
  standard: number;
  actual: number;
  variance: number;
  variancePct: number | null;
};

export type CostSheetProject = {
  id: number;
  code: string;
  name: string;
  status: string;
  stage: string;
  stageLabel: string;
  partyName: string | null;
  managerName: string | null;
  salesOrderId: number | null;
  salesOrderNo: string | null;
  startDate: string | null;
  endDate: string | null;
  revisedEndDate: string | null;
  contractValue: number;
  closedAt: string | null;
};

export type CostSheet = {
  project: CostSheetProject;
  overheadPct: number;
  heads: HeadAmounts;
  totalCost: number;
  budget: HeadBudget & { total: number };
  baseline: BaselineBudget | null;
  budgetRows: CostBudgetRow[];
  revenue: { invoiced: number; returns: number; creditNotes: number; debitNotes: number; net: number; lines: RevenueLine[] };
  profit: number;
  marginPct: number | null;
  /** Contract value − cost so far; null without a contract value. */
  contractMargin: number | null;
  /** Contract value − cost so far − open commitments; null without a contract value. */
  contractMarginAfterCommitments: number | null;
  commitments: { committed: number; pipeline: number; lines: CommitmentLine[] };
  material: { total: number; unvaluedItems: number; lines: MaterialCostLine[] };
  labour: { total: number; approvedHours: number; pendingHours: number; uncostedHours: number; showRates: boolean; lines: LabourCostLine[] };
  machine: { total: number; hours: number; uncostedHours: number; operations: MachineOperationLine[]; jobcardLogs: (MachineTimeLine & { jobcardId: number; jobcardNo: string })[] };
  subcontract: { total: number; billed: number; accrued: number; lines: SubcontractLine[]; excluded: ExcludedBillLine[] };
  other: { total: number; lines: OtherCostLine[] };
  overhead: { pct: number; base: number; total: number };
  progress: { pct: number; production: { ordered: number; produced: number; pct: number | null }; billingPct: number | null; costUsedPct: number | null };
  mrShortages: { value: number; lines: MrShortageLine[] };
  standardVsActual: { standard: number; actual: number; variance: number; rows: StandardVsActualRow[] };
  warnings: string[];
  generatedAt: string;
};

export type ProjectCostRow = {
  id: number;
  code: string;
  name: string;
  customer: string;
  manager: string;
  status: string;
  stage: string;
  stageLabel: string;
  contractValue: number;
  revenue: number;
  material: number;
  labour: number;
  machine: number;
  subcontract: number;
  other: number;
  overhead: number;
  totalCost: number;
  budget: number;
  usedPct: number | null;
  profit: number;
  marginPct: number | null;
  committed: number;
  progress: number;
  /** "loss" | "thin" (< 10 %) | "healthy" | "no_revenue" — list filter. */
  marginBand: MarginBand;
};

export type MarginBand = "loss" | "thin" | "healthy" | "no_revenue";
export const MARGIN_BAND_LABELS: Record<MarginBand, string> = {
  loss: "Loss",
  thin: "Thin margin (under 10%)",
  healthy: "Healthy",
  no_revenue: "Not billed yet",
};

/** Margin band for the list: no revenue yet, a loss, under 10 %, or healthy. */
export function marginBand(revenue: number, profit: number): MarginBand {
  if (!(revenue > 0.005)) return "no_revenue";
  if (profit < -0.005) return "loss";
  const pct = (profit / revenue) * 100;
  return pct < 10 ? "thin" : "healthy";
}
