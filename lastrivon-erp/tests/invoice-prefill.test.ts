import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isInvoiceableSalesOrder, remainingInvoiceLines } from "../src/lib/invoicePrefill";

describe("invoice-from-sales-order prefill", () => {
  it("prefills ordered quantity when nothing has been invoiced", () => {
    const lines = remainingInvoiceLines(
      [{ itemId: 1, description: "Shaft", qty: 10, rate: 50 }, { itemId: 2, description: "Bush", qty: "4", rate: "12.5" }],
      [],
    );
    assert.deepEqual(lines, [
      { itemId: 1, description: "Shaft", qty: 10, rate: 50 },
      { itemId: 2, description: "Bush", qty: 4, rate: 12.5 },
    ]);
  });

  it("subtracts already invoiced quantity and drops fully billed lines", () => {
    const lines = remainingInvoiceLines(
      [{ itemId: 1, qty: 10, rate: 50 }, { itemId: 2, qty: 4, rate: 10 }],
      [{ itemId: 1, qty: 6 }, { itemId: 2, qty: 4 }],
    );
    assert.deepEqual(lines, [{ itemId: 1, description: "", qty: 4, rate: 50 }]);
  });

  it("consumes invoiced quantity across repeated item lines in order", () => {
    const lines = remainingInvoiceLines(
      [{ itemId: 7, qty: 5, rate: 1 }, { itemId: 7, qty: 5, rate: 2 }],
      [{ itemId: 7, qty: 3 }, { itemId: 7, qty: 4.5 }],
    );
    assert.deepEqual(lines, [{ itemId: 7, description: "", qty: 2.5, rate: 2 }]);
  });

  it("returns nothing for a fully invoiced order", () => {
    assert.deepEqual(remainingInvoiceLines([{ itemId: 1, qty: 2 }], [{ itemId: 1, qty: 2.0001 }]), []);
  });

  it("matches the API's sales-order status gate", () => {
    assert.equal(isInvoiceableSalesOrder("DRAFT"), false);
    assert.equal(isInvoiceableSalesOrder("CANCELLED"), false);
    assert.equal(isInvoiceableSalesOrder("CONFIRMED"), true);
    assert.equal(isInvoiceableSalesOrder("PROCESSING"), true);
  });
});
