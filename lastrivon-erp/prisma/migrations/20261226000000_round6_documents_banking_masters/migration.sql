-- AlterTable
ALTER TABLE "Company" ADD COLUMN "invoiceFooter" TEXT;
ALTER TABLE "Company" ADD COLUMN "invoiceTerms" TEXT;
ALTER TABLE "Company" ADD COLUMN "pan" TEXT;
ALTER TABLE "Company" ADD COLUMN "purchaseOrderTerms" TEXT;
ALTER TABLE "Company" ADD COLUMN "quotationTerms" TEXT;
ALTER TABLE "Company" ADD COLUMN "salesOrderTerms" TEXT;
ALTER TABLE "Company" ADD COLUMN "website" TEXT;

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN "annualRevenue" DECIMAL;
ALTER TABLE "Lead" ADD COLUMN "number" TEXT;

-- CreateTable
CREATE TABLE "NumberSeries" (
    "docType" TEXT NOT NULL PRIMARY KEY,
    "prefix" TEXT NOT NULL,
    "fyBased" BOOLEAN NOT NULL DEFAULT true,
    "padding" INTEGER NOT NULL DEFAULT 5,
    "allowManual" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "PartyAddress" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "partyId" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "contactName" TEXT,
    "phone" TEXT,
    "gstin" TEXT,
    "addressLine" TEXT NOT NULL,
    "city" TEXT,
    "pincode" TEXT,
    "stateCode" INTEGER,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PartyAddress_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Account" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "parentId" INTEGER,
    "isGroup" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isBank" BOOLEAN NOT NULL DEFAULT false,
    "isCash" BOOLEAN NOT NULL DEFAULT false,
    "bankName" TEXT,
    "bankAccountNo" TEXT,
    "bankIfsc" TEXT,
    "bankBranch" TEXT,
    "description" TEXT,
    CONSTRAINT "Account_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Account" ("code", "id", "isActive", "isGroup", "name", "parentId", "type") SELECT "code", "id", "isActive", "isGroup", "name", "parentId", "type" FROM "Account";
DROP TABLE "Account";
ALTER TABLE "new_Account" RENAME TO "Account";
CREATE UNIQUE INDEX "Account_code_key" ON "Account"("code");
CREATE TABLE "new_Uom" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true
);
INSERT INTO "new_Uom" ("code", "id", "name") SELECT "code", "id", "name" FROM "Uom";
DROP TABLE "Uom";
ALTER TABLE "new_Uom" RENAME TO "Uom";
CREATE UNIQUE INDEX "Uom_code_key" ON "Uom"("code");
CREATE TABLE "new_ItemCategory" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL,
    "parentId" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "ItemCategory_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "ItemCategory" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_ItemCategory" ("id", "name") SELECT "id", "name" FROM "ItemCategory";
DROP TABLE "ItemCategory";
ALTER TABLE "new_ItemCategory" RENAME TO "ItemCategory";
CREATE UNIQUE INDEX "ItemCategory_name_key" ON "ItemCategory"("name");
CREATE TABLE "new_Quotation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "validTill" DATETIME,
    "partyId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "subtotal" DECIMAL NOT NULL DEFAULT 0,
    "cgst" DECIMAL NOT NULL DEFAULT 0,
    "sgst" DECIMAL NOT NULL DEFAULT 0,
    "igst" DECIMAL NOT NULL DEFAULT 0,
    "discount" DECIMAL NOT NULL DEFAULT 0,
    "total" DECIMAL NOT NULL DEFAULT 0,
    "notes" TEXT,
    "revisionNo" INTEGER NOT NULL DEFAULT 0,
    "supersedesId" INTEGER,
    "sentAt" DATETIME,
    "customerApprovedOn" DATETIME,
    "customerRef" TEXT,
    "approvalRecordedById" INTEGER,
    "rejectReason" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "salespersonId" INTEGER,
    "terms" TEXT,
    "freight" DECIMAL NOT NULL DEFAULT 0,
    "freightGstRate" DECIMAL NOT NULL DEFAULT 18,
    "packing" DECIMAL NOT NULL DEFAULT 0,
    "packingGstRate" DECIMAL NOT NULL DEFAULT 18,
    CONSTRAINT "Quotation_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Quotation_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "Quotation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Quotation_salespersonId_fkey" FOREIGN KEY ("salespersonId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Quotation" ("approvalRecordedById", "cgst", "createdAt", "createdById", "customerApprovedOn", "customerRef", "date", "discount", "id", "igst", "notes", "number", "partyId", "rejectReason", "revisionNo", "salespersonId", "sentAt", "sgst", "status", "subtotal", "supersedesId", "total", "validTill") SELECT "approvalRecordedById", "cgst", "createdAt", "createdById", "customerApprovedOn", "customerRef", "date", "discount", "id", "igst", "notes", "number", "partyId", "rejectReason", "revisionNo", "salespersonId", "sentAt", "sgst", "status", "subtotal", "supersedesId", "total", "validTill" FROM "Quotation";
