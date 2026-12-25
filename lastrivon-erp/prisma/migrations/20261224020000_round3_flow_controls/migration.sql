-- Round 3: flow controls, approvals, QC gates, stores and costing.
-- Company workflow flags (all default off), control values, books lock and bank details;
-- approval grants (UserGrant); structured audit details (AuditLog.userId / details / ip);
-- quotation revisions and customer approval; SO customer PO, salesperson and credit override;
-- invoice-from-dispatch links; pre-dispatch inspection; BOM lifecycle (status, kind, project,
-- revision chain, frozen standard cost); work-order release, operation quantities and shop-floor
-- entries (JobcardOperationEntry); QC gate links and dispositions; FG QC split on production
-- batches; material requirements, stock reservations and stock transfers; warehouse kinds and
-- adjustment reason codes; PO short-close, receipt tolerance and indent links; supplier document
-- and invoice numbers with active-key duplicate guards; line-level three-way match; journal
-- reversal; project approval lifecycle, baseline and machine / overhead budgets.
-- Existing tables only gain nullable or defaulted columns; enum values are TEXT in SQLite, so the
-- new DocStatus / StockEntryStatus / PurchaseStatus values need no SQL.
-- Tables that gain a foreign key (AuditLog, JournalEntry, Warehouse, Quotation, SalesOrder,
-- PurchaseOrder, PurchaseOrderLine, GRN, Bom, Jobcard, JobcardOperation, ProductionBatch,
-- QualityCheck, PurchaseRequisition, VendorBillLine, IssueSlip, MrpRun) are rebuilt by Prisma
-- (RedefineTables) and every existing row is copied unchanged. SalesInvoice, VendorBill,
-- DispatchLine and GrnLine use ALTER TABLE ADD COLUMN instead of Prisma's rebuild: a rebuild copies
-- every current column by name, so it fails when an older migration that adds one of those columns
-- runs after this one (tests/migration-sqlite.test.ts replays the return-lineage migration last).
-- Their two new foreign keys (SalesInvoice.salespersonId, VendorBill.projectId) use a column-level
-- REFERENCES clause, like the return-lineage migration. Company, Project, PurchaseRequisitionLine,
-- IssueSlipLine and MrpLine gain only plain columns, so they use ALTER TABLE ADD COLUMN as well.
-- Generated with prisma migrate diff; data fix-ups are at the end.

-- AlterTable
ALTER TABLE "StockEntry" ADD COLUMN "approvedAt" DATETIME;
ALTER TABLE "StockEntry" ADD COLUMN "approvedById" INTEGER;
ALTER TABLE "StockEntry" ADD COLUMN "cancelReason" TEXT;
ALTER TABLE "StockEntry" ADD COLUMN "cancelledAt" DATETIME;
ALTER TABLE "StockEntry" ADD COLUMN "createdById" INTEGER;
ALTER TABLE "StockEntry" ADD COLUMN "reasonCode" TEXT;
ALTER TABLE "StockEntry" ADD COLUMN "rejectReason" TEXT;
ALTER TABLE "StockEntry" ADD COLUMN "submittedAt" DATETIME;

-- AlterTable
ALTER TABLE "StockEntryLine" ADD COLUMN "postedRate" DECIMAL;

-- AlterTable
ALTER TABLE "SalesInvoiceLine" ADD COLUMN "dispatchLineId" INTEGER;

-- AlterTable
ALTER TABLE "DispatchChallan" ADD COLUMN "inspectedAt" DATETIME;
ALTER TABLE "DispatchChallan" ADD COLUMN "inspectedById" INTEGER;

-- AlterTable
ALTER TABLE "DeliveryChallan" ADD COLUMN "costJournalId" INTEGER;

-- AlterTable
ALTER TABLE "Machine" ADD COLUMN "capacity" TEXT;
ALTER TABLE "Machine" ADD COLUMN "hourRate" DECIMAL;
ALTER TABLE "Machine" ADD COLUMN "installedOn" DATETIME;
ALTER TABLE "Machine" ADD COLUMN "machineType" TEXT;
ALTER TABLE "Machine" ADD COLUMN "make" TEXT;
ALTER TABLE "Machine" ADD COLUMN "model" TEXT;
ALTER TABLE "Machine" ADD COLUMN "serialNo" TEXT;

-- AlterTable (Company: ALTER instead of a rebuild)
ALTER TABLE "Company" ADD COLUMN "requireQuotationApproval" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "requireIndentForPo" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "poMakerChecker" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "requireBomApproval" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "requireWorkOrderRelease" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "releaseRequiresMaterial" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "releaseRequiresSchedule" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "autoIndentOnShortage" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "enforceOperationSequence" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "enforceQcGate" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "requireDispatchInspection" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "requireStockEntryApproval" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "enforceThreeWayMatch" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "requireProjectApproval" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "autoCreateProjectOnSo" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "postProductionVariance" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Company" ADD COLUMN "poApprovalLimit" DECIMAL;
ALTER TABLE "Company" ADD COLUMN "matchRateTolerancePct" DECIMAL NOT NULL DEFAULT 2;
ALTER TABLE "Company" ADD COLUMN "productionTolerancePct" DECIMAL NOT NULL DEFAULT 10;
ALTER TABLE "Company" ADD COLUMN "overheadPct" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "Company" ADD COLUMN "fyStartMonth" INTEGER NOT NULL DEFAULT 4;
ALTER TABLE "Company" ADD COLUMN "booksLockedUntil" DATETIME;
ALTER TABLE "Company" ADD COLUMN "booksLockedById" INTEGER;
ALTER TABLE "Company" ADD COLUMN "booksLockedAt" DATETIME;
ALTER TABLE "Company" ADD COLUMN "booksLockReason" TEXT;
ALTER TABLE "Company" ADD COLUMN "bankName" TEXT;
ALTER TABLE "Company" ADD COLUMN "bankAccountNo" TEXT;
ALTER TABLE "Company" ADD COLUMN "bankIfsc" TEXT;
ALTER TABLE "Company" ADD COLUMN "bankBranch" TEXT;
ALTER TABLE "Company" ADD COLUMN "upiId" TEXT;

-- AlterTable (SalesInvoice: ALTER instead of a rebuild)
ALTER TABLE "SalesInvoice" ADD COLUMN "salespersonId" INTEGER REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SalesInvoice" ADD COLUMN "dispatchId" INTEGER;
ALTER TABLE "SalesInvoice" ADD COLUMN "customerPoNo" TEXT;

-- AlterTable (DispatchLine: ALTER instead of a rebuild)
ALTER TABLE "DispatchLine" ADD COLUMN "salesOrderLineId" INTEGER;
ALTER TABLE "DispatchLine" ADD COLUMN "invoicedQty" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "DispatchLine" ADD COLUMN "acceptedQty" DECIMAL;
ALTER TABLE "DispatchLine" ADD COLUMN "rejectedQty" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "DispatchLine" ADD COLUMN "rejectionNotes" TEXT;

-- AlterTable (GrnLine: ALTER instead of a rebuild)
ALTER TABLE "GrnLine" ADD COLUMN "batchNo" TEXT;
ALTER TABLE "GrnLine" ADD COLUMN "mfgDate" DATETIME;
ALTER TABLE "GrnLine" ADD COLUMN "expiryDate" DATETIME;
ALTER TABLE "GrnLine" ADD COLUMN "qtyBilled" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "GrnLine" ADD COLUMN "rejectReason" TEXT;

