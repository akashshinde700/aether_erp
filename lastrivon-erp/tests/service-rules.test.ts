import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SLA_HOURS, billingSummary, callActionBlocker, callActions, contractDisplayStatus, coverageOf, defaultContractEnd, fmtMinutes,
  hoursBetween, istInstant, mayActOnCall, nextStatus, renewalDates, serviceChargeDescription, serviceInvoiceBody,
  slaDueAfterPriorityChange, slaDueAt, slaStatus, sparesChargeableFor, type CallState, type ContractLike, type CoverageInput,
} from "../src/components/service/meta";

const H = 3_600_000;

describe("service calls: SLA", () => {
  it("uses the priority targets URGENT 4 h, HIGH 24 h, MEDIUM 48 h, LOW 96 h", () => {
    assert.deepEqual({ ...SLA_HOURS }, { URGENT: 4, HIGH: 24, MEDIUM: 48, LOW: 96 });
    const opened = new Date("2026-12-24T04:30:00.000Z");
    assert.equal(slaDueAt(opened, "URGENT").toISOString(), "2026-12-24T08:30:00.000Z");
    assert.equal(slaDueAt(opened, "HIGH").toISOString(), "2026-12-25T04:30:00.000Z");
    assert.equal(slaDueAt(opened, "MEDIUM").toISOString(), "2026-12-26T04:30:00.000Z");
    assert.equal(slaDueAt(opened, "LOW").toISOString(), "2026-12-28T04:30:00.000Z");
    assert.equal(slaDueAt(opened, "bogus").toISOString(), "2026-12-26T04:30:00.000Z", "unknown priority falls back to MEDIUM");
  });

  it("keeps the clock start when the priority changes", () => {
    const opened = new Date("2026-12-24T04:30:00.000Z");
    const due = slaDueAt(opened, "MEDIUM");
    assert.equal(slaDueAfterPriorityChange(due, opened, "MEDIUM", "URGENT").toISOString(), "2026-12-24T08:30:00.000Z");
    // after a reopen the clock restarted at R: the change keeps R, not the original logging time
    const reopened = new Date("2026-12-27T10:00:00.000Z");
    const reDue = slaDueAt(reopened, "MEDIUM");
    assert.equal(slaDueAfterPriorityChange(reDue, opened, "MEDIUM", "HIGH").toISOString(), "2026-12-28T10:00:00.000Z");
    assert.equal(slaDueAfterPriorityChange(null, opened, "MEDIUM", "LOW").toISOString(), slaDueAt(opened, "LOW").toISOString());
  });

  it("classifies on track, at risk, breached, met, missed and none", () => {
    const now = new Date("2026-12-24T12:00:00.000Z");
    const open = (dueInHours: number, priority = "MEDIUM") => slaStatus({ status: "IN_PROGRESS", priority, slaDueAt: new Date(now.getTime() + dueInHours * H), resolvedAt: null }, now);
    assert.equal(open(10).state, "ON_TRACK");
    assert.equal(open(3).state, "AT_RISK", "last 4 h of a 48 h window");
    assert.equal(open(0.5, "URGENT").state, "AT_RISK", "last quarter of an urgent window");
    assert.equal(open(2, "URGENT").state, "ON_TRACK");
    const late = open(-0.5);
    assert.equal(late.state, "BREACHED");
    assert.equal(late.minutes, 30);
    assert.equal(late.label, "Overdue by 30 m");
    const due = new Date("2026-12-24T10:00:00.000Z");
    assert.equal(slaStatus({ status: "RESOLVED", priority: "HIGH", slaDueAt: due, resolvedAt: new Date("2026-12-24T09:00:00.000Z") }, now).state, "MET");
    const missed = slaStatus({ status: "CLOSED", priority: "HIGH", slaDueAt: due, resolvedAt: new Date("2026-12-24T13:20:00.000Z") }, now);
    assert.equal(missed.state, "MISSED");
    assert.equal(missed.minutes, 200);
    assert.match(missed.label, /3 h 20 m after the SLA/);
    assert.equal(slaStatus({ status: "CANCELLED", priority: "LOW", slaDueAt: due, resolvedAt: null }, now).state, "NONE");
    assert.equal(slaStatus({ status: "OPEN", priority: "LOW", slaDueAt: null, resolvedAt: null }, now).state, "NONE");
    assert.equal(fmtMinutes(45), "45 m");
    assert.equal(fmtMinutes(200), "3 h 20 m");
    assert.equal(fmtMinutes(1500), "1 d 1 h");
  });

  it("works out visit hours on the IST clock", () => {
    const start = istInstant("2026-12-24", "10:00");
    assert.equal(start.toISOString(), "2026-12-24T04:30:00.000Z");
    assert.equal(hoursBetween(start, istInstant("2026-12-24", "12:30")), 2.5);
    assert.equal(hoursBetween(start, istInstant("2026-12-24", "09:00")), 0, "never negative");
  });
});

