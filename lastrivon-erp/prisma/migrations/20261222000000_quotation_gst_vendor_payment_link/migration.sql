-- Persist the GST rate a quotation line was priced at so converting it to a
-- sales order does not re-derive a different rate from the item master.
ALTER TABLE "QuotationLine" ADD COLUMN "gstRate" DECIMAL NOT NULL DEFAULT 18;

-- Link vendor-bill payments back to the bill they settle, and timestamp them.
ALTER TABLE "Payment" ADD COLUMN "vendorBillId" INTEGER REFERENCES "VendorBill"("id") ON DELETE SET NULL;
ALTER TABLE "Payment" ADD COLUMN "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "Payment_vendorBillId_idx" ON "Payment"("vendorBillId");
