-- Business-logic audit fixes.

-- Dispatch challan header warehouse (optional; null = item-type default) and
-- per-line valuation snapshot used for the perpetual-inventory COGS journal.
ALTER TABLE "DispatchChallan" ADD COLUMN "warehouseId" INTEGER REFERENCES "Warehouse"("id") ON DELETE SET NULL;
CREATE INDEX "DispatchChallan_warehouseId_idx" ON "DispatchChallan"("warehouseId");
ALTER TABLE "DispatchLine" ADD COLUMN "unitCost" DECIMAL;

-- Net POSTED invoice-linked credit notes (minus debit notes) reduce the invoice outstanding.
ALTER TABLE "SalesInvoice" ADD COLUMN "amountCredited" DECIMAL NOT NULL DEFAULT 0;

-- Purchase returns already netted by the vendor on the bill are linked without re-deduction.
ALTER TABLE "PurchaseReturn" ADD COLUMN "billedNet" BOOLEAN NOT NULL DEFAULT false;

-- Production completion date (stock posts on it).
ALTER TABLE "ProductionBatch" ADD COLUMN "completedAt" DATETIME;

-- Ledger side a credit/debit note posted to (CUSTOMER | SUPPLIER).
ALTER TABLE "CreditDebitNote" ADD COLUMN "side" TEXT;

-- Chart-of-account rows required by perpetual inventory postings, added to databases whose
-- chart of accounts is already seeded (the parent group exists). INSERT OR IGNORE keeps
-- re-runs and customised charts safe. Fresh databases get them from prisma/seed.ts, and
-- lib/journal.ts creates any still-missing row on first use.
INSERT OR IGNORE INTO "Account" ("code", "name", "type", "parentId", "isGroup", "isActive")
  SELECT '3200', 'Opening Balance Equity', 'EQUITY', "id", false, true FROM "Account" WHERE "code" = '3000';
INSERT OR IGNORE INTO "Account" ("code", "name", "type", "parentId", "isGroup", "isActive")
  SELECT '5050', 'Cost of Goods Sold', 'EXPENSE', "id", false, true FROM "Account" WHERE "code" = '5000';
INSERT OR IGNORE INTO "Account" ("code", "name", "type", "parentId", "isGroup", "isActive")
  SELECT '5060', 'Inventory Adjustment', 'EXPENSE', "id", false, true FROM "Account" WHERE "code" = '5000';
