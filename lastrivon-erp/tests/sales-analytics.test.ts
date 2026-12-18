import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { monthlyNetRevenue } from "../src/lib/salesAnalytics";

const date = (day: string) => new Date(`${day}T12:00:00.000Z`);

describe("monthly net sales revenue", () => {
  it("nets returns in their own month across invoice-month boundaries", () => {
    const rows = monthlyNetRevenue([
      {
        date: date("2026-10-05"), total: 900,
        salesReturns: [{ date: date("2026-11-02"), total: 200, status: "PROCESSED" }],
      },
      {
        date: date("2026-11-05"), total: 1000,
        salesReturns: [{ date: date("2026-12-02"), total: 100, status: "PROCESSED" }],
      },
      {
        date: date("2026-12-05"), total: 500,
        salesReturns: [
          { date: date("2026-12-06"), total: 50, status: "PROCESSED" },
          { date: date("2026-12-07"), total: 999, status: "DRAFT" },
          { date: date("2026-12-08"), total: 999, status: "CANCELLED" },
        ],
      },
    ], 3, date("2026-12-18"));

    assert.deepEqual(rows.map(({ year, month, invoiced, returned, value }) => ({ year, month, invoiced, returned, value })), [
      { year: 2026, month: 9, invoiced: 900, returned: 0, value: 900 },
      { year: 2026, month: 10, invoiced: 1000, returned: 200, value: 800 },
      { year: 2026, month: 11, invoiced: 500, returned: 150, value: 350 },
    ]);
  });

  it("rounds currency to paise and validates the requested window", () => {
    const [current] = monthlyNetRevenue([{
      date: date("2026-12-01"), total: 0.3,
      salesReturns: [{ date: date("2026-12-02"), total: 0.1, status: "PROCESSED" }],
    }], 1, date("2026-12-18"));
    assert.equal(current.value, 0.2);
    assert.throws(() => monthlyNetRevenue([], 0, date("2026-12-18")), RangeError);
    assert.throws(() => monthlyNetRevenue([], 1.5, date("2026-12-18")), RangeError);
  });
});