-- AlterTable (PurchaseRequisitionLine: ALTER instead of a rebuild)
ALTER TABLE "PurchaseRequisitionLine" ADD COLUMN "orderedQty" DECIMAL NOT NULL DEFAULT 0;

-- AlterTable (VendorBill: ALTER instead of a rebuild)
ALTER TABLE "VendorBill" ADD COLUMN "supplierInvoiceNo" TEXT;
ALTER TABLE "VendorBill" ADD COLUMN "supplierInvoiceDate" DATETIME;
ALTER TABLE "VendorBill" ADD COLUMN "activeSupplierInvoiceKey" TEXT;
ALTER TABLE "VendorBill" ADD COLUMN "isReverseCharge" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "VendorBill" ADD COLUMN "matchOverrideReason" TEXT;
ALTER TABLE "VendorBill" ADD COLUMN "matchOverrideById" INTEGER;
ALTER TABLE "VendorBill" ADD COLUMN "projectId" INTEGER REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable (IssueSlipLine: ALTER instead of a rebuild)
ALTER TABLE "IssueSlipLine" ADD COLUMN "qtyConsumed" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "IssueSlipLine" ADD COLUMN "qtyReturned" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "IssueSlipLine" ADD COLUMN "requiredQty" DECIMAL;
ALTER TABLE "IssueSlipLine" ADD COLUMN "overIssueReason" TEXT;

-- AlterTable (MrpLine: ALTER instead of a rebuild)
ALTER TABLE "MrpLine" ADD COLUMN "reservedQty" DECIMAL NOT NULL DEFAULT 0;

-- AlterTable (Project: ALTER instead of a rebuild)
ALTER TABLE "Project" ADD COLUMN "submittedAt" DATETIME;
ALTER TABLE "Project" ADD COLUMN "submittedById" INTEGER;
ALTER TABLE "Project" ADD COLUMN "approvedAt" DATETIME;
ALTER TABLE "Project" ADD COLUMN "approvedById" INTEGER;
ALTER TABLE "Project" ADD COLUMN "rejectedAt" DATETIME;
ALTER TABLE "Project" ADD COLUMN "rejectReason" TEXT;
ALTER TABLE "Project" ADD COLUMN "startedAt" DATETIME;
ALTER TABLE "Project" ADD COLUMN "closedAt" DATETIME;
ALTER TABLE "Project" ADD COLUMN "closedById" INTEGER;
ALTER TABLE "Project" ADD COLUMN "closeReason" TEXT;
ALTER TABLE "Project" ADD COLUMN "budgetMachine" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "Project" ADD COLUMN "budgetOverhead" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "Project" ADD COLUMN "baselineLockedAt" DATETIME;
ALTER TABLE "Project" ADD COLUMN "baselineStartDate" DATETIME;
ALTER TABLE "Project" ADD COLUMN "baselineEndDate" DATETIME;
ALTER TABLE "Project" ADD COLUMN "baselineBudget" TEXT;
ALTER TABLE "Project" ADD COLUMN "revisedEndDate" DATETIME;

-- CreateTable
CREATE TABLE "StockTransfer" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "fromWarehouseId" INTEGER NOT NULL,
    "toWarehouseId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "reason" TEXT,
    "projectId" INTEGER,
    "jobcardId" INTEGER,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "postedAt" DATETIME,
    "postedById" INTEGER,
    "cancelledAt" DATETIME,
    "cancelReason" TEXT,
    CONSTRAINT "StockTransfer_fromWarehouseId_fkey" FOREIGN KEY ("fromWarehouseId") REFERENCES "Warehouse" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "StockTransfer_toWarehouseId_fkey" FOREIGN KEY ("toWarehouseId") REFERENCES "Warehouse" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "StockTransfer_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "StockTransfer_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "StockTransferLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "transferId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "qty" DECIMAL NOT NULL,
    "notes" TEXT,
    CONSTRAINT "StockTransferLine_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "StockTransfer" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "StockTransferLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "JobcardOperationEntry" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "operationId" INTEGER NOT NULL,
    "date" DATETIME NOT NULL,
    "qtyGood" DECIMAL NOT NULL DEFAULT 0,
    "qtyRejected" DECIMAL NOT NULL DEFAULT 0,
    "qtyRework" DECIMAL NOT NULL DEFAULT 0,
    "hours" DECIMAL,
    "machineId" INTEGER,
    "operatorId" INTEGER,
    "remarks" TEXT,
    "overrideReason" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "JobcardOperationEntry_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "JobcardOperation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperationEntry_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "UserGrant" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "grant" TEXT NOT NULL,
    "limitAmount" DECIMAL,
    "grantedById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UserGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "UserGrant_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MaterialRequirement" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "projectId" INTEGER,
    "jobcardId" INTEGER,
    "bomId" INTEGER,
    "qty" DECIMAL NOT NULL,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" DATETIME,
    "cancelReason" TEXT,
    CONSTRAINT "MaterialRequirement_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MaterialRequirement_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MaterialRequirement_bomId_fkey" FOREIGN KEY ("bomId") REFERENCES "Bom" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MaterialRequirementLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "requirementId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "warehouseId" INTEGER,
    "requiredQty" DECIMAL NOT NULL,
    "reservedQty" DECIMAL NOT NULL DEFAULT 0,
    "issuedQty" DECIMAL NOT NULL DEFAULT 0,
    "shortQty" DECIMAL NOT NULL DEFAULT 0,
    "requisitionLineId" INTEGER,
    CONSTRAINT "MaterialRequirementLine_requirementId_fkey" FOREIGN KEY ("requirementId") REFERENCES "MaterialRequirement" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "MaterialRequirementLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "MaterialRequirementLine_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MaterialRequirementLine_requisitionLineId_fkey" FOREIGN KEY ("requisitionLineId") REFERENCES "PurchaseRequisitionLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "StockReservation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "itemId" INTEGER NOT NULL,
    "warehouseId" INTEGER,
    "qty" DECIMAL NOT NULL,
    "consumedQty" DECIMAL NOT NULL DEFAULT 0,
    "refType" TEXT NOT NULL,
    "refId" INTEGER NOT NULL,
    "projectId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" DATETIME,
    "releaseReason" TEXT,
    CONSTRAINT "StockReservation_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "StockReservation_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "StockReservation_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_AuditLog" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userEmail" TEXT,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" INTEGER,
    "details" TEXT,
    "ip" TEXT,
    CONSTRAINT "AuditLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_AuditLog" ("action", "createdAt", "entity", "entityId", "id", "userEmail") SELECT "action", "createdAt", "entity", "entityId", "id", "userEmail" FROM "AuditLog";
DROP TABLE "AuditLog";
ALTER TABLE "new_AuditLog" RENAME TO "AuditLog";
CREATE INDEX "AuditLog_entity_entityId_idx" ON "AuditLog"("entity", "entityId");
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");
CREATE INDEX "AuditLog_userEmail_idx" ON "AuditLog"("userEmail");
CREATE INDEX "AuditLog_userId_idx" ON "AuditLog"("userId");
CREATE TABLE "new_JournalEntry" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "narration" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "totalDebit" DECIMAL NOT NULL DEFAULT 0,
    "totalCredit" DECIMAL NOT NULL DEFAULT 0,
    "reversalOfId" INTEGER,
    "reverseReason" TEXT,
    CONSTRAINT "JournalEntry_reversalOfId_fkey" FOREIGN KEY ("reversalOfId") REFERENCES "JournalEntry" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_JournalEntry" ("date", "id", "narration", "number", "status", "totalCredit", "totalDebit") SELECT "date", "id", "narration", "number", "status", "totalCredit", "totalDebit" FROM "JournalEntry";
