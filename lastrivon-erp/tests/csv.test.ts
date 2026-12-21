import test from "node:test";
import assert from "node:assert/strict";
import { csvCell, buildCsv } from "../src/lib/csv";

test("CSV neutralizes spreadsheet formula prefixes while retaining signed numeric values", () => {
  for (const value of ["=1+1", "+cmd", "-cmd", "@SUM(A1:A2)", "  =1+1", "\t=1+1", "\r=1+1"]) {
    assert.ok(csvCell(value).startsWith("\"'"), `formula-looking value should be quoted and neutralized: ${JSON.stringify(value)}`);
  }
  assert.equal(csvCell(-42.5), "\"-42.5\"");
  assert.equal(csvCell("-42.50"), "\"-42.50\"");
});

test("CSV follows RFC 4180 quote escaping and retains header/data fields", () => {
  assert.equal(buildCsv(["Name", "Amount"], [["Valve, \"DN40\"", 120]]), '"Name","Amount"\n"Valve, ""DN40""","120"');
});
