-- Preserve source value, tax and warehouse lineage for returns. Nullable columns
-- keep ambiguous legacy rows intact; new application writes require full lineage.
ALTER TABLE "SalesInvoice" ADD COLUMN "amountReturned" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "SalesReturn" ADD COLUMN "discount" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "SalesReturn" ADD COLUMN "roundOff" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "VendorBill" ADD COLUMN "amountReturned" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "PurchaseReturn" ADD COLUMN "vendorBillId" INTEGER REFERENCES "VendorBill"("id") ON DELETE SET NULL;
ALTER TABLE "DispatchLine" ADD COLUMN "warehouseId" INTEGER REFERENCES "Warehouse"("id") ON DELETE SET NULL;
ALTER TABLE "GrnLine" ADD COLUMN "warehouseId" INTEGER REFERENCES "Warehouse"("id") ON DELETE SET NULL;
ALTER TABLE "GrnLine" ADD COLUMN "gstRate" DECIMAL;
ALTER TABLE "GrnLine" ADD COLUMN "intraState" BOOLEAN;

ALTER TABLE "SalesReturnLine" ADD COLUMN "invoiceLineId" INTEGER REFERENCES "SalesInvoiceLine"("id") ON DELETE SET NULL;
ALTER TABLE "SalesReturnLine" ADD COLUMN "sourceDispatchLineId" INTEGER REFERENCES "DispatchLine"("id") ON DELETE SET NULL;
ALTER TABLE "SalesReturnLine" ADD COLUMN "warehouseId" INTEGER REFERENCES "Warehouse"("id") ON DELETE SET NULL;
ALTER TABLE "SalesReturnLine" ADD COLUMN "gstRate" DECIMAL NOT NULL DEFAULT 0;

ALTER TABLE "PurchaseReturnLine" ADD COLUMN "grnLineId" INTEGER REFERENCES "GrnLine"("id") ON DELETE SET NULL;
ALTER TABLE "PurchaseReturnLine" ADD COLUMN "warehouseId" INTEGER REFERENCES "Warehouse"("id") ON DELETE SET NULL;
ALTER TABLE "PurchaseReturnLine" ADD COLUMN "gstRate" DECIMAL NOT NULL DEFAULT 0;

ALTER TABLE "CreditDebitNote" ADD COLUMN "subtotal" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "CreditDebitNote" ADD COLUMN "cgst" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "CreditDebitNote" ADD COLUMN "sgst" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "CreditDebitNote" ADD COLUMN "igst" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "CreditDebitNote" ADD COLUMN "roundOff" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "CreditDebitNote" ADD COLUMN "salesReturnId" INTEGER REFERENCES "SalesReturn"("id") ON DELETE SET NULL;
ALTER TABLE "CreditDebitNote" ADD COLUMN "purchaseReturnId" INTEGER REFERENCES "PurchaseReturn"("id") ON DELETE SET NULL;

CREATE INDEX "PurchaseReturn_vendorBillId_idx" ON "PurchaseReturn"("vendorBillId");
CREATE INDEX "DispatchLine_warehouseId_idx" ON "DispatchLine"("warehouseId");
CREATE INDEX "GrnLine_warehouseId_idx" ON "GrnLine"("warehouseId");
CREATE INDEX "SalesReturnLine_invoiceLineId_idx" ON "SalesReturnLine"("invoiceLineId");
CREATE INDEX "SalesReturnLine_sourceDispatchLineId_idx" ON "SalesReturnLine"("sourceDispatchLineId");
CREATE INDEX "SalesReturnLine_warehouseId_idx" ON "SalesReturnLine"("warehouseId");
CREATE INDEX "PurchaseReturnLine_grnLineId_idx" ON "PurchaseReturnLine"("grnLineId");
CREATE INDEX "PurchaseReturnLine_warehouseId_idx" ON "PurchaseReturnLine"("warehouseId");

-- Backfill a warehouse only when all matching original movements agree.
UPDATE "DispatchLine" SET "warehouseId" = (
  SELECT MIN(sl."warehouseId") FROM "StockLedger" sl
  WHERE sl."refType" = 'DISPATCH' AND sl."refId" = "DispatchLine"."challanId"
    AND sl."itemId" = "DispatchLine"."itemId" AND sl."qtyOut" > 0
) WHERE "warehouseId" IS NULL AND (
  SELECT COUNT(DISTINCT sl."warehouseId") FROM "StockLedger" sl
  WHERE sl."refType" = 'DISPATCH' AND sl."refId" = "DispatchLine"."challanId"
    AND sl."itemId" = "DispatchLine"."itemId" AND sl."qtyOut" > 0
) = 1;

