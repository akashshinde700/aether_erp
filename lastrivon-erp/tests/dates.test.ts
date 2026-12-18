import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { businessDay, fmtDate, fmtDateTime, todayISO } from "../src/lib/format";
import { dateOf } from "../src/lib/api";

describe("business-day dates (IST) stay consistent on UTC servers", () => {
  it("uses the IST calendar day, not the UTC one", () => {
    // 19:00 UTC on 17 Dec is 00:30 IST on 18 Dec
    assert.equal(todayISO(new Date("2026-12-17T19:00:00Z")), "2026-12-18");
    assert.equal(todayISO(new Date("2026-12-18T10:00:00Z")), "2026-12-18");
  });

  it("stores today's movements at the same instant as documents dated today", () => {
    const at = new Date("2026-12-18T06:45:00Z"); // mid-morning in India
    assert.equal(businessDay(at).toISOString(), "2026-12-18T00:00:00.000Z");
    assert.equal(businessDay(at).getTime(), dateOf("2026-12-18").getTime());
  });

  it("formats dates and times in IST regardless of the server timezone", () => {
    assert.equal(fmtDate("2026-12-17T19:00:00Z"), "18 Dec 2026");
    assert.match(fmtDateTime("2026-12-17T19:00:00Z"), /18 Dec 2026.*12:30/i);
  });
});