describe("service calls: coverage", () => {
  const contract = (o: Partial<ContractLike> & Pick<ContractLike, "id" | "contractType">): ContractLike => ({
    number: `AMC-26-0000${o.id}`, status: "ACTIVE", partyId: 1, itemId: null, serialId: null, serialNo: null,
    start: "2026-01-01", end: "2026-12-31", ...o,
  });
  const partyAmc = contract({ id: 1, contractType: "AMC" });
  const itemCamc = contract({ id: 2, contractType: "CAMC", itemId: 7 });
  const serialWarranty = contract({ id: 3, contractType: "WARRANTY", itemId: 7, serialNo: "SN-1" });
  const otherSerial = contract({ id: 4, contractType: "CAMC", serialNo: "SN-9" });
  const cancelled = contract({ id: 5, contractType: "CAMC", status: "CANCELLED", itemId: 8 });
  const all = [partyAmc, itemCamc, serialWarranty, otherSerial, cancelled];
  const input = (o: Partial<CoverageInput> = {}): CoverageInput => ({ partyId: 1, itemId: 7, serialId: null, serialNo: "SN-1", day: "2026-06-01", serialWarrantyUntil: null, ...o });

  it("picks the most specific active contract: serial, then product, then all equipment", () => {
    const bySerial = coverageOf(input(), all);
    assert.equal(bySerial.contract?.id, 3);
    assert.equal(bySerial.underWarranty, true);
    assert.equal(bySerial.labourChargeable, false);
    assert.equal(bySerial.sparesChargeable, false);
    assert.equal(coverageOf(input({ serialNo: "sn-1" }), all).contract?.id, 3, "serials match case-insensitively");

    const byItem = coverageOf(input({ serialNo: null }), all);
    assert.equal(byItem.contract?.id, 2);
    assert.equal(byItem.labourChargeable, false);
    assert.equal(byItem.sparesChargeable, false, "comprehensive AMC covers spares");
    assert.equal(byItem.underWarranty, false);

    const partyWide = coverageOf(input({ itemId: 8, serialNo: null }), all);
    assert.equal(partyWide.contract?.id, 1, "a cancelled product contract is ignored; the party-wide AMC applies");
    assert.equal(partyWide.labourChargeable, false);
    assert.equal(partyWide.sparesChargeable, true, "AMC is labour only — spares are billed");
    assert.match(partyWide.summary, /labour free, spares billed/);
  });

  it("does not cover another serial, another customer or a date outside the period", () => {
    assert.equal(coverageOf(input({ serialNo: "SN-2", itemId: 9 }), [otherSerial]).covered, false, "a contract for SN-9 does not cover SN-2");
    const other = coverageOf(input({ partyId: 2 }), all);
    assert.equal(other.covered, false);
    assert.equal(other.labourChargeable, true);
    assert.equal(other.sparesChargeable, true);
    assert.equal(coverageOf(input({ day: "2027-01-01" }), all).covered, false, "the day after the end date is not covered");
    assert.equal(coverageOf(input({ day: "2026-12-31" }), all).covered, true, "the end date itself is covered");
  });

  it("honours the serial's own warranty", () => {
    const w = coverageOf(input({ partyId: 2, serialWarrantyUntil: "2026-07-01" }), all);
    assert.equal(w.covered, true);
    assert.equal(w.underWarranty, true);
    assert.equal(w.warrantySource, "SERIAL");
    assert.equal(w.sparesChargeable, false);
    const lapsed = coverageOf(input({ partyId: 2, serialWarrantyUntil: "2026-05-31" }), all);
    assert.equal(lapsed.covered, false);
    assert.match(lapsed.summary, /Warranty ended on 2026-05-31/);
    assert.equal(sparesChargeableFor({ underWarranty: false, contractType: "AMC" }), true);
    assert.equal(sparesChargeableFor({ underWarranty: false, contractType: "CAMC" }), false);
    assert.equal(sparesChargeableFor({ underWarranty: true, contractType: null }), false);
  });

  it("shows contract periods, expiry alerts and renewals", () => {
    assert.equal(defaultContractEnd("2026-04-01"), "2027-03-31");
    assert.deepEqual(renewalDates("2026-04-01", "2027-03-31"), { start: "2027-04-01", end: "2028-03-31" });
    assert.deepEqual(renewalDates("2026-01-01", "2026-06-30"), { start: "2026-07-01", end: "2026-12-28" }, "a part-year contract renews for the same number of days");
    const c = { status: "ACTIVE", start: "2026-01-01", end: "2026-12-31" };
    assert.equal(contractDisplayStatus(c, "2026-06-01"), "ACTIVE");
    assert.equal(contractDisplayStatus(c, "2026-12-01"), "EXPIRING", "30 days before the end");
    assert.equal(contractDisplayStatus(c, "2027-01-01"), "EXPIRED");
    assert.equal(contractDisplayStatus(c, "2025-12-31"), "UPCOMING");
    assert.equal(contractDisplayStatus({ ...c, status: "CANCELLED" }, "2026-06-01"), "CANCELLED");
  });
});