UPDATE "GrnLine" SET "warehouseId" = (
  SELECT MIN(sl."warehouseId") FROM "StockLedger" sl
  WHERE sl."refType" = 'GRN' AND sl."refId" = "GrnLine"."grnId"
    AND sl."itemId" = "GrnLine"."itemId" AND sl."qtyIn" > 0
) WHERE "warehouseId" IS NULL AND (
  SELECT COUNT(DISTINCT sl."warehouseId") FROM "StockLedger" sl
  WHERE sl."refType" = 'GRN' AND sl."refId" = "GrnLine"."grnId"
    AND sl."itemId" = "GrnLine"."itemId" AND sl."qtyIn" > 0
) = 1;

UPDATE "SalesReturnLine" SET "invoiceLineId" = (
  SELECT sil."id" FROM "SalesInvoiceLine" sil
  JOIN "SalesReturn" sr ON sr."id" = "SalesReturnLine"."salesReturnId"
  WHERE sil."invoiceId" = sr."invoiceId" AND sil."itemId" = "SalesReturnLine"."itemId"
) WHERE "invoiceLineId" IS NULL AND (
  SELECT COUNT(*) FROM "SalesInvoiceLine" sil
  JOIN "SalesReturn" sr ON sr."id" = "SalesReturnLine"."salesReturnId"
  WHERE sil."invoiceId" = sr."invoiceId" AND sil."itemId" = "SalesReturnLine"."itemId"
) = 1;

UPDATE "SalesReturnLine" SET "gstRate" = (
  SELECT sil."gstRate" FROM "SalesInvoiceLine" sil WHERE sil."id" = "SalesReturnLine"."invoiceLineId"
) WHERE "invoiceLineId" IS NOT NULL;

UPDATE "SalesReturnLine" SET "sourceDispatchLineId" = (
  SELECT dl."id" FROM "DispatchLine" dl
  JOIN "DispatchChallan" dc ON dc."id" = dl."challanId"
  JOIN "SalesReturn" sr ON sr."id" = "SalesReturnLine"."salesReturnId"
  WHERE dc."invoiceId" = sr."invoiceId" AND dl."itemId" = "SalesReturnLine"."itemId"
    AND dc."status" IN ('DISPATCHED', 'DELIVERED')
) WHERE "sourceDispatchLineId" IS NULL AND (
  SELECT COUNT(*) FROM "DispatchLine" dl
  JOIN "DispatchChallan" dc ON dc."id" = dl."challanId"
  JOIN "SalesReturn" sr ON sr."id" = "SalesReturnLine"."salesReturnId"
  WHERE dc."invoiceId" = sr."invoiceId" AND dl."itemId" = "SalesReturnLine"."itemId"
    AND dc."status" IN ('DISPATCHED', 'DELIVERED')
) = 1;

UPDATE "SalesReturnLine" SET "warehouseId" = (
  SELECT dl."warehouseId" FROM "DispatchLine" dl WHERE dl."id" = "SalesReturnLine"."sourceDispatchLineId"
) WHERE "sourceDispatchLineId" IS NOT NULL AND "warehouseId" IS NULL;

UPDATE "PurchaseReturnLine" SET "grnLineId" = (
  SELECT gl."id" FROM "GrnLine" gl
  JOIN "PurchaseReturn" pr ON pr."id" = "PurchaseReturnLine"."purchaseReturnId"
  WHERE gl."grnId" = pr."grnId" AND gl."itemId" = "PurchaseReturnLine"."itemId"
) WHERE "grnLineId" IS NULL AND (
  SELECT COUNT(*) FROM "GrnLine" gl
  JOIN "PurchaseReturn" pr ON pr."id" = "PurchaseReturnLine"."purchaseReturnId"
  WHERE gl."grnId" = pr."grnId" AND gl."itemId" = "PurchaseReturnLine"."itemId"
) = 1;

UPDATE "PurchaseReturnLine" SET "warehouseId" = (
  SELECT gl."warehouseId" FROM "GrnLine" gl WHERE gl."id" = "PurchaseReturnLine"."grnLineId"
) WHERE "grnLineId" IS NOT NULL AND "warehouseId" IS NULL;

UPDATE "GrnLine" SET "gstRate" = COALESCE((
  SELECT pol."gstRate" FROM "PurchaseOrderLine" pol WHERE pol."id" = "GrnLine"."poLineId"
), (
  SELECT i."gstRate" FROM "Item" i WHERE i."id" = "GrnLine"."itemId"
)) WHERE "gstRate" IS NULL;

-- Match the legacy computeTotals() state-code fallback and snapshot the result.
UPDATE "GrnLine" SET "intraState" = CASE
  WHEN COALESCE(
    (SELECT p."stateCode" FROM "GRN" g JOIN "Party" p ON p."id" = g."partyId" WHERE g."id" = "GrnLine"."grnId"),
    (SELECT c."stateCode" FROM "Company" c ORDER BY c."id" LIMIT 1),
    27
  ) = COALESCE((SELECT c."stateCode" FROM "Company" c ORDER BY c."id" LIMIT 1), 27)
  THEN 1 ELSE 0
