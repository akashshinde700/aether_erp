-- Per-line GST rate on vendor bill lines (null for bills created before this column).
ALTER TABLE "VendorBillLine" ADD COLUMN "gstRate" DECIMAL;
