import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isJobworkLineComplete, jobworkAccountedQty, jobworkPendingQty, jobworkReturnedRemaining } from "../src/lib/jobworkQuantities";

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
});
