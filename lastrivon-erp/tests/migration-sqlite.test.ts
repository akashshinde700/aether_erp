import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

const prismaDir = path.resolve(__dirname, "..", "prisma");
const migrationsDir = path.join(prismaDir, "migrations");
const schemaPath = path.join(prismaDir, "schema.prisma");
const fixturesDir = path.join(prismaDir, "fixtures", "uploads");
const migrationFiles = fs.readdirSync(migrationsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(migrationsDir, entry.name, "migration.sql"))
  .filter((file) => fs.existsSync(file))
  .sort();
const returnMigration = path.join(migrationsDir, "20261218030000_return_source_lineage", "migration.sql");

describe("SQLite baseline migration & PDF fixtures", () => {
  it("applies every migration cleanly with foreign keys enabled and matches every Prisma model", () => {
    assert.ok(migrationFiles.length >= 2, "Expected baseline and manufacturing workflow migrations");
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      for (const file of migrationFiles) db.exec(fs.readFileSync(file, "utf8"));

      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]
      ).map((r) => r.name);
      const schema = fs.readFileSync(schemaPath, "utf8");
      const models = [...schema.matchAll(/^model\s+(\w+)\s+\{/gm)].map((m) => m[1]);
      assert.ok(models.length >= 73, "Expected the new manufacturing workflow models");
      assert.equal(tables.length, models.length);
      for (const m of models) {
        assert.ok(tables.includes(m), `Missing table ${m} in baseline migration`);
      }

      const assignmentCols = (db.prepare("PRAGMA table_info('Assignment')").all() as { name: string }[]).map((c) => c.name);
      assert.ok(assignmentCols.includes("parentAssignmentId"), "Assignment.parentAssignmentId missing");
      assert.ok(assignmentCols.includes("submittedAt"), "Assignment review submission field missing");
      assert.ok(assignmentCols.includes("reworkReason"), "Assignment rework reason missing");

      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
      assert.ok(indexes.length >= 82, `Expected >= 82 indexes, got ${indexes.length}`);

      const integrity = db.prepare("PRAGMA integrity_check;").get() as { integrity_check: string };
      assert.equal(integrity.integrity_check, "ok");
      const fkErrors = db.prepare("PRAGMA foreign_key_check;").all();
      assert.equal(fkErrors.length, 0);
    } finally {
      db.close();
    }
  });

  it("backfills unambiguous legacy return lineage without inventing bill reconciliation", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      // The schema as it stood before the lineage migration (later migrations rebuild tables that
      // carry its columns, so they run after it, on the backfilled data).
      for (const file of migrationFiles.filter((file) => file < returnMigration)) {
        db.exec(fs.readFileSync(file, "utf8"));
      }
      db.exec(`
        INSERT INTO "Company" (id, name, gstin, stateCode) VALUES (1, 'Legacy Co', '27AAAAA0000A1Z5', 27);
        INSERT INTO "Party" (id, code, name, type, stateCode) VALUES
          (1, 'CUST', 'Legacy Customer', 'CUSTOMER', 27),
          (2, 'SUPP', 'Legacy Supplier', 'SUPPLIER', 29);
        INSERT INTO "Item" (id, code, name, gstRate) VALUES (1, 'ITEM', 'Legacy item', 18);
        INSERT INTO "Warehouse" (id, code, name) VALUES (1, 'WH-LEG', 'Legacy warehouse');

        INSERT INTO "SalesInvoice" (id, number, date, partyId, status, subtotal, total, amountPaid) VALUES
          (1, 'INV-LEG', '2026-01-01', 1, 'ISSUED', 1000, 1000, 200),
          (2, 'INV-PAID', '2026-01-01', 1, 'PAID', 500, 500, 500);
        INSERT INTO "SalesInvoiceLine" (id, invoiceId, itemId, description, qty, rate, gstRate, amount)
          VALUES (1, 1, 1, 'Legacy sale', 10, 100, 18, 1000);
        INSERT INTO "DispatchChallan" (id, number, date, partyId, invoiceId, status)
          VALUES (1, 'DC-LEG', '2026-01-01', 1, 1, 'DISPATCHED');
        INSERT INTO "DispatchLine" (id, challanId, itemId, qty) VALUES (1, 1, 1, 10);
        INSERT INTO "StockLedger" (id, itemId, warehouseId, date, refType, refId, refNo, qtyOut, balance)
          VALUES (1, 1, 1, '2026-01-01', 'DISPATCH', 1, 'DC-LEG', 10, 0);
        INSERT INTO "SalesReturn" (id, number, date, invoiceId, partyId, status, subtotal, cgst, sgst, total) VALUES
          (1, 'SR-LEG', '2026-01-02', 1, 1, 'PROCESSED', 400, 36, 36, 472),
          (2, 'SR-PAID', '2026-01-02', 2, 1, 'PROCESSED', 500, 0, 0, 500);
        INSERT INTO "SalesReturnLine" (id, salesReturnId, itemId, qty, rate, amount)
          VALUES (1, 1, 1, 4, 100, 400);
        INSERT INTO "CreditDebitNote" (id, number, kind, date, partyId, refType, refId, amount)
          VALUES (1, 'CN-LEG', 'CREDIT', '2026-01-02', 1, 'SALES_RETURN', 1, 472);

        INSERT INTO "GRN" (id, number, date, partyId, status) VALUES
          (1, 'GRN-BILLED', '2026-01-01', 2, 'ACCEPTED'),
          (2, 'GRN-UNBILLED', '2026-01-01', 2, 'ACCEPTED');
        INSERT INTO "GrnLine" (id, grnId, itemId, qty, qtyAccepted, rate) VALUES
          (1, 1, 1, 10, 10, 50), (2, 2, 1, 10, 10, 50);
        INSERT INTO "StockLedger" (id, itemId, warehouseId, date, refType, refId, refNo, qtyIn, balance)
          VALUES (2, 1, 1, '2026-01-01', 'GRN', 1, 'GRN-BILLED', 10, 10);
        INSERT INTO "PurchaseReturn" (id, number, date, grnId, partyId, status, subtotal, igst, total) VALUES
          (1, 'PR-BILLED', '2026-01-02', 1, 2, 'PROCESSED', 100, 18, 118),
          (2, 'PR-UNBILLED', '2026-01-02', 2, 2, 'PROCESSED', 100, 18, 118),
          (3, 'PR-DRAFT', '2026-01-02', 2, 2, 'DRAFT', 100, 18, 118);
        INSERT INTO "PurchaseReturnLine" (id, purchaseReturnId, itemId, qty, rate, amount) VALUES
          (1, 1, 1, 2, 50, 100), (2, 2, 1, 2, 50, 100);
        INSERT INTO "VendorBill" (id, number, date, partyId, grnId, status, subtotal, gstTotal, total) VALUES
          (1, 'VB-BILLED', '2026-01-01', 2, 1, 'POSTED', 500, 90, 590),
          (2, 'VB-UNBILLED', '2026-01-01', 2, 2, 'POSTED', 500, 90, 590);
        INSERT INTO "Account" (id, code, name, type) VALUES
          (1, '2100', 'Creditors', 'LIABILITY'), (2, '2110', 'GRN Clearing', 'LIABILITY');
        INSERT INTO "JournalEntry" (id, number, date, narration, status, totalDebit, totalCredit) VALUES
          (1, 'JE-BILLED', '2026-01-02', 'Purchase return PR-BILLED processed', 'POSTED', 118, 118),
          (2, 'JE-UNBILLED', '2026-01-02', 'Purchase return PR-UNBILLED processed', 'POSTED', 100, 100);
        INSERT INTO "JournalLine" (id, journalEntryId, accountId, debit, credit) VALUES
          (1, 1, 1, 118, 0), (2, 2, 2, 100, 0);
        INSERT INTO "CreditDebitNote" (id, number, kind, date, partyId, refType, refId, amount)
          VALUES (2, 'CN-PUR', 'CREDIT', '2026-01-02', 2, 'PURCHASE_RETURN', 1, 118);
      `);

      db.exec(fs.readFileSync(returnMigration, "utf8"));
      for (const file of migrationFiles.filter((file) => file > returnMigration)) db.exec(fs.readFileSync(file, "utf8"));
      const get = (sql: string) => ({ ...(db.prepare(sql).get() as Record<string, unknown>) });
      assert.deepEqual(get('SELECT amountReturned, status FROM "SalesInvoice" WHERE id = 1'), { amountReturned: 472, status: "PARTIALLY_RETURNED" });
      assert.deepEqual(get('SELECT amountReturned, status FROM "SalesInvoice" WHERE id = 2'), { amountReturned: 500, status: "RETURNED" });
      assert.deepEqual(get('SELECT warehouseId FROM "DispatchLine" WHERE id = 1'), { warehouseId: 1 });
      assert.deepEqual(get('SELECT invoiceLineId, sourceDispatchLineId, warehouseId, gstRate FROM "SalesReturnLine" WHERE id = 1'), {
        invoiceLineId: 1, sourceDispatchLineId: 1, warehouseId: 1, gstRate: 18,
      });
      assert.deepEqual(get('SELECT salesReturnId FROM "CreditDebitNote" WHERE id = 1'), { salesReturnId: 1 });
      assert.deepEqual(get('SELECT warehouseId, gstRate, intraState FROM "GrnLine" WHERE id = 1'), { warehouseId: 1, gstRate: 18, intraState: 0 });
      assert.deepEqual(get('SELECT grnLineId, warehouseId, gstRate FROM "PurchaseReturnLine" WHERE id = 1'), { grnLineId: 1, warehouseId: 1, gstRate: 18 });
      assert.deepEqual(get('SELECT vendorBillId FROM "PurchaseReturn" WHERE id = 1'), { vendorBillId: 1 });
      assert.deepEqual(get('SELECT amountReturned, status FROM "VendorBill" WHERE id = 1'), { amountReturned: 118, status: "PARTIALLY_RETURNED" });
      assert.deepEqual(get('SELECT purchaseReturnId FROM "CreditDebitNote" WHERE id = 2'), { purchaseReturnId: 1 });
      assert.deepEqual(get('SELECT vendorBillId FROM "PurchaseReturn" WHERE id = 2'), { vendorBillId: null });
      assert.deepEqual(get('SELECT vendorBillId FROM "PurchaseReturn" WHERE id = 3'), { vendorBillId: 2 });
      assert.deepEqual(get('SELECT amountReturned, status FROM "VendorBill" WHERE id = 2'), { amountReturned: 0, status: "POSTED" });
      assert.equal((db.prepare("PRAGMA foreign_key_check").all() as unknown[]).length, 0);
    } finally {
      db.close();
    }
  });

  it("includes every PDF referenced by pdf_manifest.json with valid PDF magic bytes", () => {
    const manifestPath = path.join(fixturesDir, "pdf_manifest.json");
    assert.ok(fs.existsSync(manifestPath), "pdf_manifest.json missing");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      storedName: string;
      filename: string;
      size: number;
    }[];
    assert.equal(manifest.length, 7);
    for (const entry of manifest) {
      const full = path.join(fixturesDir, entry.storedName);
      assert.ok(fs.existsSync(full), `Missing fixture PDF ${entry.storedName}`);
      const buf = fs.readFileSync(full);
      assert.equal(buf.subarray(0, 5).toString("ascii"), "%PDF-");
      assert.equal(buf.byteLength, entry.size);
    }
  });
});
