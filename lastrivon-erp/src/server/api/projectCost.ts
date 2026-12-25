/**
 * Round 3 · C2 projectCosting: the project cost sheet and the profitability list (read-only).
 *
 *   GET /project-costing?q=&status=   every project the caller may cost, with heads, revenue and margin
 *   GET /project-costing/:id          the full cost sheet of one project (costSheet)
 *
 * The heads and their rules are documented in src/lib/projectCost.ts. Material, labour and other
 * come from round-2 projectCosts() (src/server/api/pm.ts), so the project page and the cost sheet show
 * one number. Everything is computed for a whole list of projects in batched queries (no per-project
 * loops), so the list and the sheet always agree.
 *
 * No double counting:
 * - machine time per operation comes from its machine logs (run time) or else its operation entries,
 *   never both; a jobcard-level log (no operation) is matched to the jobcard's one operation on that
 *   machine, else counted on its own and flagged;
 * - a vendor bill counts once: a bill booked to a project (VendorBill.projectId) belongs to that project
 *   only; an untagged bill counts through the vendor work order of its GRN; stock purchase bills are
 *   not cost (their material is counted when issued); jobwork received but not billed is accrued from
 *   GrnLine.qtyBilled, which posted bills claim, so a GRN line is either billed or accrued;
 * - open PO value is a commitment, never cost; a vendor work order with a PO is committed through
 *   the PO only;
 * - an invoice belongs to the project of its sales order (an invoice without the order link to the
 *   order of the delivery / dispatch challans it bills, as salesOrderInvoicing counts it), else to
 *   the project of its jobcard — one owner per invoice; returns
 *   are netted from SalesReturn and credit notes from INVOICE-ref notes only (the SALES_RETURN note a
 *   processed return raises is not netted twice).
 *
 * Access: route rule project-costing read (ADMIN, MANAGER, PROJECT_ENGINEER). A Project Engineer sees
 * only the projects they manage, created or are a member of (IDOR rule); individual labour cost is
 * shown to the project's managers only, like the rates on the project page.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, ok } from "@/lib/api";
import { can } from "@/lib/permissions";
import { getControls } from "@/lib/controls";
import { PROJECT_STAGE_LABELS, projectStage } from "@/lib/projectGate";
import { POSTED_VENDOR_BILL_STATUSES, billableQty } from "@/lib/vendorBill";
import { OPEN_MR_STATUSES } from "@/lib/materialRequirements";
import { computeBomCosts } from "@/lib/bom";
import { PROJECT_STATUSES, isoOf, normalizeProjectNo, parseBaselineBudget, projectProgress } from "@/lib/pm";
import { canManageProject, itemRates, projectCosts, type CostDetail, type ProjectActuals } from "@/server/api/pm";
import { qcScrapByBatch } from "@/server/api/productionFlow";
import {
  COMMITTED_PO_STATUSES,
  COMMITTED_VWO_STATUSES,
  PIPELINE_PO_STATUSES,
  REVENUE_INVOICE_EXCLUDED,
  SHIPPED_DISPATCH_STATUSES,
  budgetTotal,
  costBudgetRows,
  costingScope,
  emptyHeads,
  machineHourRate,
  marginBand,
  marginPct,
  netRevenue,
  noteTaxable,
  overheadOf,
  pctOf,
  round2,
  round3,
  totalOfHeads,
  type CommitmentLine,
  type CostSheet,
  type ExcludedBillLine,
  type HeadAmounts,
  type HeadBudget,
  type HoursSource,
  type LabourCostLine,
  type MachineOperationLine,
  type MachineTimeLine,
  type MaterialCostLine,
  type MrShortageLine,
  type OtherCostLine,
  type ProjectCostRow,
  type RevenueLine,
  type StandardVsActualRow,
  type SubcontractLine,
} from "@/lib/projectCost";

const MODULE = "project-costing";
const EPS = 0.0005;
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/* ───────── access ───────── */

/** Projects the caller may cost (src/lib/projectCost.ts, so the pm API can use it without a cycle). */
export { costingScope };

function assertModule(user: SessionUser) {
  if (!can(user.role, MODULE, "read")) throw new HttpError("Your role cannot see project costing", 403);
}

/** 404 when the project is missing, 403 when it is outside the caller's scope. */
export async function assertCostingAccess(projectId: number, user: SessionUser, db: DbClient = prisma): Promise<{ manage: boolean }> {
  assertModule(user);
  const p = await db.project.findUnique({ where: { id: projectId }, select: { id: true, managerId: true, createdById: true } });
  if (!p) throw new HttpError("Project not found", 404);
  const visible = await db.project.count({ where: { AND: [{ id: projectId }, costingScope(user)] } });
  if (!visible) throw new HttpError("Only the project's manager, the person who created it or a team member can see its cost sheet", 403);
  return { manage: canManageProject(user, p) };
}

/* ───────── jobcards of projects (the round-2 pm rule) ───────── */

/**
 * Jobcards of the projects: linked by Jobcard.projectId, or legacy ones (no projectId) whose free-text
 * projectNumber equals a project code — the same rule as pm's projectCosts, so material (counted
 * there) and machine / subcontract / revenue (counted here) cover the same jobcards.
 */
export async function jobcardsOfProjects(projects: { id: number; code: string }[], db: DbClient = prisma): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!projects.length) return out;
  const direct = await db.jobcard.findMany({ where: { projectId: { in: projects.map((p) => p.id) } }, select: { id: true, projectId: true } });
  for (const j of direct) out.set(j.id, j.projectId!);
  const byCode = new Map(projects.map((p) => [normalizeProjectNo(p.code), p.id]));
  const legacy = await db.jobcard.findMany({
    where: {
      projectId: null,
      projectNumber: { not: null },
      ...(projects.length <= 50 ? { OR: projects.map((p) => ({ projectNumber: { contains: p.code } })) } : {}),
    },
    select: { id: true, projectNumber: true },
  });
  for (const j of legacy) {
    const pid = byCode.get(normalizeProjectNo(j.projectNumber));
    if (pid) out.set(j.id, pid);
  }
  return out;
}

/* ───────── the batched collector ───────── */

type ProjectKey = { id: number; code: string; salesOrderId: number | null };

type Collected = {
  material: number;
  labour: number;
  other: number;
  actuals: ProjectActuals | null;
  machine: { total: number; hours: number; uncostedHours: number; operations: MachineOperationLine[]; jobcardLogs: (MachineTimeLine & { jobcardId: number; jobcardNo: string })[] };
  subcontract: { total: number; billed: number; accrued: number; lines: SubcontractLine[]; excluded: ExcludedBillLine[] };
  revenue: { invoiced: number; returns: number; creditNotes: number; debitNotes: number; net: number; lines: RevenueLine[] };
  commitments: { committed: number; pipeline: number; lines: CommitmentLine[] };
  warnings: string[];
};

function emptyCollected(): Collected {
  return {
    material: 0, labour: 0, other: 0, actuals: null,
    machine: { total: 0, hours: 0, uncostedHours: 0, operations: [], jobcardLogs: [] },
    subcontract: { total: 0, billed: 0, accrued: 0, lines: [], excluded: [] },
    revenue: { invoiced: 0, returns: 0, creditNotes: 0, debitNotes: 0, net: 0, lines: [] },
    commitments: { committed: 0, pipeline: 0, lines: [] },
    warnings: [],
  };
}