DROP TABLE "JournalEntry";
ALTER TABLE "new_JournalEntry" RENAME TO "JournalEntry";
CREATE UNIQUE INDEX "JournalEntry_number_key" ON "JournalEntry"("number");
CREATE UNIQUE INDEX "JournalEntry_reversalOfId_key" ON "JournalEntry"("reversalOfId");
CREATE INDEX "JournalEntry_status_date_idx" ON "JournalEntry"("status", "date");
CREATE TABLE "new_Warehouse" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "kind" TEXT NOT NULL DEFAULT 'STORE',
    "address" TEXT,
    "gstin" TEXT,
    "inChargeId" INTEGER,
    CONSTRAINT "Warehouse_inChargeId_fkey" FOREIGN KEY ("inChargeId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Warehouse" ("code", "id", "isActive", "name") SELECT "code", "id", "isActive", "name" FROM "Warehouse";
DROP TABLE "Warehouse";
ALTER TABLE "new_Warehouse" RENAME TO "Warehouse";
CREATE UNIQUE INDEX "Warehouse_code_key" ON "Warehouse"("code");
CREATE INDEX "Warehouse_inChargeId_idx" ON "Warehouse"("inChargeId");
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
    CONSTRAINT "Quotation_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Quotation_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "Quotation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Quotation_salespersonId_fkey" FOREIGN KEY ("salespersonId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Quotation" ("cgst", "date", "discount", "id", "igst", "notes", "number", "partyId", "sgst", "status", "subtotal", "total", "validTill") SELECT "cgst", "date", "discount", "id", "igst", "notes", "number", "partyId", "sgst", "status", "subtotal", "total", "validTill" FROM "Quotation";
DROP TABLE "Quotation";
ALTER TABLE "new_Quotation" RENAME TO "Quotation";
CREATE UNIQUE INDEX "Quotation_number_key" ON "Quotation"("number");
CREATE UNIQUE INDEX "Quotation_supersedesId_key" ON "Quotation"("supersedesId");
CREATE INDEX "Quotation_salespersonId_idx" ON "Quotation"("salespersonId");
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
    CONSTRAINT "SalesOrder_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SalesOrder_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SalesOrder_salespersonId_fkey" FOREIGN KEY ("salespersonId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_SalesOrder" ("cgst", "date", "id", "igst", "notes", "number", "partyId", "quotationId", "sgst", "status", "subtotal", "total") SELECT "cgst", "date", "id", "igst", "notes", "number", "partyId", "quotationId", "sgst", "status", "subtotal", "total" FROM "SalesOrder";
DROP TABLE "SalesOrder";
ALTER TABLE "new_SalesOrder" RENAME TO "SalesOrder";
CREATE UNIQUE INDEX "SalesOrder_number_key" ON "SalesOrder"("number");
CREATE UNIQUE INDEX "SalesOrder_quotationId_key" ON "SalesOrder"("quotationId");
CREATE INDEX "SalesOrder_salespersonId_idx" ON "SalesOrder"("salespersonId");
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
    CONSTRAINT "PurchaseOrder_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "PurchaseOrder_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_PurchaseOrder" ("approvedAt", "approvedById", "date", "expectedDate", "gstTotal", "id", "notes", "number", "partyId", "status", "subtotal", "total") SELECT "approvedAt", "approvedById", "date", "expectedDate", "gstTotal", "id", "notes", "number", "partyId", "status", "subtotal", "total" FROM "PurchaseOrder";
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
    CONSTRAINT "PurchaseOrderLine_poId_fkey" FOREIGN KEY ("poId") REFERENCES "PurchaseOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PurchaseOrderLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "PurchaseOrderLine_requisitionLineId_fkey" FOREIGN KEY ("requisitionLineId") REFERENCES "PurchaseRequisitionLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_PurchaseOrderLine" ("amount", "description", "gstRate", "id", "itemId", "poId", "qty", "qtyReceived", "rate") SELECT "amount", "description", "gstRate", "id", "itemId", "poId", "qty", "qtyReceived", "rate" FROM "PurchaseOrderLine";
DROP TABLE "PurchaseOrderLine";
ALTER TABLE "new_PurchaseOrderLine" RENAME TO "PurchaseOrderLine";
CREATE INDEX "PurchaseOrderLine_poId_idx" ON "PurchaseOrderLine"("poId");
CREATE INDEX "PurchaseOrderLine_requisitionLineId_idx" ON "PurchaseOrderLine"("requisitionLineId");
CREATE TABLE "new_GRN" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "poId" INTEGER,
    "vendorWorkOrderId" INTEGER,
    "vendorDeliveryChallanId" INTEGER,
    "partyId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "vehicleNo" TEXT,
    "notes" TEXT,
    "supplierDocNo" TEXT,
    "supplierDocDate" DATETIME,
    "activeSupplierDocKey" TEXT,
    "projectId" INTEGER,
    "cancelledAt" DATETIME,
    "cancelReason" TEXT,
    "cancelledById" INTEGER,
    CONSTRAINT "GRN_poId_fkey" FOREIGN KEY ("poId") REFERENCES "PurchaseOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "GRN_vendorWorkOrderId_fkey" FOREIGN KEY ("vendorWorkOrderId") REFERENCES "VendorWorkOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "GRN_vendorDeliveryChallanId_fkey" FOREIGN KEY ("vendorDeliveryChallanId") REFERENCES "VendorDeliveryChallan" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "GRN_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "GRN_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_GRN" ("date", "id", "notes", "number", "partyId", "poId", "status", "vehicleNo", "vendorDeliveryChallanId", "vendorWorkOrderId") SELECT "date", "id", "notes", "number", "partyId", "poId", "status", "vehicleNo", "vendorDeliveryChallanId", "vendorWorkOrderId" FROM "GRN";
DROP TABLE "GRN";
ALTER TABLE "new_GRN" RENAME TO "GRN";
CREATE UNIQUE INDEX "GRN_number_key" ON "GRN"("number");
CREATE UNIQUE INDEX "GRN_vendorDeliveryChallanId_key" ON "GRN"("vendorDeliveryChallanId");
CREATE UNIQUE INDEX "GRN_activeSupplierDocKey_key" ON "GRN"("activeSupplierDocKey");
CREATE INDEX "GRN_vendorWorkOrderId_idx" ON "GRN"("vendorWorkOrderId");
CREATE INDEX "GRN_projectId_idx" ON "GRN"("projectId");
CREATE TABLE "new_Bom" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "finishedItemId" INTEGER NOT NULL,
    "notes" TEXT,
    "bomType" TEXT NOT NULL DEFAULT 'MANUFACTURE',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'APPROVED',
    "kind" TEXT NOT NULL DEFAULT 'STANDARD',
    "projectId" INTEGER,
    "submittedAt" DATETIME,
    "submittedById" INTEGER,
    "approvedAt" DATETIME,
    "approvedById" INTEGER,
    "rejectReason" TEXT,
    "supersedesId" INTEGER,
    "effectiveFrom" DATETIME,
    "effectiveTo" DATETIME,
    "standardCostPerUnit" DECIMAL,
    CONSTRAINT "Bom_finishedItemId_fkey" FOREIGN KEY ("finishedItemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Bom_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Bom_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "Bom" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Bom" ("bomType", "code", "createdAt", "finishedItemId", "id", "isActive", "name", "notes", "revision", "updatedAt") SELECT "bomType", "code", "createdAt", "finishedItemId", "id", "isActive", "name", "notes", "revision", "updatedAt" FROM "Bom";
DROP TABLE "Bom";
ALTER TABLE "new_Bom" RENAME TO "Bom";
CREATE UNIQUE INDEX "Bom_code_key" ON "Bom"("code");
CREATE UNIQUE INDEX "Bom_supersedesId_key" ON "Bom"("supersedesId");
CREATE INDEX "Bom_status_idx" ON "Bom"("status");
CREATE INDEX "Bom_projectId_idx" ON "Bom"("projectId");
CREATE TABLE "new_Jobcard" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "partyId" INTEGER,
    "transactionId" INTEGER,
    "inwardMovementId" INTEGER,
    "lotBatchNo" TEXT,
    "itemId" INTEGER,
    "itemDescription" TEXT NOT NULL,
    "qtyOrdered" DECIMAL NOT NULL,
    "qtyProduced" DECIMAL NOT NULL DEFAULT 0,
    "qtyRejected" DECIMAL NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "priority" TEXT NOT NULL DEFAULT 'MEDIUM',
    "remarks" TEXT,
    "projectNumber" TEXT,
    "assemblyNumber" TEXT,
    "drawingNumber" TEXT,
    "startDate" DATETIME,
    "endDate" DATETIME,
    "workStatus" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "checklist" TEXT,
    "completedAt" DATETIME,
    "completedById" INTEGER,
    "assignedOperatorId" INTEGER,
    "projectEngineerId" INTEGER,
    "projectId" INTEGER,
    "bomId" INTEGER,
    "salesOrderLineId" INTEGER,
    "releasedAt" DATETIME,
    "releasedById" INTEGER,
    "cancelReason" TEXT,
    "cancelledAt" DATETIME,
    "scheduleCommittedAt" DATETIME,
    "scheduleCommittedById" INTEGER,
    CONSTRAINT "Jobcard_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "JobworkTransaction" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_inwardMovementId_fkey" FOREIGN KEY ("inwardMovementId") REFERENCES "CustomerMaterialMovement" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_completedById_fkey" FOREIGN KEY ("completedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_assignedOperatorId_fkey" FOREIGN KEY ("assignedOperatorId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_projectEngineerId_fkey" FOREIGN KEY ("projectEngineerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_bomId_fkey" FOREIGN KEY ("bomId") REFERENCES "Bom" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_salesOrderLineId_fkey" FOREIGN KEY ("salesOrderLineId") REFERENCES "SalesOrderLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Jobcard" ("assemblyNumber", "assignedOperatorId", "checklist", "completedAt", "completedById", "date", "drawingNumber", "endDate", "id", "inwardMovementId", "itemDescription", "itemId", "lotBatchNo", "number", "partyId", "priority", "projectEngineerId", "projectId", "projectNumber", "qtyOrdered", "qtyProduced", "qtyRejected", "remarks", "startDate", "status", "transactionId", "workStatus") SELECT "assemblyNumber", "assignedOperatorId", "checklist", "completedAt", "completedById", "date", "drawingNumber", "endDate", "id", "inwardMovementId", "itemDescription", "itemId", "lotBatchNo", "number", "partyId", "priority", "projectEngineerId", "projectId", "projectNumber", "qtyOrdered", "qtyProduced", "qtyRejected", "remarks", "startDate", "status", "transactionId", "workStatus" FROM "Jobcard";
DROP TABLE "Jobcard";
ALTER TABLE "new_Jobcard" RENAME TO "Jobcard";
CREATE UNIQUE INDEX "Jobcard_number_key" ON "Jobcard"("number");
CREATE INDEX "Jobcard_projectEngineerId_idx" ON "Jobcard"("projectEngineerId");
CREATE INDEX "Jobcard_assignedOperatorId_idx" ON "Jobcard"("assignedOperatorId");
CREATE INDEX "Jobcard_transactionId_idx" ON "Jobcard"("transactionId");
CREATE INDEX "Jobcard_inwardMovementId_idx" ON "Jobcard"("inwardMovementId");
CREATE INDEX "Jobcard_projectId_idx" ON "Jobcard"("projectId");
CREATE INDEX "Jobcard_bomId_idx" ON "Jobcard"("bomId");
CREATE INDEX "Jobcard_salesOrderLineId_idx" ON "Jobcard"("salesOrderLineId");
CREATE TABLE "new_JobcardOperation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "jobcardId" INTEGER NOT NULL,
    "departmentId" INTEGER,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "processName" TEXT NOT NULL,
    "processId" INTEGER,
    "stage" TEXT,
    "requiresApproval" BOOLEAN NOT NULL DEFAULT false,
    "machineName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "assignedTo" TEXT,
    "instructions" TEXT,
    "estimatedHours" DECIMAL,
    "actualHours" DECIMAL,
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    "notes" TEXT,
    "workCenterId" INTEGER,
    "routingOperationId" INTEGER,
    "plannedStart" DATETIME,
    "plannedEnd" DATETIME,
    "machineId" INTEGER,
    "qtyIn" DECIMAL,
    "qtyGood" DECIMAL NOT NULL DEFAULT 0,
    "qtyRejected" DECIMAL NOT NULL DEFAULT 0,
    "qtyRework" DECIMAL NOT NULL DEFAULT 0,
    "inspectionRequired" BOOLEAN NOT NULL DEFAULT false,
    "startedById" INTEGER,
    "completedById" INTEGER,
    "overrideReason" TEXT,
    CONSTRAINT "JobcardOperation_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_processId_fkey" FOREIGN KEY ("processId") REFERENCES "Process" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_workCenterId_fkey" FOREIGN KEY ("workCenterId") REFERENCES "WorkCenter" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_routingOperationId_fkey" FOREIGN KEY ("routingOperationId") REFERENCES "RoutingOperation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_JobcardOperation" ("actualHours", "assignedTo", "completedAt", "departmentId", "estimatedHours", "id", "instructions", "jobcardId", "machineName", "notes", "plannedEnd", "plannedStart", "processId", "processName", "requiresApproval", "routingOperationId", "sequence", "stage", "startedAt", "status", "workCenterId") SELECT "actualHours", "assignedTo", "completedAt", "departmentId", "estimatedHours", "id", "instructions", "jobcardId", "machineName", "notes", "plannedEnd", "plannedStart", "processId", "processName", "requiresApproval", "routingOperationId", "sequence", "stage", "startedAt", "status", "workCenterId" FROM "JobcardOperation";
DROP TABLE "JobcardOperation";
ALTER TABLE "new_JobcardOperation" RENAME TO "JobcardOperation";
CREATE INDEX "JobcardOperation_jobcardId_idx" ON "JobcardOperation"("jobcardId");
CREATE INDEX "JobcardOperation_departmentId_idx" ON "JobcardOperation"("departmentId");
CREATE INDEX "JobcardOperation_processId_idx" ON "JobcardOperation"("processId");
CREATE INDEX "JobcardOperation_workCenterId_idx" ON "JobcardOperation"("workCenterId");
CREATE INDEX "JobcardOperation_routingOperationId_idx" ON "JobcardOperation"("routingOperationId");
CREATE INDEX "JobcardOperation_machineId_idx" ON "JobcardOperation"("machineId");
CREATE TABLE "new_ProductionBatch" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "jobcardId" INTEGER,
    "itemId" INTEGER NOT NULL,
    "bomId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'PLANNED',
    "qtyPlanned" DECIMAL NOT NULL,
    "qtyProduced" DECIMAL NOT NULL DEFAULT 0,
    "qtyRejected" DECIMAL NOT NULL DEFAULT 0,
    "completedAt" DATETIME,
    "machineName" TEXT,
    "notes" TEXT,
    "finishedWarehouseId" INTEGER,
    "reworkOfBatchId" INTEGER,
    "reworkReason" TEXT,
    "projectId" INTEGER,
    "qtyQcPending" DECIMAL NOT NULL DEFAULT 0,
    "qtyAccepted" DECIMAL NOT NULL DEFAULT 0,
    "qtyRework" DECIMAL NOT NULL DEFAULT 0,
    "qtyScrap" DECIMAL NOT NULL DEFAULT 0,
    "scrapReason" TEXT,
    "cancelledAt" DATETIME,
    "cancelReason" TEXT,
    CONSTRAINT "ProductionBatch_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProductionBatch_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ProductionBatch_bomId_fkey" FOREIGN KEY ("bomId") REFERENCES "Bom" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProductionBatch_finishedWarehouseId_fkey" FOREIGN KEY ("finishedWarehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProductionBatch_reworkOfBatchId_fkey" FOREIGN KEY ("reworkOfBatchId") REFERENCES "ProductionBatch" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProductionBatch_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_ProductionBatch" ("bomId", "completedAt", "date", "finishedWarehouseId", "id", "itemId", "jobcardId", "machineName", "notes", "number", "qtyPlanned", "qtyProduced", "qtyRejected", "reworkOfBatchId", "reworkReason", "status") SELECT "bomId", "completedAt", "date", "finishedWarehouseId", "id", "itemId", "jobcardId", "machineName", "notes", "number", "qtyPlanned", "qtyProduced", "qtyRejected", "reworkOfBatchId", "reworkReason", "status" FROM "ProductionBatch";
DROP TABLE "ProductionBatch";
ALTER TABLE "new_ProductionBatch" RENAME TO "ProductionBatch";
CREATE UNIQUE INDEX "ProductionBatch_number_key" ON "ProductionBatch"("number");
CREATE INDEX "ProductionBatch_reworkOfBatchId_idx" ON "ProductionBatch"("reworkOfBatchId");
CREATE INDEX "ProductionBatch_finishedWarehouseId_idx" ON "ProductionBatch"("finishedWarehouseId");
CREATE INDEX "ProductionBatch_projectId_idx" ON "ProductionBatch"("projectId");
CREATE TABLE "new_QualityCheck" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "refType" TEXT NOT NULL,
    "refNo" TEXT NOT NULL,
    "jobcardId" INTEGER,
    "grnId" INTEGER,
    "productionBatchId" INTEGER,
    "result" TEXT NOT NULL DEFAULT 'PENDING',
    "inspector" TEXT,
    "remarks" TEXT,
    "templateId" INTEGER,
    "sampleSize" INTEGER,
    "inspectedQty" DECIMAL,
    "acceptedQty" DECIMAL,
    "rejectedQty" DECIMAL,
    "inspectorId" INTEGER,
    "stage" TEXT,
    "grnLineId" INTEGER,
    "operationId" INTEGER,
    "dispatchId" INTEGER,
    "rejectDisposition" TEXT,
    "reworkQty" DECIMAL,
    "scrapQty" DECIMAL,
    "decidedById" INTEGER,
    "decidedAt" DATETIME,
    "inspectionStartedAt" DATETIME,
    "dispositionPostedAt" DATETIME,
    "autoCreated" BOOLEAN NOT NULL DEFAULT false,
    "templateRevision" INTEGER,
    "templateSnapshot" TEXT,
    CONSTRAINT "QualityCheck_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_grnId_fkey" FOREIGN KEY ("grnId") REFERENCES "GRN" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_productionBatchId_fkey" FOREIGN KEY ("productionBatchId") REFERENCES "ProductionBatch" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "QualityTemplate" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_inspectorId_fkey" FOREIGN KEY ("inspectorId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_grnLineId_fkey" FOREIGN KEY ("grnLineId") REFERENCES "GrnLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "JobcardOperation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_dispatchId_fkey" FOREIGN KEY ("dispatchId") REFERENCES "DispatchChallan" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_QualityCheck" ("acceptedQty", "date", "grnId", "id", "inspectedQty", "inspector", "inspectorId", "jobcardId", "number", "productionBatchId", "refNo", "refType", "rejectedQty", "remarks", "result", "sampleSize", "templateId") SELECT "acceptedQty", "date", "grnId", "id", "inspectedQty", "inspector", "inspectorId", "jobcardId", "number", "productionBatchId", "refNo", "refType", "rejectedQty", "remarks", "result", "sampleSize", "templateId" FROM "QualityCheck";
DROP TABLE "QualityCheck";
ALTER TABLE "new_QualityCheck" RENAME TO "QualityCheck";
CREATE UNIQUE INDEX "QualityCheck_number_key" ON "QualityCheck"("number");
CREATE INDEX "QualityCheck_jobcardId_idx" ON "QualityCheck"("jobcardId");
CREATE INDEX "QualityCheck_grnId_idx" ON "QualityCheck"("grnId");
CREATE INDEX "QualityCheck_productionBatchId_idx" ON "QualityCheck"("productionBatchId");
CREATE INDEX "QualityCheck_templateId_idx" ON "QualityCheck"("templateId");
CREATE INDEX "QualityCheck_inspectorId_idx" ON "QualityCheck"("inspectorId");
CREATE INDEX "QualityCheck_grnLineId_idx" ON "QualityCheck"("grnLineId");
CREATE INDEX "QualityCheck_operationId_idx" ON "QualityCheck"("operationId");
CREATE INDEX "QualityCheck_dispatchId_idx" ON "QualityCheck"("dispatchId");
CREATE INDEX "QualityCheck_result_stage_idx" ON "QualityCheck"("result", "stage");
CREATE TABLE "new_PurchaseRequisition" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "requiredBy" DATETIME,
    "departmentId" INTEGER,
    "requestedById" INTEGER,
    "priority" TEXT NOT NULL DEFAULT 'MEDIUM',
    "purpose" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "approvedById" INTEGER,
    "approvedAt" DATETIME,
    "rejectReason" TEXT,
    "purchaseOrderId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelReason" TEXT,
    "projectId" INTEGER,
    "jobcardId" INTEGER,
    "materialRequirementId" INTEGER,
    "source" TEXT,
    CONSTRAINT "PurchaseRequisition_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisition_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisition_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisition_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisition_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisition_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisition_materialRequirementId_fkey" FOREIGN KEY ("materialRequirementId") REFERENCES "MaterialRequirement" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_PurchaseRequisition" ("approvedAt", "approvedById", "createdAt", "date", "departmentId", "id", "number", "priority", "purchaseOrderId", "purpose", "rejectReason", "requestedById", "requiredBy", "status", "updatedAt") SELECT "approvedAt", "approvedById", "createdAt", "date", "departmentId", "id", "number", "priority", "purchaseOrderId", "purpose", "rejectReason", "requestedById", "requiredBy", "status", "updatedAt" FROM "PurchaseRequisition";
DROP TABLE "PurchaseRequisition";
ALTER TABLE "new_PurchaseRequisition" RENAME TO "PurchaseRequisition";
CREATE UNIQUE INDEX "PurchaseRequisition_number_key" ON "PurchaseRequisition"("number");
CREATE INDEX "PurchaseRequisition_status_idx" ON "PurchaseRequisition"("status");
CREATE INDEX "PurchaseRequisition_departmentId_idx" ON "PurchaseRequisition"("departmentId");
CREATE INDEX "PurchaseRequisition_purchaseOrderId_idx" ON "PurchaseRequisition"("purchaseOrderId");
CREATE INDEX "PurchaseRequisition_projectId_idx" ON "PurchaseRequisition"("projectId");
CREATE INDEX "PurchaseRequisition_jobcardId_idx" ON "PurchaseRequisition"("jobcardId");
CREATE INDEX "PurchaseRequisition_materialRequirementId_idx" ON "PurchaseRequisition"("materialRequirementId");
CREATE TABLE "new_VendorBillLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "billId" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "qty" DECIMAL NOT NULL,
    "rate" DECIMAL NOT NULL,
    "amount" DECIMAL NOT NULL,
    "gstRate" DECIMAL,
    "itemId" INTEGER,
    "grnLineId" INTEGER,
    "poRate" DECIMAL,
    CONSTRAINT "VendorBillLine_billId_fkey" FOREIGN KEY ("billId") REFERENCES "VendorBill" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VendorBillLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "VendorBillLine_grnLineId_fkey" FOREIGN KEY ("grnLineId") REFERENCES "GrnLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_VendorBillLine" ("amount", "billId", "description", "gstRate", "id", "qty", "rate") SELECT "amount", "billId", "description", "gstRate", "id", "qty", "rate" FROM "VendorBillLine";
DROP TABLE "VendorBillLine";
ALTER TABLE "new_VendorBillLine" RENAME TO "VendorBillLine";
CREATE INDEX "VendorBillLine_billId_idx" ON "VendorBillLine"("billId");
CREATE INDEX "VendorBillLine_itemId_idx" ON "VendorBillLine"("itemId");
CREATE INDEX "VendorBillLine_grnLineId_idx" ON "VendorBillLine"("grnLineId");
CREATE TABLE "new_IssueSlip" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "warehouseId" INTEGER NOT NULL,
    "bay" TEXT NOT NULL,
    "equipment" TEXT,
    "jobcardId" INTEGER,
    "bomId" INTEGER,
    "issuedTo" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ISSUED',
    "notes" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "projectId" INTEGER,
    "materialRequirementId" INTEGER,
    CONSTRAINT "IssueSlip_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "IssueSlip_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "IssueSlip_bomId_fkey" FOREIGN KEY ("bomId") REFERENCES "Bom" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "IssueSlip_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "IssueSlip_materialRequirementId_fkey" FOREIGN KEY ("materialRequirementId") REFERENCES "MaterialRequirement" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_IssueSlip" ("bay", "bomId", "createdAt", "date", "equipment", "id", "issuedTo", "jobcardId", "notes", "number", "status", "warehouseId") SELECT "bay", "bomId", "createdAt", "date", "equipment", "id", "issuedTo", "jobcardId", "notes", "number", "status", "warehouseId" FROM "IssueSlip";
DROP TABLE "IssueSlip";
ALTER TABLE "new_IssueSlip" RENAME TO "IssueSlip";
CREATE UNIQUE INDEX "IssueSlip_number_key" ON "IssueSlip"("number");
CREATE INDEX "IssueSlip_status_idx" ON "IssueSlip"("status");
CREATE INDEX "IssueSlip_jobcardId_idx" ON "IssueSlip"("jobcardId");
CREATE INDEX "IssueSlip_projectId_idx" ON "IssueSlip"("projectId");
CREATE INDEX "IssueSlip_materialRequirementId_idx" ON "IssueSlip"("materialRequirementId");
CREATE TABLE "new_MrpRun" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "runDate" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "horizonDays" INTEGER NOT NULL DEFAULT 30,
    "includeSalesOrders" BOOLEAN NOT NULL DEFAULT true,
    "includeMinStock" BOOLEAN NOT NULL DEFAULT true,
    "includeForecast" BOOLEAN NOT NULL DEFAULT false,
    "includeOpenPOs" BOOLEAN NOT NULL DEFAULT true,
    "includeRequisitions" BOOLEAN NOT NULL DEFAULT true,
    "includeWip" BOOLEAN NOT NULL DEFAULT true,
    "warehouseIds" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "demandCount" INTEGER NOT NULL DEFAULT 0,
    "lineCount" INTEGER NOT NULL DEFAULT 0,
    "purchaseCount" INTEGER NOT NULL DEFAULT 0,
    "makeCount" INTEGER NOT NULL DEFAULT 0,
    "shortageCount" INTEGER NOT NULL DEFAULT 0,
    "lateCount" INTEGER NOT NULL DEFAULT 0,
    "purchaseValue" DECIMAL NOT NULL DEFAULT 0,
    "notes" TEXT,
    "completedAt" DATETIME,
    "firmedAt" DATETIME,
    "firmedById" INTEGER,
    "cancelledAt" DATETIME,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "projectId" INTEGER,
    CONSTRAINT "MrpRun_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_MrpRun" ("cancelledAt", "completedAt", "createdAt", "createdById", "demandCount", "firmedAt", "firmedById", "horizonDays", "id", "includeForecast", "includeMinStock", "includeOpenPOs", "includeRequisitions", "includeSalesOrders", "includeWip", "lateCount", "lineCount", "makeCount", "notes", "number", "purchaseCount", "purchaseValue", "runDate", "shortageCount", "status", "updatedAt", "warehouseIds") SELECT "cancelledAt", "completedAt", "createdAt", "createdById", "demandCount", "firmedAt", "firmedById", "horizonDays", "id", "includeForecast", "includeMinStock", "includeOpenPOs", "includeRequisitions", "includeSalesOrders", "includeWip", "lateCount", "lineCount", "makeCount", "notes", "number", "purchaseCount", "purchaseValue", "runDate", "shortageCount", "status", "updatedAt", "warehouseIds" FROM "MrpRun";
DROP TABLE "MrpRun";
ALTER TABLE "new_MrpRun" RENAME TO "MrpRun";
CREATE UNIQUE INDEX "MrpRun_number_key" ON "MrpRun"("number");
CREATE INDEX "MrpRun_status_runDate_idx" ON "MrpRun"("status", "runDate");
CREATE INDEX "MrpRun_projectId_idx" ON "MrpRun"("projectId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "StockTransfer_number_key" ON "StockTransfer"("number");

-- CreateIndex
CREATE INDEX "StockTransfer_status_date_idx" ON "StockTransfer"("status", "date");

-- CreateIndex
CREATE INDEX "StockTransfer_fromWarehouseId_idx" ON "StockTransfer"("fromWarehouseId");

-- CreateIndex
CREATE INDEX "StockTransfer_toWarehouseId_idx" ON "StockTransfer"("toWarehouseId");

-- CreateIndex
CREATE INDEX "StockTransfer_projectId_idx" ON "StockTransfer"("projectId");

-- CreateIndex
CREATE INDEX "StockTransfer_jobcardId_idx" ON "StockTransfer"("jobcardId");

-- CreateIndex
CREATE INDEX "StockTransferLine_transferId_idx" ON "StockTransferLine"("transferId");

-- CreateIndex
CREATE INDEX "StockTransferLine_itemId_idx" ON "StockTransferLine"("itemId");

-- CreateIndex
CREATE INDEX "JobcardOperationEntry_operationId_idx" ON "JobcardOperationEntry"("operationId");

-- CreateIndex
CREATE INDEX "JobcardOperationEntry_machineId_idx" ON "JobcardOperationEntry"("machineId");

-- CreateIndex
CREATE INDEX "UserGrant_grant_idx" ON "UserGrant"("grant");

-- CreateIndex
CREATE INDEX "UserGrant_grantedById_idx" ON "UserGrant"("grantedById");

-- CreateIndex
CREATE UNIQUE INDEX "UserGrant_userId_grant_key" ON "UserGrant"("userId", "grant");

-- CreateIndex
CREATE UNIQUE INDEX "MaterialRequirement_number_key" ON "MaterialRequirement"("number");

-- CreateIndex
CREATE INDEX "MaterialRequirement_status_idx" ON "MaterialRequirement"("status");

-- CreateIndex
CREATE INDEX "MaterialRequirement_projectId_idx" ON "MaterialRequirement"("projectId");

-- CreateIndex
CREATE INDEX "MaterialRequirement_jobcardId_idx" ON "MaterialRequirement"("jobcardId");

-- CreateIndex
CREATE INDEX "MaterialRequirement_bomId_idx" ON "MaterialRequirement"("bomId");

-- CreateIndex
CREATE INDEX "MaterialRequirementLine_requirementId_idx" ON "MaterialRequirementLine"("requirementId");

-- CreateIndex
CREATE INDEX "MaterialRequirementLine_itemId_idx" ON "MaterialRequirementLine"("itemId");

-- CreateIndex
CREATE INDEX "MaterialRequirementLine_warehouseId_idx" ON "MaterialRequirementLine"("warehouseId");

-- CreateIndex
CREATE INDEX "MaterialRequirementLine_requisitionLineId_idx" ON "MaterialRequirementLine"("requisitionLineId");

-- CreateIndex
CREATE INDEX "StockReservation_itemId_status_idx" ON "StockReservation"("itemId", "status");

-- CreateIndex
CREATE INDEX "StockReservation_refType_refId_idx" ON "StockReservation"("refType", "refId");

-- CreateIndex
CREATE INDEX "StockReservation_warehouseId_idx" ON "StockReservation"("warehouseId");

-- CreateIndex
CREATE INDEX "StockReservation_projectId_idx" ON "StockReservation"("projectId");

-- CreateIndex
CREATE INDEX "SalesInvoiceLine_dispatchLineId_idx" ON "SalesInvoiceLine"("dispatchLineId");

-- CreateIndex
CREATE INDEX "SalesInvoice_salespersonId_idx" ON "SalesInvoice"("salespersonId");

-- CreateIndex
CREATE INDEX "SalesInvoice_dispatchId_idx" ON "SalesInvoice"("dispatchId");

-- CreateIndex
CREATE INDEX "DispatchLine_salesOrderLineId_idx" ON "DispatchLine"("salesOrderLineId");

-- CreateIndex
CREATE UNIQUE INDEX "VendorBill_activeSupplierInvoiceKey_key" ON "VendorBill"("activeSupplierInvoiceKey");

-- CreateIndex
CREATE INDEX "VendorBill_projectId_idx" ON "VendorBill"("projectId");

-- ── Data fix-ups ──
-- (a) DATETIME normalisation for every rebuilt table. Prisma reads DateTime as ISO-8601 text
-- ('2026-12-24T10:00:00.000+00:00'); a value written by an SQL default (CURRENT_TIMESTAMP gives
-- '2026-12-24 10:00:00') is rewritten to that form. Values that are already ISO, NULL, not text,
-- or not parseable are left alone, so this is a no-op on a database written by the app.
UPDATE "AuditLog" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") WHERE typeof("createdAt") = 'text' AND "createdAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") IS NOT NULL;
UPDATE "JournalEntry" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "Quotation" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "Quotation" SET "validTill" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "validTill") WHERE typeof("validTill") = 'text' AND "validTill" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "validTill") IS NOT NULL;
UPDATE "Quotation" SET "sentAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "sentAt") WHERE typeof("sentAt") = 'text' AND "sentAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "sentAt") IS NOT NULL;
UPDATE "Quotation" SET "customerApprovedOn" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "customerApprovedOn") WHERE typeof("customerApprovedOn") = 'text' AND "customerApprovedOn" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "customerApprovedOn") IS NOT NULL;
UPDATE "Quotation" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") WHERE typeof("createdAt") = 'text' AND "createdAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") IS NOT NULL;
UPDATE "SalesOrder" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "SalesOrder" SET "customerPoDate" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "customerPoDate") WHERE typeof("customerPoDate") = 'text' AND "customerPoDate" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "customerPoDate") IS NOT NULL;
UPDATE "SalesOrder" SET "deliveryDate" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "deliveryDate") WHERE typeof("deliveryDate") = 'text' AND "deliveryDate" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "deliveryDate") IS NOT NULL;
UPDATE "SalesOrder" SET "creditOverrideAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "creditOverrideAt") WHERE typeof("creditOverrideAt") = 'text' AND "creditOverrideAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "creditOverrideAt") IS NOT NULL;
UPDATE "SalesOrder" SET "closedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "closedAt") WHERE typeof("closedAt") = 'text' AND "closedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "closedAt") IS NOT NULL;
UPDATE "PurchaseOrder" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "PurchaseOrder" SET "expectedDate" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "expectedDate") WHERE typeof("expectedDate") = 'text' AND "expectedDate" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "expectedDate") IS NOT NULL;
UPDATE "PurchaseOrder" SET "approvedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "approvedAt") WHERE typeof("approvedAt") = 'text' AND "approvedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "approvedAt") IS NOT NULL;
UPDATE "PurchaseOrder" SET "cancelledAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") WHERE typeof("cancelledAt") = 'text' AND "cancelledAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") IS NOT NULL;
UPDATE "PurchaseOrder" SET "shortClosedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "shortClosedAt") WHERE typeof("shortClosedAt") = 'text' AND "shortClosedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "shortClosedAt") IS NOT NULL;
UPDATE "GRN" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "GRN" SET "supplierDocDate" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "supplierDocDate") WHERE typeof("supplierDocDate") = 'text' AND "supplierDocDate" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "supplierDocDate") IS NOT NULL;
UPDATE "GRN" SET "cancelledAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") WHERE typeof("cancelledAt") = 'text' AND "cancelledAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") IS NOT NULL;
UPDATE "Bom" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") WHERE typeof("createdAt") = 'text' AND "createdAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") IS NOT NULL;
UPDATE "Bom" SET "updatedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "updatedAt") WHERE typeof("updatedAt") = 'text' AND "updatedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "updatedAt") IS NOT NULL;
UPDATE "Bom" SET "submittedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "submittedAt") WHERE typeof("submittedAt") = 'text' AND "submittedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "submittedAt") IS NOT NULL;
UPDATE "Bom" SET "approvedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "approvedAt") WHERE typeof("approvedAt") = 'text' AND "approvedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "approvedAt") IS NOT NULL;
UPDATE "Bom" SET "effectiveFrom" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "effectiveFrom") WHERE typeof("effectiveFrom") = 'text' AND "effectiveFrom" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "effectiveFrom") IS NOT NULL;
UPDATE "Bom" SET "effectiveTo" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "effectiveTo") WHERE typeof("effectiveTo") = 'text' AND "effectiveTo" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "effectiveTo") IS NOT NULL;
UPDATE "Jobcard" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "Jobcard" SET "startDate" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "startDate") WHERE typeof("startDate") = 'text' AND "startDate" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "startDate") IS NOT NULL;
UPDATE "Jobcard" SET "endDate" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "endDate") WHERE typeof("endDate") = 'text' AND "endDate" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "endDate") IS NOT NULL;
UPDATE "Jobcard" SET "completedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "completedAt") WHERE typeof("completedAt") = 'text' AND "completedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "completedAt") IS NOT NULL;
UPDATE "Jobcard" SET "releasedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "releasedAt") WHERE typeof("releasedAt") = 'text' AND "releasedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "releasedAt") IS NOT NULL;
UPDATE "Jobcard" SET "cancelledAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") WHERE typeof("cancelledAt") = 'text' AND "cancelledAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") IS NOT NULL;
UPDATE "Jobcard" SET "scheduleCommittedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "scheduleCommittedAt") WHERE typeof("scheduleCommittedAt") = 'text' AND "scheduleCommittedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "scheduleCommittedAt") IS NOT NULL;
UPDATE "JobcardOperation" SET "startedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "startedAt") WHERE typeof("startedAt") = 'text' AND "startedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "startedAt") IS NOT NULL;
UPDATE "JobcardOperation" SET "completedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "completedAt") WHERE typeof("completedAt") = 'text' AND "completedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "completedAt") IS NOT NULL;
UPDATE "JobcardOperation" SET "plannedStart" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "plannedStart") WHERE typeof("plannedStart") = 'text' AND "plannedStart" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "plannedStart") IS NOT NULL;
UPDATE "JobcardOperation" SET "plannedEnd" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "plannedEnd") WHERE typeof("plannedEnd") = 'text' AND "plannedEnd" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "plannedEnd") IS NOT NULL;
UPDATE "ProductionBatch" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "ProductionBatch" SET "completedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "completedAt") WHERE typeof("completedAt") = 'text' AND "completedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "completedAt") IS NOT NULL;
UPDATE "ProductionBatch" SET "cancelledAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") WHERE typeof("cancelledAt") = 'text' AND "cancelledAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") IS NOT NULL;
UPDATE "QualityCheck" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "QualityCheck" SET "decidedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "decidedAt") WHERE typeof("decidedAt") = 'text' AND "decidedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "decidedAt") IS NOT NULL;
UPDATE "QualityCheck" SET "inspectionStartedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "inspectionStartedAt") WHERE typeof("inspectionStartedAt") = 'text' AND "inspectionStartedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "inspectionStartedAt") IS NOT NULL;
UPDATE "QualityCheck" SET "dispositionPostedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "dispositionPostedAt") WHERE typeof("dispositionPostedAt") = 'text' AND "dispositionPostedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "dispositionPostedAt") IS NOT NULL;
UPDATE "PurchaseRequisition" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "PurchaseRequisition" SET "requiredBy" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "requiredBy") WHERE typeof("requiredBy") = 'text' AND "requiredBy" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "requiredBy") IS NOT NULL;
UPDATE "PurchaseRequisition" SET "approvedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "approvedAt") WHERE typeof("approvedAt") = 'text' AND "approvedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "approvedAt") IS NOT NULL;
UPDATE "PurchaseRequisition" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") WHERE typeof("createdAt") = 'text' AND "createdAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") IS NOT NULL;
UPDATE "PurchaseRequisition" SET "updatedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "updatedAt") WHERE typeof("updatedAt") = 'text' AND "updatedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "updatedAt") IS NOT NULL;
UPDATE "IssueSlip" SET "date" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") WHERE typeof("date") = 'text' AND "date" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "date") IS NOT NULL;
UPDATE "IssueSlip" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") WHERE typeof("createdAt") = 'text' AND "createdAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") IS NOT NULL;
UPDATE "MrpRun" SET "runDate" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "runDate") WHERE typeof("runDate") = 'text' AND "runDate" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "runDate") IS NOT NULL;
UPDATE "MrpRun" SET "completedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "completedAt") WHERE typeof("completedAt") = 'text' AND "completedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "completedAt") IS NOT NULL;
UPDATE "MrpRun" SET "firmedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "firmedAt") WHERE typeof("firmedAt") = 'text' AND "firmedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "firmedAt") IS NOT NULL;
UPDATE "MrpRun" SET "cancelledAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") WHERE typeof("cancelledAt") = 'text' AND "cancelledAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "cancelledAt") IS NOT NULL;
UPDATE "MrpRun" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") WHERE typeof("createdAt") = 'text' AND "createdAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") IS NOT NULL;
UPDATE "MrpRun" SET "updatedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "updatedAt") WHERE typeof("updatedAt") = 'text' AND "updatedAt" NOT LIKE '%T%' AND strftime('%Y-%m-%dT%H:%M:%f+00:00', "updatedAt") IS NOT NULL;

