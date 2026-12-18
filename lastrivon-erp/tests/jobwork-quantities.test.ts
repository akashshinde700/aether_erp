import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isJobworkLineComplete, jobworkAccountedQty, jobworkPendingQty, jobworkReturnedRemaining } from "../src/lib/jobworkQuantities";
import { computeJobworkTransactionPending } from "../src/lib/jobworkTransaction";

describe("jobwork quantity semantics", () => {
  it("counts good, used and rejected once; rejected return is a subset", () => {
    const line = { qtySent: 100, qtyUsed: 60, qtyReceived: 30, qtyRejected: 4, qtyReturned: 2 };
    assert.equal(jobworkAccountedQty(line), 94);
    assert.equal(jobworkPendingQty(line), 6);
    assert.equal(jobworkReturnedRemaining(line), 2);
    assert.equal(isJobworkLineComplete(line), false);
  });

  it("does not subtract returned twice or count rejected as good output", () => {
    const line = { qtySent: 10, qtyUsed: 2, qtyReceived: 6, qtyRejected: 2, qtyReturned: 2 };
    assert.equal(jobworkPendingQty(line), 0);
    assert.equal(jobworkReturnedRemaining(line), 0);
    assert.equal(isJobworkLineComplete(line), true);
    assert.equal(jobworkPendingQty({ ...line, qtyReceived: 5, qtyReturned: 0 }), 1);
  });

  it("handles decimal rounding and invalid numeric input without NaN", () => {
    assert.equal(jobworkPendingQty({ qtySent: 1, qtyUsed: 0.333, qtyReceived: 0.333, qtyRejected: 0.333, qtyReturned: 0 }), 0.001);
    assert.equal(jobworkPendingQty({ qtySent: Number.NaN, qtyUsed: 0, qtyReceived: 0, qtyRejected: 0 }), 0);
    assert.equal(isJobworkLineComplete({ qtySent: 0, qtyUsed: 0, qtyReceived: 0, qtyRejected: 0 }), false);
  });

  it("derives linked pending from actual rows and excludes draft/cancelled documents", () => {
    const result = computeJobworkTransactionPending({
      inwardMovements: [{ id: 11, kind: "IN", qty: 100, itemId: 5, itemDescription: "Material", uom: "NOS", lotBatchNo: "L1" }],
      jobcards: [{
        id: 21, number: "JC-21", status: "IN_PROGRESS", workStatus: "IN_PROGRESS", qtyOrdered: 100, qtyProduced: 40,
        inwardMovementId: 11, operations: [{ status: "IN_PROGRESS" }], operationTasks: [{ status: "SUBMITTED" }],
      }],
      dispatches: [
        { id: 31, number: "DC-DRAFT", status: "DRAFT", jobcardId: 21, lines: [{ itemId: 5, qty: 40 }] },
        { id: 32, number: "DC-VALID", status: "DISPATCHED", jobcardId: 21, lines: [{ itemId: 5, qty: 60 }] },
        { id: 33, number: "DC-CANCELLED", status: "CANCELLED", jobcardId: 21, lines: [{ itemId: 5, qty: 100 }] },
      ],
      invoices: [
        { id: 41, number: "INV-DRAFT", status: "DRAFT", partyId: 1, jobcardId: 21, lines: [{ itemId: 5, qty: 80 }] },
        { id: 42, number: "INV-VALID", status: "ISSUED", partyId: 1, jobcardId: 21, lines: [{ itemId: 5, qty: 20 }] },
        { id: 43, number: "INV-CANCELLED", status: "CANCELLED", partyId: 1, jobcardId: 21, lines: [{ itemId: 5, qty: 100 }] },
      ],
    });
    assert.equal(result.totals.processedQty, 40);
    assert.equal(result.totals.dispatchedQty, 60);
    assert.equal(result.totals.invoicedQty, 20);
    assert.equal(result.totals.inwardPendingQty, 60);
    assert.equal(result.totals.outwardPendingQty, 0);
    assert.equal(result.totals.billingPendingQty, 40);
    assert.equal(result.transactionStatus, "OPEN");
    assert.equal(result.billingStatus, "PARTIALLY_BILLED");
    assert.equal(result.jobcards[0].pending, true);
  });

  it("marks a cancelled Jobcard closed without hiding its unprocessed inward balance", () => {
    const result = computeJobworkTransactionPending({
      inwardMovements: [{ id: 1, kind: "IN", qty: 10 }],
      jobcards: [{ id: 2, number: "JC-CANCELLED", status: "CANCELLED", workStatus: "IN_PROGRESS", qtyOrdered: 10, qtyProduced: 0, inwardMovementId: 1 }],
      dispatches: [], invoices: [],
    });
    assert.equal(result.jobcards[0].pending, false);
    assert.equal(result.jobcards[0].status, "CANCELLED");
    assert.equal(result.totals.inwardPendingQty, 10, "the unprocessed inward balance remains visible");
  });
});
