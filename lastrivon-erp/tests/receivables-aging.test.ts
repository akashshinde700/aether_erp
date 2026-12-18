import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { buildCsv } from "../src/lib/csv";
import { buildReceivablesAging } from "../src/lib/receivablesAging";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

const admin: SessionUser = { id: 1, email: "aging-admin@test", name: "Aging Admin", role: "ADMIN" };

it("uses one net due-date aging definition for helper, JSON and CSV", async () => {
  const fixed = buildReceivablesAging([
    { id: 1, number: "NOT-DUE", date: "2026-01-01", dueDate: "2026-02-01", total: 100, amountPaid: 0, amountReturned: 0, party: { name: "A" } },
    { id: 2, number: "31-DAYS", date: "2025-12-01", dueDate: "2025-12-31", total: 200, amountPaid: 50, amountReturned: 25, party: { name: "A" } },
    { id: 3, number: "61-DAYS", date: "2025-11-01", dueDate: "2025-12-01", total: 300, amountPaid: 0, amountReturned: 0, party: { name: "B" } },
    { id: 4, number: "FALLBACK", date: "2026-01-15", dueDate: null, total: 400, amountPaid: 100, amountReturned: 400, party: { name: "B" } },
  ], new Date("2026-01-31T00:00:00.000Z"));
  assert.equal(fixed.rows.find((row) => row.number === "NOT-DUE")?.bucket, "0-30");
  assert.equal(fixed.rows.find((row) => row.number === "31-DAYS")?.bucket, "31-60");
  assert.equal(fixed.rows.find((row) => row.number === "31-DAYS")?.outstanding, 125);
  assert.equal(fixed.rows.find((row) => row.number === "61-DAYS")?.bucket, "61-90");
  assert.equal(fixed.rows.some((row) => row.number === "FALLBACK"), false, "fully returned invoices are excluded");
  assert.equal(fixed.grand, 525);

  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { receivablesAging } = await import("../src/server/api/reports");
    const party = await prisma.party.create({ data: { code: "AGING", name: "=1+1", type: "CUSTOMER", stateCode: 27 } });
    const date = new Date("2026-01-01T00:00:00.000Z");
    await prisma.salesInvoice.create({ data: {
      number: "INV-OPEN", date, dueDate: new Date("2026-01-11T00:00:00.000Z"), partyId: party.id,
      status: "PARTIALLY_RETURNED", total: 1000, amountPaid: 200, amountReturned: 100,
    } });
    await prisma.salesInvoice.create({ data: {
      number: "INV-RETURNED", date, partyId: party.id, status: "RETURNED", total: 500, amountReturned: 500,
    } });
    await prisma.salesInvoice.create({ data: {
      number: "INV-PAID", date, partyId: party.id, status: "PAID", total: 400, amountPaid: 400,
    } });
    await prisma.salesInvoice.create({ data: {
      number: "INV-DRAFT", date, partyId: party.id, status: "DRAFT", total: 900,
    } });

    const jsonResponse = await receivablesAging(new NextRequest("http://localhost/api/reports/receivables-aging"), admin);
    assert.equal(jsonResponse.status, 200);
    const payload = await jsonResponse.json() as {
      rows: { number: string; party: string; date: string; dueDate: string | null; total: number; paid: number; returned: number; outstanding: number; age: number; bucket: string }[];
      grand: number;
    };
    assert.equal(payload.rows.length, 1);
    assert.equal(payload.rows[0].number, "INV-OPEN");
    assert.equal(payload.rows[0].outstanding, 700);
    assert.equal(payload.rows[0].returned, 100);
    assert.equal(payload.rows[0].dueDate, "2026-01-11");
    assert.equal(payload.grand, 700);

    const csvResponse = await receivablesAging(new NextRequest("http://localhost/api/reports/receivables-aging?format=csv"), admin);
    assert.equal(csvResponse.status, 200);
    assert.match(csvResponse.headers.get("content-type") ?? "", /text\/csv/);
    assert.match(csvResponse.headers.get("content-disposition") ?? "", /receivables-aging-.*\.csv/);
    const bytes = new Uint8Array(await csvResponse.clone().arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM is present on the wire");
    const csv = await csvResponse.text();
    const expected = buildCsv(
      ["Invoice", "Customer", "Invoice date", "Due date", "Total", "Paid", "Returned", "Outstanding", "Age days", "Bucket"],
      payload.rows.map((row) => [row.number, row.party, row.date, row.dueDate ?? "", row.total, row.paid, row.returned, row.outstanding, row.age, row.bucket]),
    );
    assert.equal(csv, expected, "Fetch text() consumes the BOM after the raw-byte assertion");
    assert.ok(csv.includes(`"'=1+1"`), "spreadsheet formulas are neutralized");
    assert.equal(csv.includes("INV-RETURNED"), false);
    assert.equal(csv.includes("INV-DRAFT"), false);

    const invalid = await receivablesAging(new NextRequest("http://localhost/api/reports/receivables-aging?format=xml"), admin);
    assert.equal(invalid.status, 400);
  } finally {
    await db.cleanup();
  }
});