-- (b) Warehouse kinds for the seeded store codes. WH-QC (QC_HOLD) and WH-REJ (REJECTED) are not
-- inserted here: ensureSpecialWarehouse() in src/lib/warehouseKind.ts and the seed create them.
UPDATE "Warehouse" SET "kind" = 'RAW_MATERIAL' WHERE "code" = 'WH-RM' AND "kind" = 'STORE';
UPDATE "Warehouse" SET "kind" = 'FINISHED_GOODS' WHERE "code" = 'WH-FG' AND "kind" = 'STORE';
UPDATE "Warehouse" SET "kind" = 'WIP' WHERE "code" = 'WH-BAY' AND "kind" = 'STORE';
UPDATE "Warehouse" SET "kind" = 'DISPATCH' WHERE "code" = 'WH-DISP' AND "kind" = 'STORE';

-- (c) Indent lines of requisitions already converted to a PO count as fully ordered.
UPDATE "PurchaseRequisitionLine" SET "orderedQty" = "qty"
WHERE "requisitionId" IN (SELECT "id" FROM "PurchaseRequisition" WHERE "status" = 'ORDERED');

-- (d) GRN lines already billed through a posted header-linked vendor bill. DRAFT and CANCELLED
-- bills are excluded: a DRAFT bill claims its quantity when it is posted.
UPDATE "GrnLine" SET "qtyBilled" = "qtyAccepted"
WHERE "grnId" IN (
  SELECT "grnId" FROM "VendorBill"
  WHERE "grnId" IS NOT NULL AND "status" IN ('POSTED', 'PARTIALLY_PAID', 'PAID', 'PARTIALLY_RETURNED', 'RETURNED')
);

-- (e) Quotation.createdAt is new: existing quotations take their document date.
UPDATE "Quotation" SET "createdAt" = "date";