describe("service calls: status machine", () => {
  const st = (o: Partial<CallState> = {}): CallState => ({ status: "OPEN", assignedToId: null, billed: false, issuedSpares: 0, waitingSpares: 0, billable: 0, chargeable: false, ...o });

  it("allows only the documented transitions", () => {
    assert.equal(callActionBlocker("assign", st()), null);
    assert.equal(callActionBlocker("start", st()), "Assign an engineer first");
    assert.equal(callActionBlocker("start", st({ status: "ASSIGNED", assignedToId: 4 })), null);
    assert.equal(callActionBlocker("hold", st({ status: "IN_PROGRESS", assignedToId: 4 })), null);
    assert.equal(callActionBlocker("resolve", st({ status: "ON_HOLD", assignedToId: 4 })), "Resume the call before resolving it");
    assert.equal(callActionBlocker("resolve", st({ status: "IN_PROGRESS", assignedToId: null })), "Assign an engineer first");
    assert.equal(callActionBlocker("close", st({ status: "IN_PROGRESS" })), "Resolve the call before closing it");
    assert.equal(callActionBlocker("reopen", st({ status: "OPEN" })), "An open call cannot be reopened");
    assert.equal(callActionBlocker("reopen", st({ status: "CLOSED" })), null);
    assert.equal(callActionBlocker("cancel", st({ status: "RESOLVED" })), "A resolved call cannot be cancelled");
    assert.equal(callActionBlocker("visit", st()), "Assign an engineer before logging a visit");
    assert.equal(callActionBlocker("edit", st({ status: "CLOSED" })), "A closed call cannot be changed");
    assert.equal(callActionBlocker("bill", st({ status: "IN_PROGRESS", chargeable: true })), "Resolve the call before billing it");
  });

  it("guards closing, cancelling and billing with the money and stock rules", () => {
    assert.match(callActionBlocker("close", st({ status: "RESOLVED", billable: 1700, chargeable: true })) ?? "", /Bill the chargeable service \(₹1,700.00\)/);
    assert.match(callActionBlocker("close", st({ status: "RESOLVED", billable: 0, chargeable: true })) ?? "", /no service charge is set/);
    assert.equal(callActionBlocker("close", st({ status: "RESOLVED", billable: 0 })), null, "a free call closes without billing");
    assert.equal(callActionBlocker("close", st({ status: "RESOLVED", billable: 1700, billed: true })), null);
    assert.match(callActionBlocker("close", st({ status: "RESOLVED", waitingSpares: 2 })) ?? "", /Issue or remove the 2 spare lines waiting for stores/, "a spare request left open blocks closing");
    assert.match(callActionBlocker("close", st({ status: "RESOLVED", waitingSpares: 1, billed: true })) ?? "", /the 1 spare line waiting/, "even on a billed call");
    assert.match(callActionBlocker("cancel", st({ status: "IN_PROGRESS", issuedSpares: 1 })) ?? "", /Return the issued spares/);
    assert.equal(callActionBlocker("cancel", st({ status: "IN_PROGRESS", waitingSpares: 3 })), null, "unissued requests do not stop a cancel");
    assert.equal(callActionBlocker("bill", st({ status: "RESOLVED", billable: 500, billed: true })), "The call is already billed");
    assert.equal(callActionBlocker("bill", st({ status: "CLOSED", billable: 0 })), "Nothing on this call is chargeable");
    assert.equal(callActionBlocker("bill", st({ status: "RESOLVED", billable: 0, chargeable: true })), null, "the charge can be entered while billing");
  });

  it("moves to the right next status", () => {
    assert.equal(nextStatus("assign", "OPEN"), "ASSIGNED");
    assert.equal(nextStatus("assign", "REOPENED"), "ASSIGNED");
    assert.equal(nextStatus("assign", "IN_PROGRESS"), "IN_PROGRESS", "reassigning does not restart the work");
    assert.equal(nextStatus("assign", "ON_HOLD"), "ON_HOLD");
    assert.equal(nextStatus("visit", "ASSIGNED"), "IN_PROGRESS", "the first visit starts the work");
    assert.equal(nextStatus("visit", "RESOLVED"), "RESOLVED");
    assert.equal(nextStatus("resume", "ON_HOLD"), "IN_PROGRESS");
    assert.equal(nextStatus("reopen", "CLOSED"), "REOPENED");
  });

  it("lets a read-only engineer work only the calls assigned to them", () => {
    const engineer = { canWrite: false, isAssignee: true, status: "IN_PROGRESS" };
    for (const a of ["start", "hold", "resume", "resolve", "close", "visit", "spares"] as const) assert.equal(mayActOnCall(a, engineer), true, a);
    for (const a of ["edit", "assign", "cancel", "bill"] as const) assert.equal(mayActOnCall(a, engineer), false, a);
    assert.equal(mayActOnCall("reopen", { ...engineer, status: "RESOLVED" }), true);
    assert.equal(mayActOnCall("reopen", { ...engineer, status: "CLOSED" }), false, "only the desk reopens a closed call");
    assert.equal(mayActOnCall("resolve", { canWrite: false, isAssignee: false, status: "IN_PROGRESS" }), false);
    assert.equal(mayActOnCall("cancel", { canWrite: true, isAssignee: false, status: "OPEN" }), true);
    const ui = callActions(st({ status: "RESOLVED", assignedToId: 4, billable: 900, chargeable: true }), { canWrite: false, isAssignee: true, canBill: false });
    assert.equal(ui.close.shown, true);
    assert.match(ui.close.reason ?? "", /Bill the chargeable service/);
    assert.equal(ui.bill.shown, false);
    assert.equal(ui.assign.shown, false);
    const desk = callActions(st({ status: "RESOLVED", assignedToId: 4, billable: 900, chargeable: true }), { canWrite: true, isAssignee: false, canBill: true });
    assert.equal(desk.bill.shown, true);
    assert.equal(desk.bill.reason, null);
    assert.equal(desk.start.shown, false, "not offered on a resolved call");
  });
});