const MACHINE_SELECT = { id: true, code: true, name: true, hourRate: true, workCenter: { select: { code: true, costPerHour: true } } } as const;
const WC_SELECT = { code: true, costPerHour: true } as const;

/** Machine time of the projects' jobcards (see the header for the precedence rules). */
async function collectMachine(jcProject: Map<number, number>, out: Map<number, Collected>, db: DbClient): Promise<void> {
  const jcIds = [...jcProject.keys()];
  if (!jcIds.length) return;
  const ops = await db.jobcardOperation.findMany({
    where: { jobcardId: { in: jcIds } },
    select: {
      id: true, jobcardId: true, sequence: true, processName: true, status: true, estimatedHours: true, machineId: true, machineName: true,
      machine: { select: MACHINE_SELECT }, workCenter: { select: WC_SELECT }, jobcard: { select: { number: true } },
    },
    orderBy: [{ jobcardId: "asc" }, { sequence: "asc" }, { id: "asc" }],
  });
  const opIds = ops.map((o) => o.id);
  const [logs, entries, jobcards] = await Promise.all([
    db.machineLog.findMany({
      where: { OR: [{ jobcardId: { in: jcIds } }, ...(opIds.length ? [{ operationId: { in: opIds } }] : [])] },
      select: { id: true, date: true, jobcardId: true, operationId: true, machineId: true, runMinutes: true, machine: { select: MACHINE_SELECT }, workCenter: { select: WC_SELECT } },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    }),
    opIds.length
      ? db.jobcardOperationEntry.findMany({
        where: { operationId: { in: opIds } },
        select: { id: true, operationId: true, date: true, hours: true, machineId: true, machine: { select: MACHINE_SELECT } },
        orderBy: [{ date: "asc" }, { id: "asc" }],
      })
      : Promise.resolve([]),
    db.jobcard.findMany({ where: { id: { in: jcIds } }, select: { id: true, number: true } }),
  ]);
  const jcNo = new Map(jobcards.map((j) => [j.id, j.number]));
  const opById = new Map(ops.map((o) => [o.id, o]));
  const opsByJc = new Map<number, typeof ops>();
  for (const o of ops) opsByJc.set(o.jobcardId, [...(opsByJc.get(o.jobcardId) ?? []), o]);
  const entriesByOp = new Map<number, typeof entries>();
  const entryMachines = new Map<number, Set<number>>();
  for (const e of entries) {
    entriesByOp.set(e.operationId, [...(entriesByOp.get(e.operationId) ?? []), e]);
    if (e.machineId) entryMachines.set(e.operationId, new Set([...(entryMachines.get(e.operationId) ?? []), e.machineId]));
  }

  // Attribute every log to an operation: its own, else the one operation of its jobcard on that machine.
  const logsByOp = new Map<number, typeof logs>();
  const jobcardLevel: typeof logs = [];
  for (const l of logs) {
    let opId = l.operationId && opById.has(l.operationId) ? l.operationId : null;
    if (!opId && l.jobcardId && l.machineId) {
      const candidates = (opsByJc.get(l.jobcardId) ?? []).filter((o) => o.machineId === l.machineId || entryMachines.get(o.id)?.has(l.machineId!));
      if (candidates.length === 1) opId = candidates[0].id;
    }
    if (opId) logsByOp.set(opId, [...(logsByOp.get(opId) ?? []), l]);
    else if (l.jobcardId && jcProject.has(l.jobcardId)) jobcardLevel.push(l);
  }

  const entryJobcards = new Set<number>();
  for (const op of ops) {
    const pid = jcProject.get(op.jobcardId);
    const c = pid ? out.get(pid) : undefined;
    if (!c) continue;
    const runLogs = (logsByOp.get(op.id) ?? []).filter((l) => l.runMinutes > 0);
    const opEntries = (entriesByOp.get(op.id) ?? []).filter((e) => Math.abs(num(e.hours)) > EPS);
    const logHours = round3(runLogs.reduce((s, l) => s + l.runMinutes / 60, 0));
    const entryHours = round3(opEntries.reduce((s, e) => s + num(e.hours), 0));
    const source: HoursSource = runLogs.length ? "LOG" : opEntries.length && Math.abs(entryHours) > EPS ? "ENTRY" : "NONE";
    const lines: MachineTimeLine[] = [];
    if (source === "LOG") {
      for (const l of runLogs) {
        const hours = round3(l.runMinutes / 60);
        const r = machineHourRate({ recordMachine: l.machine, recordWorkCenter: l.workCenter, opMachine: op.machine, opWorkCenter: op.workCenter });
        lines.push({ kind: "LOG", id: l.id, date: isoOf(l.date), hours, rate: r.rate, rateSource: r.source, rateBasis: r.basis, cost: round2(hours * r.rate), machine: (l.machine ?? op.machine)?.code ?? null });
      }
    } else if (source === "ENTRY") {
      for (const e of opEntries) {
        const hours = round3(num(e.hours));
        const r = machineHourRate({ recordMachine: e.machine, opMachine: op.machine, opWorkCenter: op.workCenter });
        lines.push({ kind: "ENTRY", id: e.id, date: isoOf(e.date), hours, rate: r.rate, rateSource: r.source, rateBasis: r.basis, cost: round2(hours * r.rate), machine: (e.machine ?? op.machine)?.code ?? null });
      }
      entryJobcards.add(op.jobcardId);
    }
    const hours = source === "LOG" ? logHours : source === "ENTRY" ? entryHours : 0;
    const cost = round2(lines.reduce((s, l) => s + l.cost, 0));
    const uncosted = round3(lines.filter((l) => l.rate <= 0).reduce((s, l) => s + l.hours, 0));
    c.machine.total = round2(c.machine.total + cost);
    c.machine.hours = round3(c.machine.hours + hours);
    c.machine.uncostedHours = round3(c.machine.uncostedHours + uncosted);
    const estimate = op.estimatedHours === null ? 0 : num(op.estimatedHours);
    if (estimate > EPS && hours > estimate * 3 && hours - estimate > 1) {
      c.warnings.push(
        `${op.jobcard.number} operation ${op.sequence} (${op.processName}) has ${round3(hours)} h ${source === "LOG" ? "of machine-log run time" : "of operation entries"} against an estimate of ${round3(estimate)} h: check the ${source === "LOG" ? "machine logs" : "entries"} before relying on the machine cost.`,
      );
    }
    if (source !== "NONE" || op.estimatedHours !== null) {
      c.machine.operations.push({
        operationId: op.id, jobcardId: op.jobcardId, jobcardNo: op.jobcard.number, sequence: op.sequence, processName: op.processName, status: op.status,
        machine: op.machine?.code ?? op.machineName ?? null, workCenter: op.workCenter?.code ?? null,
        estimatedHours: op.estimatedHours === null ? null : round3(num(op.estimatedHours)),
        logHours, entryHours, source, hours, cost, uncostedHours: uncosted, lines,
      });
    }
  }

  for (const l of jobcardLevel) {
    if (l.runMinutes <= 0) continue;
    const pid = jcProject.get(l.jobcardId!);
    const c = pid ? out.get(pid) : undefined;
    if (!c) continue;
    const hours = round3(l.runMinutes / 60);
    const r = machineHourRate({ recordMachine: l.machine, recordWorkCenter: l.workCenter });
    const cost = round2(hours * r.rate);
    c.machine.total = round2(c.machine.total + cost);
    c.machine.hours = round3(c.machine.hours + hours);
    if (r.rate <= 0) c.machine.uncostedHours = round3(c.machine.uncostedHours + hours);
    const jobcardNo = jcNo.get(l.jobcardId!) ?? `#${l.jobcardId}`;
    c.machine.jobcardLogs.push({ kind: "LOG", id: l.id, date: isoOf(l.date), hours, rate: r.rate, rateSource: r.source, rateBasis: r.basis, cost, machine: l.machine?.code ?? null, jobcardId: l.jobcardId!, jobcardNo });
    if (entryJobcards.has(l.jobcardId!)) {
      c.warnings.push(`A machine log of ${jobcardNo} (${isoOf(l.date)}) has no operation and could not be matched to one; it is counted on its own, so check that it does not repeat operation-entry hours.`);
    }
  }
}