DROP TABLE "Quotation";
ALTER TABLE "new_Quotation" RENAME TO "Quotation";
CREATE UNIQUE INDEX "Quotation_number_key" ON "Quotation"("number");
CREATE UNIQUE INDEX "Quotation_supersedesId_key" ON "Quotation"("supersedesId");
CREATE INDEX "Quotation_salespersonId_idx" ON "Quotation"("salespersonId");
CREATE TABLE "new_QuotationLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "quotationId" INTEGER NOT NULL,
    "itemId" INTEGER,
    "description" TEXT NOT NULL,
    "qty" DECIMAL NOT NULL,
    "rate" DECIMAL NOT NULL,
    "gstRate" DECIMAL NOT NULL DEFAULT 18,
    "amount" DECIMAL NOT NULL DEFAULT 0,
    "discountPct" DECIMAL NOT NULL DEFAULT 0,
    CONSTRAINT "QuotationLine_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "QuotationLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_QuotationLine" ("amount", "description", "gstRate", "id", "itemId", "qty", "quotationId", "rate") SELECT "amount", "description", "gstRate", "id", "itemId", "qty", "quotationId", "rate" FROM "QuotationLine";
DROP TABLE "QuotationLine";
ALTER TABLE "new_QuotationLine" RENAME TO "QuotationLine";
CREATE INDEX "QuotationLine_quotationId_idx" ON "QuotationLine"("quotationId");
CREATE TABLE "new_SalesOrder" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "partyId" INTEGER NOT NULL,
    "quotationId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "subtotal" DECIMAL NOT NULL DEFAULT 0,
    "cgst" DECIMAL NOT NULL DEFAULT 0,
    "sgst" DECIMAL NOT NULL DEFAULT 0,
    "igst" DECIMAL NOT NULL DEFAULT 0,
    "total" DECIMAL NOT NULL DEFAULT 0,
    "notes" TEXT,
    "customerPoNo" TEXT,
    "customerPoDate" DATETIME,
    "deliveryDate" DATETIME,
    "salespersonId" INTEGER,
    "creditOverrideReason" TEXT,
    "creditOverrideById" INTEGER,
    "creditOverrideAt" DATETIME,
    "closedAt" DATETIME,
    "closeReason" TEXT,
    "discount" DECIMAL NOT NULL DEFAULT 0,
    "terms" TEXT,
    "freight" DECIMAL NOT NULL DEFAULT 0,
    "freightGstRate" DECIMAL NOT NULL DEFAULT 18,
    "packing" DECIMAL NOT NULL DEFAULT 0,
    "packingGstRate" DECIMAL NOT NULL DEFAULT 18,
    "shipToAddressId" INTEGER,
    CONSTRAINT "SalesOrder_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SalesOrder_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SalesOrder_salespersonId_fkey" FOREIGN KEY ("salespersonId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SalesOrder_shipToAddressId_fkey" FOREIGN KEY ("shipToAddressId") REFERENCES "PartyAddress" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_SalesOrder" ("cgst", "closeReason", "closedAt", "creditOverrideAt", "creditOverrideById", "creditOverrideReason", "customerPoDate", "customerPoNo", "date", "deliveryDate", "id", "igst", "notes", "number", "partyId", "quotationId", "salespersonId", "sgst", "status", "subtotal", "total") SELECT "cgst", "closeReason", "closedAt", "creditOverrideAt", "creditOverrideById", "creditOverrideReason", "customerPoDate", "customerPoNo", "date", "deliveryDate", "id", "igst", "notes", "number", "partyId", "quotationId", "salespersonId", "sgst", "status", "subtotal", "total" FROM "SalesOrder";
DROP TABLE "SalesOrder";
ALTER TABLE "new_SalesOrder" RENAME TO "SalesOrder";
CREATE UNIQUE INDEX "SalesOrder_number_key" ON "SalesOrder"("number");
CREATE UNIQUE INDEX "SalesOrder_quotationId_key" ON "SalesOrder"("quotationId");
CREATE INDEX "SalesOrder_salespersonId_idx" ON "SalesOrder"("salespersonId");
CREATE TABLE "new_SalesOrderLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "salesOrderId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "qty" DECIMAL NOT NULL,
    "qtyDispatched" DECIMAL NOT NULL DEFAULT 0,
    "rate" DECIMAL NOT NULL,
    "gstRate" DECIMAL NOT NULL DEFAULT 18,
    "amount" DECIMAL NOT NULL DEFAULT 0,
    "discountPct" DECIMAL NOT NULL DEFAULT 0,
    "deliveryDate" DATETIME,
    CONSTRAINT "SalesOrderLine_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SalesOrderLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_SalesOrderLine" ("amount", "description", "gstRate", "id", "itemId", "qty", "qtyDispatched", "rate", "salesOrderId") SELECT "amount", "description", "gstRate", "id", "itemId", "qty", "qtyDispatched", "rate", "salesOrderId" FROM "SalesOrderLine";
DROP TABLE "SalesOrderLine";
ALTER TABLE "new_SalesOrderLine" RENAME TO "SalesOrderLine";
CREATE INDEX "SalesOrderLine_salesOrderId_idx" ON "SalesOrderLine"("salesOrderId");
CREATE TABLE "new_SalesInvoice" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "dueDate" DATETIME,
    "partyId" INTEGER NOT NULL,
    "salesOrderId" INTEGER,
    "transactionId" INTEGER,
    "jobcardId" INTEGER,
    "billToShiftId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "subtotal" DECIMAL NOT NULL DEFAULT 0,
    "cgst" DECIMAL NOT NULL DEFAULT 0,
    "sgst" DECIMAL NOT NULL DEFAULT 0,
    "igst" DECIMAL NOT NULL DEFAULT 0,
    "discount" DECIMAL NOT NULL DEFAULT 0,
    "roundOff" DECIMAL NOT NULL DEFAULT 0,
    "total" DECIMAL NOT NULL DEFAULT 0,
    "amountPaid" DECIMAL NOT NULL DEFAULT 0,
    "amountReturned" DECIMAL NOT NULL DEFAULT 0,
    "amountCredited" DECIMAL NOT NULL DEFAULT 0,
    "tdsAmount" DECIMAL NOT NULL DEFAULT 0,
    "notes" TEXT,
    "salespersonId" INTEGER,
    "dispatchId" INTEGER,
    "customerPoNo" TEXT,
    "terms" TEXT,
    "freight" DECIMAL NOT NULL DEFAULT 0,
    "freightGstRate" DECIMAL NOT NULL DEFAULT 18,
    "packing" DECIMAL NOT NULL DEFAULT 0,
    "packingGstRate" DECIMAL NOT NULL DEFAULT 18,
    "shipToAddressId" INTEGER,
    "placeOfSupplyStateCode" INTEGER,
    "supplyType" TEXT NOT NULL DEFAULT 'B2B',
    "lutNumber" TEXT,
    "irn" TEXT,
    "ackNo" TEXT,
    "ackDate" DATETIME,
    "signedQr" TEXT,
    "irnCancelledAt" DATETIME,
    "cancelledAt" DATETIME,
    "cancelReason" TEXT,
    "cancelledById" INTEGER,
    CONSTRAINT "SalesInvoice_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SalesInvoice_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SalesInvoice_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "JobworkTransaction" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SalesInvoice_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SalesInvoice_billToShiftId_fkey" FOREIGN KEY ("billToShiftId") REFERENCES "BillToShift" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SalesInvoice_salespersonId_fkey" FOREIGN KEY ("salespersonId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SalesInvoice_shipToAddressId_fkey" FOREIGN KEY ("shipToAddressId") REFERENCES "PartyAddress" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_SalesInvoice" ("amountCredited", "amountPaid", "amountReturned", "billToShiftId", "cgst", "customerPoNo", "date", "discount", "dispatchId", "dueDate", "id", "igst", "jobcardId", "notes", "number", "partyId", "roundOff", "salesOrderId", "salespersonId", "sgst", "status", "subtotal", "tdsAmount", "total", "transactionId") SELECT "amountCredited", "amountPaid", "amountReturned", "billToShiftId", "cgst", "customerPoNo", "date", "discount", "dispatchId", "dueDate", "id", "igst", "jobcardId", "notes", "number", "partyId", "roundOff", "salesOrderId", "salespersonId", "sgst", "status", "subtotal", "tdsAmount", "total", "transactionId" FROM "SalesInvoice";
DROP TABLE "SalesInvoice";
ALTER TABLE "new_SalesInvoice" RENAME TO "SalesInvoice";
CREATE UNIQUE INDEX "SalesInvoice_number_key" ON "SalesInvoice"("number");
CREATE UNIQUE INDEX "SalesInvoice_irn_key" ON "SalesInvoice"("irn");
CREATE INDEX "SalesInvoice_status_date_idx" ON "SalesInvoice"("status", "date");
CREATE INDEX "SalesInvoice_partyId_idx" ON "SalesInvoice"("partyId");
CREATE INDEX "SalesInvoice_transactionId_idx" ON "SalesInvoice"("transactionId");
CREATE INDEX "SalesInvoice_jobcardId_idx" ON "SalesInvoice"("jobcardId");
CREATE INDEX "SalesInvoice_salespersonId_idx" ON "SalesInvoice"("salespersonId");
CREATE INDEX "SalesInvoice_dispatchId_idx" ON "SalesInvoice"("dispatchId");
CREATE TABLE "new_SalesInvoiceLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "invoiceId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "qty" DECIMAL NOT NULL,
    "rate" DECIMAL NOT NULL,
    "gstRate" DECIMAL NOT NULL DEFAULT 18,
    "amount" DECIMAL NOT NULL DEFAULT 0,
    "dispatchLineId" INTEGER,
    "discountPct" DECIMAL NOT NULL DEFAULT 0,
    "hsnCode" TEXT,
    "uom" TEXT,
    CONSTRAINT "SalesInvoiceLine_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "SalesInvoice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SalesInvoiceLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_SalesInvoiceLine" ("amount", "description", "dispatchLineId", "gstRate", "id", "invoiceId", "itemId", "qty", "rate") SELECT "amount", "description", "dispatchLineId", "gstRate", "id", "invoiceId", "itemId", "qty", "rate" FROM "SalesInvoiceLine";
DROP TABLE "SalesInvoiceLine";
ALTER TABLE "new_SalesInvoiceLine" RENAME TO "SalesInvoiceLine";
CREATE INDEX "SalesInvoiceLine_invoiceId_idx" ON "SalesInvoiceLine"("invoiceId");
CREATE INDEX "SalesInvoiceLine_dispatchLineId_idx" ON "SalesInvoiceLine"("dispatchLineId");
CREATE TABLE "new_DispatchChallan" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "partyId" INTEGER NOT NULL,
    "salesOrderId" INTEGER,
    "invoiceId" INTEGER,
    "transactionId" INTEGER,
    "jobcardId" INTEGER,
    "vehicleNo" TEXT,
    "driverName" TEXT,
    "driverPhone" TEXT,
    "ewayBillNo" TEXT,
    "deliveredAt" DATETIME,
    "warehouseId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "notes" TEXT,
    "inspectedById" INTEGER,
    "inspectedAt" DATETIME,
    "transporterName" TEXT,
    "lrNo" TEXT,
    "lrDate" DATETIME,
    "shipToAddressId" INTEGER,
    CONSTRAINT "DispatchChallan_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DispatchChallan_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DispatchChallan_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "JobworkTransaction" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DispatchChallan_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DispatchChallan_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DispatchChallan_shipToAddressId_fkey" FOREIGN KEY ("shipToAddressId") REFERENCES "PartyAddress" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_DispatchChallan" ("date", "deliveredAt", "driverName", "driverPhone", "ewayBillNo", "id", "inspectedAt", "inspectedById", "invoiceId", "jobcardId", "notes", "number", "partyId", "salesOrderId", "status", "transactionId", "vehicleNo", "warehouseId") SELECT "date", "deliveredAt", "driverName", "driverPhone", "ewayBillNo", "id", "inspectedAt", "inspectedById", "invoiceId", "jobcardId", "notes", "number", "partyId", "salesOrderId", "status", "transactionId", "vehicleNo", "warehouseId" FROM "DispatchChallan";
DROP TABLE "DispatchChallan";
ALTER TABLE "new_DispatchChallan" RENAME TO "DispatchChallan";
CREATE UNIQUE INDEX "DispatchChallan_number_key" ON "DispatchChallan"("number");
CREATE INDEX "DispatchChallan_transactionId_idx" ON "DispatchChallan"("transactionId");
CREATE INDEX "DispatchChallan_jobcardId_idx" ON "DispatchChallan"("jobcardId");
CREATE INDEX "DispatchChallan_warehouseId_idx" ON "DispatchChallan"("warehouseId");
CREATE TABLE "new_PurchaseOrder" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "expectedDate" DATETIME,
    "partyId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "subtotal" DECIMAL NOT NULL DEFAULT 0,
    "gstTotal" DECIMAL NOT NULL DEFAULT 0,
    "total" DECIMAL NOT NULL DEFAULT 0,
    "notes" TEXT,
    "approvedById" INTEGER,
    "approvedAt" DATETIME,
    "createdById" INTEGER,
    "receiptTolerancePct" DECIMAL NOT NULL DEFAULT 0,
    "rejectReason" TEXT,
    "cancelledAt" DATETIME,
    "cancelReason" TEXT,
    "shortClosedAt" DATETIME,
    "shortCloseReason" TEXT,
    "projectId" INTEGER,
    "discount" DECIMAL NOT NULL DEFAULT 0,
    "freight" DECIMAL NOT NULL DEFAULT 0,
    "freightGstRate" DECIMAL NOT NULL DEFAULT 18,
    "pnf" DECIMAL NOT NULL DEFAULT 0,
    "pnfGstRate" DECIMAL NOT NULL DEFAULT 18,
    "cgst" DECIMAL NOT NULL DEFAULT 0,
    "sgst" DECIMAL NOT NULL DEFAULT 0,
    "igst" DECIMAL NOT NULL DEFAULT 0,
    "terms" TEXT,
    "shipToName" TEXT,
    "shipToAddress" TEXT,
    "shipToStateCode" INTEGER,
    "amendmentNo" INTEGER NOT NULL DEFAULT 0,
    "amendedAt" DATETIME,
    "amendReason" TEXT,
    CONSTRAINT "PurchaseOrder_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "PurchaseOrder_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_PurchaseOrder" ("approvedAt", "approvedById", "cancelReason", "cancelledAt", "createdById", "date", "expectedDate", "gstTotal", "id", "notes", "number", "partyId", "projectId", "receiptTolerancePct", "rejectReason", "shortCloseReason", "shortClosedAt", "status", "subtotal", "total") SELECT "approvedAt", "approvedById", "cancelReason", "cancelledAt", "createdById", "date", "expectedDate", "gstTotal", "id", "notes", "number", "partyId", "projectId", "receiptTolerancePct", "rejectReason", "shortCloseReason", "shortClosedAt", "status", "subtotal", "total" FROM "PurchaseOrder";
DROP TABLE "PurchaseOrder";
ALTER TABLE "new_PurchaseOrder" RENAME TO "PurchaseOrder";
CREATE UNIQUE INDEX "PurchaseOrder_number_key" ON "PurchaseOrder"("number");
CREATE INDEX "PurchaseOrder_projectId_idx" ON "PurchaseOrder"("projectId");
CREATE TABLE "new_PurchaseOrderLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "poId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "qty" DECIMAL NOT NULL,
    "qtyReceived" DECIMAL NOT NULL DEFAULT 0,
    "rate" DECIMAL NOT NULL,
    "gstRate" DECIMAL NOT NULL DEFAULT 18,
    "amount" DECIMAL NOT NULL DEFAULT 0,
    "requisitionLineId" INTEGER,
    "qtyShortClosed" DECIMAL NOT NULL DEFAULT 0,
    "discountPct" DECIMAL NOT NULL DEFAULT 0,
    "deliveryDate" DATETIME,
    CONSTRAINT "PurchaseOrderLine_poId_fkey" FOREIGN KEY ("poId") REFERENCES "PurchaseOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PurchaseOrderLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "PurchaseOrderLine_requisitionLineId_fkey" FOREIGN KEY ("requisitionLineId") REFERENCES "PurchaseRequisitionLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_PurchaseOrderLine" ("amount", "description", "gstRate", "id", "itemId", "poId", "qty", "qtyReceived", "qtyShortClosed", "rate", "requisitionLineId") SELECT "amount", "description", "gstRate", "id", "itemId", "poId", "qty", "qtyReceived", "qtyShortClosed", "rate", "requisitionLineId" FROM "PurchaseOrderLine";
DROP TABLE "PurchaseOrderLine";
ALTER TABLE "new_PurchaseOrderLine" RENAME TO "PurchaseOrderLine";
CREATE INDEX "PurchaseOrderLine_poId_idx" ON "PurchaseOrderLine"("poId");
CREATE INDEX "PurchaseOrderLine_requisitionLineId_idx" ON "PurchaseOrderLine"("requisitionLineId");
CREATE TABLE "new_Payment" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "direction" TEXT NOT NULL,
    "partyId" INTEGER,
    "invoiceId" INTEGER,
    "vendorBillId" INTEGER,
    "amount" DECIMAL NOT NULL,
    "mode" TEXT NOT NULL,
    "reference" TEXT,
    "notes" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "accountId" INTEGER,
    "chequeNo" TEXT,
    "chequeDate" DATETIME,
    "bankCharges" DECIMAL NOT NULL DEFAULT 0,
    CONSTRAINT "Payment_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Payment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "SalesInvoice" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Payment_vendorBillId_fkey" FOREIGN KEY ("vendorBillId") REFERENCES "VendorBill" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Payment_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Payment" ("amount", "createdAt", "date", "direction", "id", "invoiceId", "mode", "notes", "number", "partyId", "reference", "vendorBillId") SELECT "amount", "createdAt", "date", "direction", "id", "invoiceId", "mode", "notes", "number", "partyId", "reference", "vendorBillId" FROM "Payment";
DROP TABLE "Payment";
ALTER TABLE "new_Payment" RENAME TO "Payment";
CREATE UNIQUE INDEX "Payment_number_key" ON "Payment"("number");
CREATE INDEX "Payment_vendorBillId_idx" ON "Payment"("vendorBillId");
CREATE TABLE "new_PaymentAllocation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "paymentId" INTEGER NOT NULL,
    "invoiceId" INTEGER,
    "amount" DECIMAL NOT NULL,
    "vendorBillId" INTEGER,
    CONSTRAINT "PaymentAllocation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PaymentAllocation_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "SalesInvoice" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PaymentAllocation_vendorBillId_fkey" FOREIGN KEY ("vendorBillId") REFERENCES "VendorBill" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_PaymentAllocation" ("amount", "id", "invoiceId", "paymentId") SELECT "amount", "id", "invoiceId", "paymentId" FROM "PaymentAllocation";
DROP TABLE "PaymentAllocation";
ALTER TABLE "new_PaymentAllocation" RENAME TO "PaymentAllocation";
CREATE INDEX "PaymentAllocation_paymentId_idx" ON "PaymentAllocation"("paymentId");
CREATE INDEX "PaymentAllocation_invoiceId_idx" ON "PaymentAllocation"("invoiceId");
CREATE INDEX "PaymentAllocation_vendorBillId_idx" ON "PaymentAllocation"("vendorBillId");
CREATE TABLE "new_CrmTask" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "subject" TEXT NOT NULL,
    "description" TEXT,
    "startDate" DATETIME,
    "dueDate" DATETIME,
    "priority" TEXT NOT NULL DEFAULT 'MEDIUM',
    "status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "assignedToId" INTEGER,
    "leadId" INTEGER,
    "dealId" INTEGER,
    "contactId" INTEGER,
    "partyId" INTEGER,
    "completedAt" DATETIME,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "type" TEXT NOT NULL DEFAULT 'TASK',
    CONSTRAINT "CrmTask_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CrmTask_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CrmTask_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "Deal" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CrmTask_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CrmTask_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_CrmTask" ("assignedToId", "completedAt", "contactId", "createdAt", "createdById", "dealId", "description", "dueDate", "id", "leadId", "partyId", "priority", "startDate", "status", "subject", "updatedAt") SELECT "assignedToId", "completedAt", "contactId", "createdAt", "createdById", "dealId", "description", "dueDate", "id", "leadId", "partyId", "priority", "startDate", "status", "subject", "updatedAt" FROM "CrmTask";
DROP TABLE "CrmTask";
ALTER TABLE "new_CrmTask" RENAME TO "CrmTask";
CREATE INDEX "CrmTask_status_dueDate_idx" ON "CrmTask"("status", "dueDate");
CREATE INDEX "CrmTask_assignedToId_idx" ON "CrmTask"("assignedToId");
CREATE INDEX "CrmTask_leadId_idx" ON "CrmTask"("leadId");
CREATE INDEX "CrmTask_dealId_idx" ON "CrmTask"("dealId");
CREATE TABLE "new_IssueSlip" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "warehouseId" INTEGER NOT NULL,
    "bay" TEXT,
    "equipment" TEXT,
    "jobcardId" INTEGER,
    "bomId" INTEGER,
    "issuedTo" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ISSUED',
    "notes" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "projectId" INTEGER,
    "materialRequirementId" INTEGER,
    "purpose" TEXT NOT NULL DEFAULT 'PRODUCTION',
    "departmentId" INTEGER,
    CONSTRAINT "IssueSlip_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "IssueSlip_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "IssueSlip_bomId_fkey" FOREIGN KEY ("bomId") REFERENCES "Bom" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "IssueSlip_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "IssueSlip_materialRequirementId_fkey" FOREIGN KEY ("materialRequirementId") REFERENCES "MaterialRequirement" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "IssueSlip_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_IssueSlip" ("bay", "bomId", "createdAt", "date", "equipment", "id", "issuedTo", "jobcardId", "materialRequirementId", "notes", "number", "projectId", "status", "warehouseId") SELECT "bay", "bomId", "createdAt", "date", "equipment", "id", "issuedTo", "jobcardId", "materialRequirementId", "notes", "number", "projectId", "status", "warehouseId" FROM "IssueSlip";
DROP TABLE "IssueSlip";
ALTER TABLE "new_IssueSlip" RENAME TO "IssueSlip";
CREATE UNIQUE INDEX "IssueSlip_number_key" ON "IssueSlip"("number");
CREATE INDEX "IssueSlip_status_idx" ON "IssueSlip"("status");
CREATE INDEX "IssueSlip_jobcardId_idx" ON "IssueSlip"("jobcardId");
CREATE INDEX "IssueSlip_projectId_idx" ON "IssueSlip"("projectId");
CREATE INDEX "IssueSlip_materialRequirementId_idx" ON "IssueSlip"("materialRequirementId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "PartyAddress_partyId_idx" ON "PartyAddress"("partyId");

-- CreateIndex
CREATE UNIQUE INDEX "Lead_number_key" ON "Lead"("number");