describe("service calls: billing body", () => {
  it("sums chargeable labour and spares only", () => {
    const spares = [
      { id: 1, isChargeable: true, qty: 8, rate: 25, issued: true },
      { id: 2, isChargeable: false, qty: 2, rate: 90, issued: true },
      { id: 3, isChargeable: true, qty: 1, rate: 0, issued: false },
    ];
    const s = billingSummary({ isChargeable: true, serviceCharge: 1500 }, spares);
    assert.equal(s.labour, 1500);
    assert.equal(s.spares, 200);
    assert.equal(s.total, 1700);
    assert.equal(s.chargeableSpares, 2);
    assert.equal(s.unissued, 1);
    assert.equal(s.unpriced, 1);
    assert.equal(billingSummary({ isChargeable: false, serviceCharge: 1500 }, spares).labour, 0, "a covered call bills no labour");
  });

  it("builds the createDoc invoice body: one service-charge line plus the spares", () => {
    const plan = serviceInvoiceBody({
      partyId: 11, callNumber: "SC-26-00004", date: "2026-12-24", dueDate: "2027-01-23",
      labour: { itemId: 90, rate: 1500, gstRate: 18, description: serviceChargeDescription("SC-26-00004", 2, 5.5) },
      spares: [
        { itemId: 31, description: "Stud bolt M16 — spare for SC-26-00004", qty: 8, rate: 25, gstRate: 18 },
        { itemId: 32, description: "zero qty is dropped", qty: 0, rate: 10, gstRate: 18 },
      ],
      context: "FG-PUMP S/N PMP-001",
    });
    assert.equal(plan.subtotal, 1700);
    assert.equal(plan.lines.length, 2);
    const body = plan.body as { partyId: number; date: string; dueDate: string; notes: string; lines: { itemId: number; description: string; qty: number; rate: number; gstRate: number }[] };
    assert.equal(body.partyId, 11);
    assert.equal(body.date, "2026-12-24");
    assert.equal(body.dueDate, "2027-01-23");
    assert.deepEqual(body.lines[0], { itemId: 90, description: "Service charges — SC-26-00004 (2 visits, 5.5 h)", qty: 1, rate: 1500, gstRate: 18 });
    assert.deepEqual(body.lines[1], { itemId: 31, description: "Stud bolt M16 — spare for SC-26-00004", qty: 8, rate: 25, gstRate: 18 });
    assert.match(body.notes, /Against service call SC-26-00004/);
    assert.match(body.notes, /do not dispatch them again/);
    const sparesOnly = serviceInvoiceBody({ partyId: 11, callNumber: "SC-1", date: "2026-12-24", labour: null, spares: [{ itemId: 31, description: "x", qty: 2, rate: 10, gstRate: 18 }] });
    assert.equal(sparesOnly.lines.length, 1);
    assert.equal("dueDate" in sparesOnly.body, false, "no due date → the customer's credit days apply");
    const labourOnly = serviceInvoiceBody({ partyId: 11, callNumber: "SC-1", date: "2026-12-24", labour: { itemId: 90, rate: 800, gstRate: 18, description: "d" }, spares: [] });
    assert.doesNotMatch(String(labourOnly.body.notes), /dispatch/);
  });
});