END
WHERE "intraState" IS NULL;

UPDATE "PurchaseReturnLine" SET "gstRate" = COALESCE((
  SELECT gl."gstRate" FROM "GrnLine" gl WHERE gl."id" = "PurchaseReturnLine"."grnLineId"
), 0) WHERE "grnLineId" IS NOT NULL;

UPDATE "SalesInvoice" SET "amountReturned" = COALESCE((
  SELECT SUM(sr."total") FROM "SalesReturn" sr
  WHERE sr."invoiceId" = "SalesInvoice"."id" AND sr."status" = 'PROCESSED'
), 0);

UPDATE "SalesInvoice" SET "status" = CASE
  WHEN "amountReturned" >= "total" - 0.01 THEN 'RETURNED'
  WHEN "amountPaid" >= "total" - "amountReturned" - 0.01 THEN 'PAID'
  ELSE 'PARTIALLY_RETURNED'
END
WHERE "status" NOT IN ('DRAFT', 'CANCELLED') AND "amountReturned" > 0;

UPDATE "CreditDebitNote" SET "subtotal" = "amount" WHERE "subtotal" = 0;

-- Preserve unambiguous legacy note lineage. Duplicate historical notes remain
-- unlinked for review instead of making the migration fail or deleting history.
UPDATE "CreditDebitNote" SET "salesReturnId" = "refId"
WHERE "refType" = 'SALES_RETURN' AND "salesReturnId" IS NULL
  AND EXISTS (SELECT 1 FROM "SalesReturn" sr WHERE sr."id" = "CreditDebitNote"."refId")
  AND (SELECT COUNT(*) FROM "CreditDebitNote" other
       WHERE other."refType" = 'SALES_RETURN' AND other."refId" = "CreditDebitNote"."refId") = 1;
UPDATE "CreditDebitNote" SET "purchaseReturnId" = "refId"
WHERE "refType" = 'PURCHASE_RETURN' AND "purchaseReturnId" IS NULL
  AND EXISTS (SELECT 1 FROM "PurchaseReturn" pr WHERE pr."id" = "CreditDebitNote"."refId")
  AND (SELECT COUNT(*) FROM "CreditDebitNote" other
       WHERE other."refType" = 'PURCHASE_RETURN' AND other."refId" = "CreditDebitNote"."refId") = 1;

CREATE UNIQUE INDEX "CreditDebitNote_salesReturnId_key" ON "CreditDebitNote"("salesReturnId");
CREATE UNIQUE INDEX "CreditDebitNote_purchaseReturnId_key" ON "CreditDebitNote"("purchaseReturnId");

-- Link open returns to one posted bill. For processed legacy rows, require
-- evidence that the original return journal already debited Creditors. Ambiguous
-- unbilled-then-billed history stays unlinked for accountant review; this
-- migration must not invent or duplicate historical GL postings.
UPDATE "PurchaseReturn" SET "vendorBillId" = (
  SELECT MIN(vb."id") FROM "VendorBill" vb
  WHERE vb."grnId" = "PurchaseReturn"."grnId" AND vb."status" NOT IN ('DRAFT', 'CANCELLED')
) WHERE "vendorBillId" IS NULL AND (
  "status" IN ('DRAFT', 'APPROVED') OR (
    "status" = 'PROCESSED' AND EXISTS (
      SELECT 1 FROM "JournalEntry" je
      JOIN "JournalLine" jl ON jl."journalEntryId" = je."id"
      JOIN "Account" a ON a."id" = jl."accountId"
      WHERE je."narration" = 'Purchase return ' || "PurchaseReturn"."number" || ' processed'
        AND je."status" = 'POSTED' AND a."code" = '2100' AND jl."debit" > 0
    )
  )
) AND (
  SELECT COUNT(*) FROM "VendorBill" vb
  WHERE vb."grnId" = "PurchaseReturn"."grnId" AND vb."status" NOT IN ('DRAFT', 'CANCELLED')
) = 1;

UPDATE "VendorBill" SET "amountReturned" = COALESCE((
  SELECT SUM(pr."total") FROM "PurchaseReturn" pr
  WHERE pr."vendorBillId" = "VendorBill"."id" AND pr."status" = 'PROCESSED'
), 0);

UPDATE "VendorBill" SET "status" = CASE
  WHEN "amountReturned" >= "total" - 0.01 THEN 'RETURNED'
  WHEN "amountPaid" >= "total" - "amountReturned" - 0.01 THEN 'PAID'
  ELSE 'PARTIALLY_RETURNED'
END
WHERE "status" NOT IN ('DRAFT', 'CANCELLED') AND "amountReturned" > 0;