/** Subcontract (bills and accrued jobwork) and the commitments of open POs / vendor work orders. */
async function collectSubcontract(projects: ProjectKey[], jcProject: Map<number, number>, out: Map<number, Collected>, db: DbClient): Promise<void> {
  const ids = projects.map((p) => p.id);
  const idSet = new Set(ids);
  const jcIds = [...jcProject.keys()];

  const vwos = await db.vendorWorkOrder.findMany({
    where: { OR: [...(jcIds.length ? [{ jobcardId: { in: jcIds } }] : []), { po: { is: { projectId: { in: ids } } } }] },
    select: {
      id: true, number: true, date: true, status: true, poId: true, jobcardId: true, partyId: true,
      party: { select: { name: true } }, po: { select: { projectId: true } },
      lines: { select: { id: true, qtyOrdered: true, qtyReceived: true, qtyRejected: true, rate: true } },
    },
    orderBy: { id: "asc" },
  });
  const vwoProject = new Map<number, number>();
  for (const v of vwos) {
    const viaJobcard = v.jobcardId ? jcProject.get(v.jobcardId) : undefined;
    const viaPo = v.po?.projectId ?? undefined;
    const pid = viaJobcard ?? (viaPo !== undefined && idSet.has(viaPo) ? viaPo : undefined);
    if (pid) vwoProject.set(v.id, pid);
  }
  const vwoById = new Map(vwos.map((v) => [v.id, v]));
  const vwoIds = [...vwoProject.keys()];
  const vwoGrns = vwoIds.length
    ? await db.gRN.findMany({
      where: { vendorWorkOrderId: { in: vwoIds } },
      select: {
        id: true, number: true, date: true, status: true, vendorWorkOrderId: true,
        lines: { select: { id: true, qtyAccepted: true, qtyBilled: true, rate: true, vendorWorkOrderLineId: true, item: { select: { code: true, name: true } } } },
      },
      orderBy: { id: "asc" },
    })
    : [];
  const vwoGrnIds = vwoGrns.map((g) => g.id);

  /* bills */
  const bills = await db.vendorBill.findMany({
    where: {
      status: { in: [...POSTED_VENDOR_BILL_STATUSES] },
      OR: [
        { projectId: { in: ids } },
        ...(vwoGrnIds.length ? [{ grnId: { in: vwoGrnIds } }, { lines: { some: { grnLine: { is: { grnId: { in: vwoGrnIds } } } } } }] : []),
      ],
    },
    select: {
      id: true, number: true, date: true, status: true, projectId: true, partyId: true, subtotal: true, grnId: true, supplierInvoiceNo: true,
      party: { select: { name: true } },
      grn: { select: { id: true, number: true, vendorWorkOrderId: true } },
      lines: { select: { id: true, description: true, amount: true, grnLineId: true, grnLine: { select: { grnId: true, grn: { select: { number: true, vendorWorkOrderId: true } } } } } },
    },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  // grnId / grnLineId: what the piece bills, so a purchase return reduces only the piece it returns.
  type Piece = {
    projectId: number; billId: number; kind: "DIRECT" | "JOBWORK"; amount: number; vwoId: number | null; description: string;
    grnId: number | null; grnLineId: number | null;
  };
  const pieces: Piece[] = [];
  const stockByBill = new Map<number, number>(); // bill → amount of its stock (not counted) GRN lines
  const directParties = new Map<number, Set<number>>(); // project → parties with direct (GRN-less) bills
  // GRNs billed by a posted header-only bill: billed in full (a header-only bill claims every line;
  // older bills may predate the qtyBilled claims), so nothing on them is accrued.
  const headerBilledGrns = new Set(bills.map((b) => b.grnId).filter((x): x is number => x !== null));
  for (const b of bills) {
    let tagged = false;
    let target: number | null = null;
    if (b.projectId !== null) {
      if (!idSet.has(b.projectId)) continue; // booked to another project: it is that project's cost
      tagged = true;
      target = b.projectId;
    }
    const subtotal = round2(num(b.subtotal));
    const exclude = (amount: number, reason: string) => {
      if (!tagged || amount <= EPS) return;
      out.get(target!)!.subcontract.excluded.push({ id: b.id, number: b.number, date: isoOf(b.date), party: b.party.name, amount: round2(amount), reason });
    };
    const matched = b.lines.filter((l) => l.grnLineId !== null);
    if (b.grnId !== null) {
      const vwoId = b.grn?.vendorWorkOrderId ?? null;
      const pid = tagged ? target : vwoId !== null ? vwoProject.get(vwoId) ?? null : null;
      if (vwoId !== null && pid !== null) {
        pieces.push({ projectId: pid, billId: b.id, kind: "JOBWORK", amount: subtotal, vwoId, description: `Jobwork, GRN ${b.grn?.number ?? ""}`.trim(), grnId: b.grnId, grnLineId: null });
      } else {
        exclude(subtotal, `Stock purchase (GRN ${b.grn?.number ?? b.grnId}): counted as material when it is issued`);
      }
    } else if (matched.length) {
      const lineSum = b.lines.reduce((s, l) => s + num(l.amount), 0);
      const scale = lineSum > EPS ? subtotal / lineSum : 0;
      let stock = 0;
      const stockGrns = new Set<string>();
      for (const l of b.lines) {
        const amount = round2(num(l.amount) * scale);
        if (l.grnLineId === null) {
          if (tagged) pieces.push({ projectId: target!, billId: b.id, kind: "DIRECT", amount, vwoId: null, description: l.description, grnId: null, grnLineId: null });
          continue;
        }
        const vwoId = l.grnLine?.grn.vendorWorkOrderId ?? null;
        const pid = tagged ? target : vwoId !== null ? vwoProject.get(vwoId) ?? null : null;
        if (vwoId !== null && pid !== null) {
          pieces.push({ projectId: pid, billId: b.id, kind: "JOBWORK", amount, vwoId, description: l.description, grnId: l.grnLine?.grnId ?? null, grnLineId: l.grnLineId });
        } else {
          stock += amount;
          if (l.grnLine?.grn.number) stockGrns.add(l.grnLine.grn.number);
        }
      }
      if (stock > EPS) stockByBill.set(b.id, round2(stock));
      exclude(stock, `Stock purchase (GRN ${[...stockGrns].join(", ") || "lines"}): counted as material when it is issued`);
    } else if (tagged) {
      pieces.push({ projectId: target!, billId: b.id, kind: "DIRECT", amount: subtotal, vwoId: null, description: b.lines.map((l) => l.description).filter(Boolean).slice(0, 3).join("; ") || "Non-stock bill", grnId: null, grnLineId: null });
      directParties.set(target!, new Set([...(directParties.get(target!) ?? []), b.partyId]));
    }
  }

  // Supplier notes against the counted bills are shared pro rata over the whole bill. A purchase
  // return (always of one GRN) reduces only the pieces billing what it returns: a return line goes to
  // the piece of its GRN line, else to the header-only piece of the return's GRN; a return of the
  // bill's stock lines reduces nothing here (that part is not cost). Only on a bill with no uncounted
  // part is a return that matches no piece shared pro rata over the bill's pieces.
  const billIds = [...new Set(pieces.map((p) => p.billId))];
  const [returns, notes] = billIds.length
    ? await Promise.all([
      db.purchaseReturn.findMany({
        where: { vendorBillId: { in: billIds }, status: "PROCESSED", billedNet: false },
        select: { vendorBillId: true, grnId: true, subtotal: true, lines: { select: { grnLineId: true, amount: true } } },
        orderBy: { id: "asc" },
      }),
      db.creditDebitNote.findMany({
        where: { refType: "VENDOR_BILL", refId: { in: billIds }, status: "POSTED" },
        select: { kind: true, refId: true, amount: true, subtotal: true, cgst: true, sgst: true, igst: true, roundOff: true },
      }),
    ])
    : [[], []];
  const noteByBill = new Map<number, number>();
  for (const n of notes) {
    if (!n.refId) continue;
    const t = noteTaxable(n);
    noteByBill.set(n.refId, round2((noteByBill.get(n.refId) ?? 0) + (n.kind === "CREDIT" ? t : -t)));
  }
  const piecesByBill = new Map<number, Piece[]>();
  for (const p of pieces) piecesByBill.set(p.billId, [...(piecesByBill.get(p.billId) ?? []), p]);
  const returnOf = new Map<Piece, number>();
  const spread = (targets: Piece[], amount: number): boolean => {
    if (!targets.length) return false;
    const base = targets.reduce((s, p) => s + p.amount, 0);
    for (const p of targets) returnOf.set(p, (returnOf.get(p) ?? 0) + (base > EPS ? (amount * p.amount) / base : amount / targets.length));
    return true;
  };
  for (const r of returns) {
    if (!r.vendorBillId) continue;
    const own = piecesByBill.get(r.vendorBillId) ?? [];
    const subtotal = num(r.subtotal);
    const lineSum = r.lines.reduce((s, l) => s + num(l.amount), 0);
    const parts = lineSum > EPS
      ? r.lines.map((l) => ({ grnLineId: l.grnLineId, amount: (num(l.amount) * subtotal) / lineSum }))
      : [{ grnLineId: null as number | null, amount: subtotal }];
    let unplaced = 0;
    for (const part of parts) {
      const byLine = part.grnLineId !== null ? own.filter((p) => p.grnLineId === part.grnLineId) : [];
      const byGrn = own.filter((p) => p.grnId === r.grnId && (part.grnLineId === null || p.grnLineId === null));
      if (!spread(byLine.length ? byLine : byGrn, part.amount)) unplaced += part.amount;
    }
    if (unplaced > EPS && !stockByBill.has(r.vendorBillId)) spread(own, unplaced);
  }
  const billById = new Map(bills.map((b) => [b.id, b]));
  for (const p of pieces) {
    const b = billById.get(p.billId)!;
    const subtotal = num(b.subtotal);
    const share = subtotal > EPS ? p.amount / subtotal : 0;
    const adjustments = round2((returnOf.get(p) ?? 0) + (noteByBill.get(p.billId) ?? 0) * share);
    const amount = round2(Math.max(0, p.amount - adjustments));
    const c = out.get(p.projectId)!;
    c.subcontract.billed = round2(c.subcontract.billed + amount);
    c.subcontract.lines.push({
      kind: p.kind, id: b.id, docId: b.id, docNo: b.number, href: `/vendor-bills/${b.id}`, date: isoOf(b.date), party: b.party.name,
      vendorWorkOrderNo: p.vwoId ? vwoById.get(p.vwoId)?.number ?? null : null,
      description: p.description || (p.kind === "JOBWORK" ? "Jobwork" : "Non-stock bill"), amount, adjustments,
    });
  }

  // Jobwork received but not billed yet: accepted − returned − billed on the work orders' GRN lines.
  const acceptedGrns = vwoGrns.filter((g) => g.status === "ACCEPTED" && !headerBilledGrns.has(g.id));
  const grnLineIds = acceptedGrns.flatMap((g) => g.lines.map((l) => l.id));
  const returned = grnLineIds.length
    ? await db.purchaseReturnLine.groupBy({ by: ["grnLineId"], where: { grnLineId: { in: grnLineIds }, purchaseReturn: { is: { status: "PROCESSED" } } }, _sum: { qty: true } })
    : [];
  const returnedByLine = new Map(returned.map((r) => [r.grnLineId!, num(r._sum.qty)]));
  const accruedParties = new Map<number, Set<number>>();
  for (const g of acceptedGrns) {
    const vwoId = g.vendorWorkOrderId!;
    const pid = vwoProject.get(vwoId);
    const v = vwoById.get(vwoId);
    if (!pid || !v) continue;
    const c = out.get(pid)!;
    const vwoRate = new Map(v.lines.map((l) => [l.id, num(l.rate)]));
    for (const l of g.lines) {
      const open = billableQty({ accepted: num(l.qtyAccepted), returned: returnedByLine.get(l.id) ?? 0, billed: num(l.qtyBilled) });
      if (open <= EPS) continue;
      const rate = num(l.rate) > 0 ? num(l.rate) : l.vendorWorkOrderLineId ? vwoRate.get(l.vendorWorkOrderLineId) ?? 0 : 0;
      const amount = round2(open * rate);
      if (amount <= EPS) continue;
      c.subcontract.accrued = round2(c.subcontract.accrued + amount);
      c.subcontract.lines.push({
        kind: "ACCRUED", id: l.id, docId: g.id, docNo: g.number, href: `/grn/${g.id}`, date: isoOf(g.date), party: v.party.name, vendorWorkOrderNo: v.number,
        description: `${round3(open)} × ${l.item.code} at ₹${round2(rate)} (not billed yet)`, amount, adjustments: 0,
      });
      accruedParties.set(pid, new Set([...(accruedParties.get(pid) ?? []), v.partyId]));
    }
  }
  for (const [pid, parties] of accruedParties) {
    const direct = directParties.get(pid);
    if (direct && [...parties].some((x) => direct.has(x))) {
      out.get(pid)!.warnings.push("A non-stock bill comes from a vendor whose jobwork receipts are still unbilled: if that bill pays for the jobwork, link it to the GRN so the receipt is not accrued as well.");
    }
  }
  for (const c of out.values()) c.subcontract.total = round2(c.subcontract.billed + c.subcontract.accrued);

  /* commitments */
  const vwoPoIds = [...new Set(vwos.filter((v) => v.poId && vwoProject.has(v.id)).map((v) => v.poId!))];
  const pos = await db.purchaseOrder.findMany({
    where: {
      status: { in: [...COMMITTED_PO_STATUSES, ...PIPELINE_PO_STATUSES] },
      OR: [
        { projectId: { in: ids } },
        ...(vwoPoIds.length ? [{ id: { in: vwoPoIds } }] : []),
        // an untagged PO that orders the project's indent lines (the MRP project-supply rule)
        { projectId: null, lines: { some: { requisitionLine: { is: { requisition: { projectId: { in: ids } } } } } } },
      ],
    },
    select: {
      id: true, number: true, date: true, status: true, projectId: true, party: { select: { name: true } },
      lines: { select: { qty: true, qtyReceived: true, qtyShortClosed: true, rate: true, requisitionLine: { select: { requisition: { select: { projectId: true } } } } } },
      vendorWorkOrders: { select: { id: true } },
    },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  for (const po of pos) {
    const lineOpen = (l: (typeof po.lines)[number]) => Math.max(0, round3(num(l.qty) - num(l.qtyReceived) - num(l.qtyShortClosed))) * num(l.rate);
    // A tagged PO (or one feeding the project's work orders) is the project's in full; an untagged
    // PO only for the lines that order the project's indents.
    const byProject = new Map<number, number>();
    const viaVwo = po.vendorWorkOrders.map((v) => vwoProject.get(v.id)).find((x): x is number => x !== undefined);
    if (po.projectId !== null) {
      if (idSet.has(po.projectId)) byProject.set(po.projectId, po.lines.reduce((s, l) => s + lineOpen(l), 0));
    } else if (viaVwo !== undefined) {
      byProject.set(viaVwo, po.lines.reduce((s, l) => s + lineOpen(l), 0));
    } else {
      for (const l of po.lines) {
        const lp = l.requisitionLine?.requisition.projectId ?? null;
        if (lp !== null && idSet.has(lp)) byProject.set(lp, (byProject.get(lp) ?? 0) + lineOpen(l));
      }
    }
    const pipeline = (PIPELINE_PO_STATUSES as readonly string[]).includes(po.status);
    for (const [pid, raw] of byProject) {
      const openValue = round2(raw);
      if (openValue <= EPS) continue;
      const c = out.get(pid)!;
      if (pipeline) c.commitments.pipeline = round2(c.commitments.pipeline + openValue);
      else c.commitments.committed = round2(c.commitments.committed + openValue);
      c.commitments.lines.push({ kind: "PO", id: po.id, number: po.number, href: `/purchase-orders/${po.id}`, date: isoOf(po.date), status: po.status, party: po.party.name, openValue, pipeline });
    }
  }
  for (const v of vwos) {
    const pid = vwoProject.get(v.id);
    if (!pid || v.poId || !(COMMITTED_VWO_STATUSES as readonly string[]).includes(v.status)) continue;
    // Rejected pieces are not open on this order (the work order's own completion rule): a REWORK
    // rejection is re-ordered on a rework work order, which commits it once.
    const openValue = round2(v.lines.reduce((s, l) => s + Math.max(0, round3(num(l.qtyOrdered) - num(l.qtyReceived) - num(l.qtyRejected))) * num(l.rate), 0));
    if (openValue <= EPS) continue;
    const c = out.get(pid)!;
    c.commitments.committed = round2(c.commitments.committed + openValue);
    c.commitments.lines.push({ kind: "VWO", id: v.id, number: v.number, href: `/vendor-work-orders/${v.id}`, date: isoOf(v.date), status: v.status, party: v.party.name, openValue, pipeline: false });
  }
}

/** Revenue: issued invoices of the project's sales order and jobcards, net of returns and notes. */
async function collectRevenue(projects: ProjectKey[], jcProject: Map<number, number>, out: Map<number, Collected>, db: DbClient): Promise<void> {
  const idSet = new Set(projects.map((p) => p.id));
  const soIds = [...new Set(projects.map((p) => p.salesOrderId).filter((x): x is number => x !== null))];
  const jcIds = [...jcProject.keys()];
  if (!soIds.length && !jcIds.length) return;
  const linkOr = [...(soIds.length ? [{ salesOrderId: { in: soIds } }] : []), ...(jcIds.length ? [{ jobcardId: { in: jcIds } }] : [])];
  // An invoice without the order link that bills the order's challans is the order's invoicing too
  // (salesOrderInvoicing, lib/fulfilment.ts): a delivery challan invoiced into it, or a shipped
  // dispatch challan that shipped against it (DispatchChallan.invoiceId) or was billed into it
  // (SalesInvoice.dispatchId).
  const [dlcOfProjects, dispatchOfProjects] = await Promise.all([
    db.deliveryChallan.findMany({ where: { status: { not: "CANCELLED" }, invoiceId: { not: null }, OR: linkOr }, select: { invoiceId: true } }),
    db.dispatchChallan.findMany({ where: { status: { in: [...SHIPPED_DISPATCH_STATUSES] }, OR: linkOr }, select: { id: true, invoiceId: true } }),
  ]);
  const challanInvoiceIds = [...new Set([...dlcOfProjects, ...dispatchOfProjects].map((c) => c.invoiceId).filter((x): x is number => x !== null))];
  const dispatchIds = dispatchOfProjects.map((c) => c.id);
  const invoices = await db.salesInvoice.findMany({
    where: {
      status: { notIn: [...REVENUE_INVOICE_EXCLUDED] },
      OR: [
        ...linkOr,
        ...(challanInvoiceIds.length ? [{ id: { in: challanInvoiceIds } }] : []),
        ...(dispatchIds.length ? [{ dispatchId: { in: dispatchIds } }] : []),
      ],
    },
    select: { id: true, number: true, date: true, status: true, salesOrderId: true, jobcardId: true, dispatchId: true, subtotal: true, discount: true },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  if (!invoices.length) return;
  // Every live challan of an unlinked invoice is read (not only this batch's), so its owner does not
  // depend on which projects are costed and the list and the sheet agree.
  const unlinked = invoices.filter((i) => i.salesOrderId === null);
  const unlinkedIds = new Set(unlinked.map((i) => i.id));
  const unlinkedDispatchIds = [...new Set(unlinked.map((i) => i.dispatchId).filter((x): x is number => x !== null))];
  const [dlcLinks, dispatchLinks] = unlinked.length
    ? await Promise.all([
      db.deliveryChallan.findMany({
        where: { status: { not: "CANCELLED" }, invoiceId: { in: [...unlinkedIds] } },
        select: { invoiceId: true, salesOrderId: true, jobcardId: true }, orderBy: { id: "asc" },
      }),
      db.dispatchChallan.findMany({
        where: { status: { in: [...SHIPPED_DISPATCH_STATUSES] }, OR: [{ invoiceId: { in: [...unlinkedIds] } }, ...(unlinkedDispatchIds.length ? [{ id: { in: unlinkedDispatchIds } }] : [])] },
        select: { id: true, invoiceId: true, salesOrderId: true, jobcardId: true }, orderBy: { id: "asc" },
      }),
    ])
    : [[], []];
  type ChallanLink = { salesOrderId: number | null; jobcardId: number | null };
  const linksOf = new Map<number, ChallanLink[]>();
  const addLink = (invoiceId: number, l: ChallanLink) => linksOf.set(invoiceId, [...(linksOf.get(invoiceId) ?? []), l]);
  for (const d of dlcLinks) if (d.invoiceId !== null) addLink(d.invoiceId, d);
  for (const c of dispatchLinks) {
    const of = new Set(unlinked.filter((i) => i.dispatchId === c.id).map((i) => i.id));
    if (c.invoiceId !== null && unlinkedIds.has(c.invoiceId)) of.add(c.invoiceId);
    for (const invoiceId of of) addLink(invoiceId, c);
  }
  // The project of the invoice's sales order wins (one live project per order), else its jobcard's;
  // an unlinked invoice goes to the order of its challans, else its own or its challans' jobcard.
  const orderIds = [...new Set([...invoices.map((i) => i.salesOrderId), ...[...linksOf.values()].flat().map((l) => l.salesOrderId)].filter((x): x is number => x !== null))];
  const soProjects = orderIds.length
    ? await db.project.findMany({ where: { salesOrderId: { in: orderIds } }, select: { id: true, salesOrderId: true, status: true }, orderBy: { id: "asc" } })
    : [];
  const soOwner = new Map<number, number>();
  for (const p of soProjects) if (p.status !== "CANCELLED" && !soOwner.has(p.salesOrderId!)) soOwner.set(p.salesOrderId!, p.id);
  for (const p of soProjects) if (!soOwner.has(p.salesOrderId!)) soOwner.set(p.salesOrderId!, p.id);
  const viaJobcard = (jobcardId: number | null) => (jobcardId !== null ? jcProject.get(jobcardId) : undefined);
  const ownerOf = new Map<number, number>();
  for (const inv of invoices) {
    let pid: number | undefined;
    if (inv.salesOrderId !== null) {
      pid = soOwner.get(inv.salesOrderId) ?? viaJobcard(inv.jobcardId);
    } else {
      const links = linksOf.get(inv.id) ?? [];
      pid = links.map((l) => (l.salesOrderId !== null ? soOwner.get(l.salesOrderId) : undefined)).find((x) => x !== undefined)
        ?? viaJobcard(inv.jobcardId)
        ?? links.map((l) => viaJobcard(l.jobcardId)).find((x) => x !== undefined);
    }
    if (pid !== undefined && idSet.has(pid)) ownerOf.set(inv.id, pid);
  }
  const invIds = [...ownerOf.keys()];
  if (!invIds.length) return;
  const invById = new Map(invoices.map((i) => [i.id, i]));
  const [returns, notes] = await Promise.all([
    db.salesReturn.findMany({
      where: { invoiceId: { in: invIds }, status: "PROCESSED" },
      select: { id: true, number: true, date: true, status: true, invoiceId: true, subtotal: true, discount: true },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    }),
    db.creditDebitNote.findMany({
      where: { refType: "INVOICE", refId: { in: invIds }, status: "POSTED" },
      select: { id: true, number: true, date: true, status: true, kind: true, refId: true, amount: true, subtotal: true, cgst: true, sgst: true, igst: true, roundOff: true },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    }),
  ]);
  for (const inv of invoices) {
    const pid = ownerOf.get(inv.id);
    if (pid === undefined) continue;
    const c = out.get(pid)!;
    const amount = round2(num(inv.subtotal) - num(inv.discount));
    c.revenue.invoiced = round2(c.revenue.invoiced + amount);
    c.revenue.lines.push({ kind: "INVOICE", id: inv.id, number: inv.number, href: `/invoices/${inv.id}`, date: isoOf(inv.date), status: inv.status, amount, invoiceNo: null });
  }
  for (const r of returns) {
    const pid = ownerOf.get(r.invoiceId);
    if (pid === undefined) continue;
    const c = out.get(pid)!;
    const amount = round2(num(r.subtotal) - num(r.discount));
    c.revenue.returns = round2(c.revenue.returns + amount);
    c.revenue.lines.push({ kind: "RETURN", id: r.id, number: r.number, href: `/sales-returns/${r.id}`, date: isoOf(r.date), status: r.status, amount: -amount, invoiceNo: invById.get(r.invoiceId)?.number ?? null });
  }
  for (const n of notes) {
    const pid = n.refId !== null ? ownerOf.get(n.refId) : undefined;
    if (pid === undefined) continue;
    const c = out.get(pid)!;
    const t = noteTaxable(n);
    if (n.kind === "CREDIT") c.revenue.creditNotes = round2(c.revenue.creditNotes + t);
    else c.revenue.debitNotes = round2(c.revenue.debitNotes + t);
    c.revenue.lines.push({
      kind: n.kind === "CREDIT" ? "CREDIT_NOTE" : "DEBIT_NOTE", id: n.id, number: n.number, href: `/credit-notes?q=${encodeURIComponent(n.number)}`, date: isoOf(n.date), status: n.status,
      amount: n.kind === "CREDIT" ? -t : t, invoiceNo: n.refId !== null ? invById.get(n.refId)?.number ?? null : null,
    });
  }
  for (const c of out.values()) c.revenue.net = netRevenue(c.revenue);
}

/**
 * Every head, revenue and commitment for a list of projects, in batched queries. `detail` keeps the
 * material / labour / other lines from projectCosts (the sheet); the list only needs totals.
 */
async function collect(projects: ProjectKey[], db: DbClient, detail: boolean): Promise<{ map: Map<number, Collected>; base: CostDetail; jcProject: Map<number, number> }> {
  const map = new Map<number, Collected>(projects.map((p) => [p.id, emptyCollected()]));
  const keys = projects.map((p) => ({ id: p.id, code: p.code }));
  const [base, jcProject] = await Promise.all([projectCosts(keys, db, detail), jobcardsOfProjects(keys, db)]);
  for (const p of projects) {
    const a = base.actuals.get(p.id) ?? null;
    const c = map.get(p.id)!;
    c.actuals = a;
    c.material = round2(a?.material ?? 0);
    c.labour = round2(a?.labour ?? 0);
    c.other = round2(a?.other ?? 0);
  }
  await collectMachine(jcProject, map, db);
  await collectSubcontract(projects, jcProject, map, db);
  await collectRevenue(projects, jcProject, map, db);
  return { map, base, jcProject };
}

function headsOf(c: Collected, overheadPct: number): HeadAmounts {
  const h = emptyHeads();
  h.material = c.material;
  h.labour = c.labour;
  h.machine = c.machine.total;
  h.subcontract = c.subcontract.total;
  h.other = c.other;
  h.overhead = overheadOf(c.labour, c.machine.total, overheadPct);
  return h;
}

function budgetOf(p: { budgetMaterial: unknown; budgetLabour: unknown; budgetMachine: unknown; budgetOther: unknown; budgetOverhead: unknown }): HeadBudget {
  return {
    material: round2(num(p.budgetMaterial)),
    labour: round2(num(p.budgetLabour)),
    machine: round2(num(p.budgetMachine)),
    other: round2(num(p.budgetOther)),
    overhead: round2(num(p.budgetOverhead)),
  };
}

/* ───────── the list ───────── */

const LIST_SELECT = {
  id: true, code: true, name: true, status: true, salesOrderId: true, contractValue: true, managerId: true, createdById: true,
  budgetMaterial: true, budgetLabour: true, budgetMachine: true, budgetOther: true, budgetOverhead: true,
  submittedAt: true, approvedAt: true, rejectedAt: true, closedAt: true,
  party: { select: { name: true } }, manager: { select: { name: true } },
  phases: { select: { id: true, status: true, progressPct: true } },
  tasks: { select: { status: true, plannedHours: true, phaseId: true } },
} as const satisfies Prisma.ProjectSelect;

/** Profitability rows of the projects the caller may cost (newest first). */
export async function projectCostRows(user: SessionUser, where: Prisma.ProjectWhereInput = {}, db: DbClient = prisma): Promise<ProjectCostRow[]> {
  assertModule(user);
  const projects = await db.project.findMany({ where: { AND: [where, costingScope(user)] }, select: LIST_SELECT, orderBy: { id: "desc" } });
  if (!projects.length) return [];
  const { overheadPct } = await getControls(db);
  const { map } = await collect(projects.map((p) => ({ id: p.id, code: p.code, salesOrderId: p.salesOrderId })), db, false);
  return projects.map((p) => {
    const c = map.get(p.id)!;
    const heads = headsOf(c, overheadPct);
    const totalCost = totalOfHeads(heads);
    const budget = budgetTotal(budgetOf(p));
    const revenue = c.revenue.net;
    const profit = round2(revenue - totalCost);
    const stage = projectStage(p);
    return {
      id: p.id, code: p.code, name: p.name, customer: p.party?.name ?? "Internal", manager: p.manager?.name ?? "-",
      status: p.status, stage, stageLabel: PROJECT_STAGE_LABELS[stage],
      contractValue: round2(num(p.contractValue)), revenue,
      material: heads.material, labour: heads.labour, machine: heads.machine, subcontract: heads.subcontract, other: heads.other, overhead: heads.overhead,
      totalCost, budget, usedPct: pctOf(totalCost, budget), profit, marginPct: marginPct(profit, revenue), committed: c.commitments.committed,
      progress: projectProgress(p.status, p.phases, p.tasks.map((t) => ({ status: t.status, plannedHours: t.plannedHours === null ? null : num(t.plannedHours), phaseId: t.phaseId }))),
      marginBand: marginBand(revenue, profit),
    };
  });
}

/* ───────── the sheet ───────── */

const SHEET_SELECT = {
  ...LIST_SELECT,
  startDate: true, endDate: true, revisedEndDate: true, baselineBudget: true, baselineLockedAt: true,
  salesOrder: { select: { number: true } },
} as const satisfies Prisma.ProjectSelect;

/**
 * The full cost sheet of one project (404 when it does not exist). No access check: callers go through
 * getCostSheet (API) or assertCostingAccess (pages). `showRates` keeps each person's labour cost.
 */
export async function costSheet(projectId: number, db: DbClient = prisma, opts: { showRates?: boolean } = {}): Promise<CostSheet> {
  const p = await db.project.findUnique({ where: { id: projectId }, select: SHEET_SELECT });
  if (!p) throw new HttpError("Project not found", 404);
  const showRates = opts.showRates !== false;
  const { overheadPct } = await getControls(db);
  const { map, base, jcProject } = await collect([{ id: p.id, code: p.code, salesOrderId: p.salesOrderId }], db, true);
  const c = map.get(p.id)!;
  const heads = headsOf(c, overheadPct);
  const totalCost = totalOfHeads(heads);
  const budget = budgetOf(p);
  const baseline = p.baselineLockedAt ? parseBaselineBudget(p.baselineBudget) : null;
  const revenue = c.revenue;
  const profit = round2(revenue.net - totalCost);
  const contractValue = round2(num(p.contractValue));
  const stage = projectStage(p);
  const jcIds = [...jcProject.keys()];
  const warnings = [...c.warnings];
  const a = c.actuals;
  if (a && a.unvaluedItems > 0) warnings.push(`${a.unvaluedItems} issued item${a.unvaluedItems === 1 ? " has" : "s have"} no rate (no accepted GRN, purchase rate or standard cost) and count${a.unvaluedItems === 1 ? "s" : ""} as ₹0 in material.`);
  if (a && a.uncostedHours > 0) warnings.push(`${a.uncostedHours} approved labour hour${a.uncostedHours === 1 ? " carries" : "s carry"} no cost rate (₹0).`);
  if (c.machine.uncostedHours > 0) warnings.push(`${c.machine.uncostedHours} machine hour${c.machine.uncostedHours === 1 ? " has" : "s have"} no machine hour rate or work-centre cost per hour (₹0). Set the rate on the machine or its work centre.`);

  /* material, labour, other lines */
  const material: MaterialCostLine[] = base.material.filter((l) => l.projectId === p.id).map((l) => ({
    itemId: l.itemId, itemCode: l.itemCode, itemName: l.itemName, uom: l.uom, qty: l.qty, rate: l.rate, value: l.value,
    source: l.source, docId: l.docId, docNo: l.docNo, jobcardId: l.jobcardId, jobcardNo: l.jobcardNo,
  }));
  const labour: LabourCostLine[] = base.labour.filter((l) => l.projectId === p.id).map((l) => ({
    userId: l.userId, name: l.userName, approvedHours: l.approvedHours, pendingHours: l.pendingHours, cost: showRates ? l.cost : null,
  }));
  const other: OtherCostLine[] = base.other.filter((l) => l.projectId === p.id).map((l) => ({
    id: l.id, number: l.number, date: l.date, category: l.category, description: l.description, amount: l.amount,
  }));

  /* jobcards: production progress and standard vs actual material */
  const jobcards = jcIds.length
    ? await db.jobcard.findMany({
      where: { id: { in: jcIds } },
      select: {
        id: true, number: true, status: true, itemId: true, itemDescription: true, qtyOrdered: true, qtyProduced: true, bomId: true,
        bom: { select: { id: true, code: true } },
        batches: { select: { id: true, status: true, itemId: true, bomId: true, qtyProduced: true, reworkOfBatchId: true, bom: { select: { id: true, code: true } } }, orderBy: { id: "asc" } },
        issueSlips: { where: { bomId: { not: null }, status: { not: "CANCELLED" } }, select: { bomId: true, bom: { select: { id: true, code: true } } }, orderBy: { id: "asc" }, take: 1 },
      },
      orderBy: { id: "asc" },
    })
    : [];
  const live = jobcards.filter((j) => j.status !== "CANCELLED");
  const firstPassBatches = live.flatMap((j) => j.batches.filter((b) => b.status === "COMPLETED" && b.reworkOfBatchId === null && (j.itemId === null || b.itemId === j.itemId)));
  const scrapped = await qcScrapByBatch(db, firstPassBatches.map((b) => b.id));
  const producedOf = (j: (typeof live)[number]): number => {
    const own = j.batches.filter((b) => b.status === "COMPLETED" && b.reworkOfBatchId === null && (j.itemId === null || b.itemId === j.itemId));
    if (!own.length) return round3(Math.max(0, num(j.qtyProduced)));
    return round3(own.reduce((s, b) => s + Math.max(0, num(b.qtyProduced) - (scrapped.get(b.id) ?? 0)), 0));
  };
  const ordered = round3(live.reduce((s, j) => s + Math.max(0, num(j.qtyOrdered)), 0));
  const produced = round3(live.reduce((s, j) => s + Math.min(Math.max(0, num(j.qtyOrdered)), producedOf(j)), 0));

  const materialByJc = new Map<number, number>();
  for (const l of material) materialByJc.set(l.jobcardId, round2((materialByJc.get(l.jobcardId) ?? 0) + l.value));
  const bomOf = (j: (typeof live)[number]) => j.bom ?? j.batches.find((b) => b.status === "COMPLETED" && b.bom)?.bom ?? j.batches.find((b) => b.bom)?.bom ?? j.issueSlips[0]?.bom ?? null;
  const bomIds = [...new Set(live.map(bomOf).filter((b): b is { id: number; code: string } => b !== null).map((b) => b.id))];
  const bomRows = bomIds.length ? await db.bom.findMany({ where: { id: { in: bomIds } }, select: { id: true, status: true, standardCostPerUnit: true } }) : [];
  const frozen = new Map<number, number>();
  for (const b of bomRows) {
    const f = num(b.standardCostPerUnit);
    if ((b.status === "APPROVED" || b.status === "SUPERSEDED") && f > 0) frozen.set(b.id, round2(f));
  }
  const needRollup = bomIds.some((id) => !frozen.has(id));
  const rollup = needRollup ? await computeBomCosts(db) : null;
  const stdRows: StandardVsActualRow[] = [];
  for (const j of live) {
    const bom = bomOf(j);
    const made = producedOf(j);
    const actual = materialByJc.get(j.id) ?? 0;
    if (!bom && actual <= EPS && made <= EPS) continue;
    let perUnit = 0;
    let costBasis: StandardVsActualRow["costBasis"] = "NONE";
    if (bom) {
      if (frozen.has(bom.id)) { perUnit = frozen.get(bom.id)!; costBasis = "FROZEN"; }
      else { perUnit = round2(rollup?.get(bom.id)?.perUnit ?? 0); costBasis = "ROLLUP"; }
    }
    const standard = round2(perUnit * made);
    const variance = round2(actual - standard);
    stdRows.push({
      jobcardId: j.id, jobcardNo: j.number, item: j.itemDescription, bomId: bom?.id ?? null, bomCode: bom?.code ?? null, costBasis,
      standardPerUnit: perUnit, produced: made, standard, actual: round2(actual), variance, variancePct: standard > EPS ? Math.round((variance / standard) * 1000) / 10 : null,
    });
  }
  const stdTotal = round2(stdRows.reduce((s, r) => s + r.standard, 0));
  const stdActual = round2(stdRows.reduce((s, r) => s + r.actual, 0));

  /* open material-requirement shortages */
  const mrs = await db.materialRequirement.findMany({
    where: { status: { in: [...OPEN_MR_STATUSES] }, OR: [{ projectId: p.id }, ...(jcIds.length ? [{ jobcardId: { in: jcIds } }] : [])] },
    select: {
      id: true, number: true, status: true, jobcard: { select: { number: true } },
      lines: {
        where: { shortQty: { gt: 0 } },
        select: {
          itemId: true, requiredQty: true, reservedQty: true, issuedQty: true, shortQty: true,
          item: { select: { code: true, name: true, uom: { select: { code: true } } } },
          requisitionLine: { select: { requisition: { select: { id: true, number: true, status: true } } } },
        },
        orderBy: { id: "asc" },
      },
    },
    orderBy: { id: "asc" },
  });
  const shortItems = mrs.flatMap((m) => m.lines.map((l) => l.itemId));
  const shortRates = shortItems.length ? await itemRates(shortItems, db) : new Map<number, number>();
  const mrShortages: MrShortageLine[] = mrs.flatMap((m) => m.lines.map((l) => {
    const shortQty = round3(num(l.shortQty));
    const req = l.requisitionLine?.requisition ?? null;
    return {
      requirementId: m.id, requirementNo: m.number, status: m.status, jobcardNo: m.jobcard?.number ?? null,
      itemId: l.itemId, itemCode: l.item.code, itemName: l.item.name, uom: l.item.uom?.code ?? null,
      requiredQty: round3(num(l.requiredQty)), reservedQty: round3(num(l.reservedQty)), issuedQty: round3(num(l.issuedQty)), shortQty,
      value: round2(shortQty * (shortRates.get(l.itemId) ?? 0)),
      indentNo: req?.number ?? null, indentId: req?.id ?? null, indentStatus: req?.status ?? null,
    };
  }));

  const overheadBase = round2(heads.labour + heads.machine);
  const progressPct = projectProgress(p.status, p.phases, p.tasks.map((t) => ({ status: t.status, plannedHours: t.plannedHours === null ? null : num(t.plannedHours), phaseId: t.phaseId })));
  const budgetWithTotal = { ...budget, total: budgetTotal(budget) };
  return {
    project: {
      id: p.id, code: p.code, name: p.name, status: p.status, stage, stageLabel: PROJECT_STAGE_LABELS[stage],
      partyName: p.party?.name ?? null, managerName: p.manager?.name ?? null, salesOrderId: p.salesOrderId, salesOrderNo: p.salesOrder?.number ?? null,
      startDate: isoOf(p.startDate) || null, endDate: isoOf(p.endDate) || null, revisedEndDate: isoOf(p.revisedEndDate) || null,
      contractValue, closedAt: p.closedAt ? p.closedAt.toISOString() : null,
    },
    overheadPct,
    heads,
    totalCost,
    budget: budgetWithTotal,
    baseline,
    budgetRows: costBudgetRows(budget, heads, baseline),
    revenue: { ...revenue, lines: [...revenue.lines] },
    profit,
    marginPct: marginPct(profit, revenue.net),
    contractMargin: contractValue > 0 ? round2(contractValue - totalCost) : null,
    contractMarginAfterCommitments: contractValue > 0 ? round2(contractValue - totalCost - c.commitments.committed) : null,
    commitments: c.commitments,
    material: { total: heads.material, unvaluedItems: a?.unvaluedItems ?? 0, lines: material },
    labour: {
      total: heads.labour, approvedHours: a?.approvedHours ?? 0, pendingHours: a?.pendingHours ?? 0, uncostedHours: a?.uncostedHours ?? 0,
      showRates, lines: labour,
    },
    machine: c.machine,
    subcontract: c.subcontract,
    other: { total: heads.other, lines: other },
    overhead: { pct: overheadPct, base: overheadBase, total: heads.overhead },
    progress: {
      pct: progressPct,
      production: { ordered, produced, pct: pctOf(produced, ordered) },
      billingPct: pctOf(revenue.net, contractValue),
      costUsedPct: pctOf(totalCost, budgetWithTotal.total),
    },
    mrShortages: { value: round2(mrShortages.reduce((s, l) => s + l.value, 0)), lines: mrShortages },
    standardVsActual: { standard: stdTotal, actual: stdActual, variance: round2(stdActual - stdTotal), rows: stdRows },
    warnings,
    generatedAt: new Date().toISOString(),
  };
}

/** The cost sheet for a user: module + row scope (403 / 404); individual labour cost for managers only. */
export async function getCostSheet(projectId: number, user: SessionUser, db: DbClient = prisma): Promise<CostSheet> {
  const { manage } = await assertCostingAccess(projectId, user, db);
  return costSheet(projectId, db, { showRates: manage });
}

/* ───────── HTTP ───────── */

const LIST_QUERY = z.object({
  q: z.string().trim().max(80, "Search text is too long (80 characters at most)"),
  status: z.array(z.enum(PROJECT_STATUSES, { error: `Status must be one of ${PROJECT_STATUSES.join(", ")}` })).max(PROJECT_STATUSES.length),
});

/** ?q= (code, name, customer) &status=ACTIVE,ON_HOLD — 400 on an unknown status or an over-long search. */
export function costListWhere(sp: URLSearchParams): Prisma.ProjectWhereInput {
  const parsed = LIST_QUERY.safeParse({
    q: sp.get("q") ?? "",
    status: [...new Set((sp.get("status") ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))],
  });
  if (!parsed.success) throw new HttpError(parsed.error.issues[0]?.message ?? "Invalid filter", 400);
  const { q, status } = parsed.data;
  const and: Prisma.ProjectWhereInput[] = [];
  if (status.length) and.push({ status: { in: status } });
  if (q) and.push({ OR: [{ code: { contains: q } }, { name: { contains: q } }, { party: { is: { name: { contains: q } } } }] });
  return and.length ? { AND: and } : {};
}

export async function listProjectCostsResponse(sp: URLSearchParams, user: SessionUser): Promise<Response> {
  return ok(await projectCostRows(user, costListWhere(sp)));
}

export async function costSheetResponse(projectId: number, user: SessionUser): Promise<Response> {
  return ok(await getCostSheet(projectId, user));
}
