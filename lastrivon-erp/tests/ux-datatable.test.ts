import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createElement, Fragment } from "react";
import { csvValue, nodeText, type Col } from "../src/components/DataTable";
import { Badge } from "../src/components/ui";

/** Stand-ins for page components that render their text themselves (no children). */
function Stars(_: { value: number }) { return null; }
function DueChip(_: { date: Date | string | null; today: Date }) { return null; }
function StatusControl(_: { id: number; status: string; name: string; canEdit: boolean }) { return null; }

describe("DataTable cell text (CSV + search)", () => {
  it("reads host elements the way the server renders badges and chips", () => {
    // What <RatingBadge rating="HOT"/> arrives as on the client: a span with its text.
    assert.equal(nodeText(createElement("span", { className: "x" }, "🔥 ", "Hot")), "🔥 Hot");
    assert.equal(nodeText(createElement("span", null, "12 Dec 2026", " · overdue")), "12 Dec 2026 · overdue");
    assert.equal(nodeText(createElement(Fragment, null, createElement("b", null, "A"), createElement("i", null, "B"))), "A B");
  });

  it("prefers visible children over tooltips", () => {
    assert.equal(nodeText(createElement("a", { href: "/crm/leads/1", title: "Open lead" }, "Acme")), "Acme");
    assert.equal(nodeText(createElement("span", { title: "Akash Shinde" })), "Akash Shinde");
  });

  it("falls back to the props of a component element", () => {
    assert.equal(nodeText(createElement(Badge, { status: "IN_PROGRESS" })), "In Progress");
    assert.equal(nodeText(createElement(Badge, { status: "PLAIN", label: "Hot lead" })), "Hot lead");
    assert.equal(nodeText(createElement(Stars, { value: 4 })), "4");
    assert.equal(nodeText(createElement(DueChip, { date: new Date("2026-12-01T00:00:00.000Z"), today: new Date() })), "2026-12-01");
    // An interactive status control (client component): its status, never the record name it carries.
    assert.equal(nodeText(createElement(StatusControl, { id: 3, status: "CONTACTED", name: "Acme Forge Works", canEdit: true })), "Contacted");
  });

  it("handles empty, lazy and odd nodes without throwing", () => {
    assert.equal(nodeText(null), "");
    assert.equal(nodeText(false), "");
    assert.equal(nodeText({ any: "object" }), "");
    const lazy = { $$typeof: Symbol.for("react.lazy"), _payload: null, _init: () => createElement("b", null, "Lazy") };
    assert.equal(nodeText(lazy), "Lazy");
    const pending = { $$typeof: Symbol.for("react.lazy"), _payload: null, _init: () => { throw Promise.resolve(); } };
    assert.equal(nodeText(pending), "");
  });
});

describe("DataTable CSV values", () => {
  type Row = { id: number; status: unknown; statusText: string; due: unknown; dueAt: Date | null; amount: number; note: string };
  const row: Row = {
    id: 1,
    status: createElement("span", null, "Contacted"),
    statusText: "Contacted",
    due: createElement("span", null, "Today"),
    dueAt: new Date("2026-12-24T00:00:00.000Z"),
    amount: 1250.5,
    note: "line one\nline two",
  };

  it("exports the text of rendered cells instead of a blank", () => {
    assert.equal(csvValue(row, { key: "status", label: "Status" }), "Contacted");
    assert.equal(csvValue(row, { key: "due", label: "Due" }), "Today");
  });

  it("uses exportKey and exportValue when given (exportValue wins)", () => {
    assert.equal(csvValue(row, { key: "due", label: "Due", type: "date", exportKey: "dueAt" }), "2026-12-24");
    const col: Col<Row> = { key: "due", label: "Due", exportKey: "statusText", exportValue: (r) => `#${r.id}` };
    assert.equal(csvValue(row, col), "#1");
    const broken: Col<Row> = { key: "due", label: "Due", exportValue: () => { throw new Error("boom"); } };
    assert.equal(csvValue(row, broken), "");
  });

  it("keeps raw numbers, flattens newlines and writes dates as the IST day", () => {
    assert.equal(csvValue(row, { key: "amount", label: "Amount", type: "money" }), 1250.5);
    assert.equal(csvValue(row, { key: "note", label: "Note" }), "line one line two");
    // 20:00 UTC on the 24th is already the 25th in India.
    assert.equal(csvValue({ at: new Date("2026-12-24T20:00:00.000Z") }, { key: "at", label: "At", type: "date" }), "2026-12-25");
    assert.equal(csvValue({ at: "2026-12-24T20:00:00.000Z" }, { key: "at", label: "At", type: "date" }), "2026-12-25");
    assert.equal(csvValue({ at: null }, { key: "at", label: "At", type: "date" }), "");
  });
});
