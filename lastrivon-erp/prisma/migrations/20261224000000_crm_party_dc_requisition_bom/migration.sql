-- CRM (deals, contacts, tasks, activity log; richer leads), extended party master (bank,
-- addresses, GST/PAN/MSME, terms), extended item master, GST Rule 55 delivery challans with
-- returns, purchase requisitions, BOM upgrade (type, revision, per-line size/UOM/make/vendor/
-- rate/scrap), process master per department + workflow stage, and jobcard completion stamp.
-- Generated with prisma migrate diff; data fix-ups are at the end.

-- AlterTable
ALTER TABLE "Attachment" ADD COLUMN "pageCount" INTEGER;

-- CreateTable
CREATE TABLE "Deal" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "partyId" INTEGER,
    "leadId" INTEGER,
    "contactId" INTEGER,
    "stage" TEXT NOT NULL DEFAULT 'NEW_LEAD',
    "dealType" TEXT,
    "value" DECIMAL NOT NULL DEFAULT 0,
    "probability" INTEGER NOT NULL DEFAULT 10,
    "expectedCloseDate" DATETIME,
    "ownerId" INTEGER,
    "source" TEXT,
    "quotationId" INTEGER,
    "competitor" TEXT,
    "lostReason" TEXT,
    "closedAt" DATETIME,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Deal_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Deal_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Deal_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Deal_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Deal_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Contact" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL,
    "designation" TEXT,
    "department" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "altPhone" TEXT,
    "partyId" INTEGER,
    "company" TEXT,
    "city" TEXT,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "ownerId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Contact_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Contact_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CrmTask" (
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
    CONSTRAINT "CrmTask_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CrmTask_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CrmTask_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "Deal" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CrmTask_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CrmTask_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CrmActivity" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "type" TEXT NOT NULL DEFAULT 'CALL',
    "subject" TEXT NOT NULL,
    "notes" TEXT,
    "outcome" TEXT,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leadId" INTEGER,
    "dealId" INTEGER,
    "contactId" INTEGER,
    "partyId" INTEGER,
    "userId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CrmActivity_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CrmActivity_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "Deal" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CrmActivity_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CrmActivity_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CrmActivity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DeliveryChallan" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "partyId" INTEGER NOT NULL,
    "challanType" TEXT NOT NULL DEFAULT 'RETURNABLE',
    "purpose" TEXT NOT NULL DEFAULT 'JOB_WORK',
    "expectedReturnDate" DATETIME,
    "warehouseId" INTEGER,
    "shipToName" TEXT,
    "shipToAddress" TEXT,
    "shipToStateCode" INTEGER,
    "referenceNo" TEXT,
    "referenceDate" DATETIME,
    "transportMode" TEXT,
    "transporterName" TEXT,
    "vehicleNo" TEXT,
    "lrNo" TEXT,
    "ewayBillNo" TEXT,
    "driverName" TEXT,
    "driverPhone" TEXT,
    "salesOrderId" INTEGER,
    "jobcardId" INTEGER,
    "invoiceId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "totalQty" DECIMAL NOT NULL DEFAULT 0,
    "totalValue" DECIMAL NOT NULL DEFAULT 0,
    "notes" TEXT,
    "terms" TEXT,
    "issuedAt" DATETIME,
    "closedAt" DATETIME,
    "cancelledAt" DATETIME,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DeliveryChallan_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeliveryChallan_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DeliveryChallan_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DeliveryChallan_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DeliveryChallan_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "SalesInvoice" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DeliveryChallanLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "challanId" INTEGER NOT NULL,
    "itemId" INTEGER,
    "description" TEXT NOT NULL,
    "hsnCode" TEXT,
    "uom" TEXT,
    "qty" DECIMAL NOT NULL,
    "rate" DECIMAL NOT NULL DEFAULT 0,
    "value" DECIMAL NOT NULL DEFAULT 0,
    "gstRate" DECIMAL NOT NULL DEFAULT 0,
    "returnedQty" DECIMAL NOT NULL DEFAULT 0,
    "remarks" TEXT,
    CONSTRAINT "DeliveryChallanLine_challanId_fkey" FOREIGN KEY ("challanId") REFERENCES "DeliveryChallan" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DeliveryChallanLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DeliveryChallanReturn" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "challanId" INTEGER NOT NULL,
    "date" DATETIME NOT NULL,
    "notes" TEXT,
    "receivedById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DeliveryChallanReturn_challanId_fkey" FOREIGN KEY ("challanId") REFERENCES "DeliveryChallan" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DeliveryChallanReturnLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "returnId" INTEGER NOT NULL,
    "lineId" INTEGER NOT NULL,
    "qty" DECIMAL NOT NULL,
    "condition" TEXT,
    "remarks" TEXT,
    CONSTRAINT "DeliveryChallanReturnLine_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "DeliveryChallanReturn" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DeliveryChallanReturnLine_lineId_fkey" FOREIGN KEY ("lineId") REFERENCES "DeliveryChallanLine" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PurchaseRequisition" (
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
    CONSTRAINT "PurchaseRequisition_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisition_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisition_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisition_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PurchaseRequisitionLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "requisitionId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "qty" DECIMAL NOT NULL,
    "estRate" DECIMAL,
    "vendorId" INTEGER,
    "remarks" TEXT,
    CONSTRAINT "PurchaseRequisitionLine_requisitionId_fkey" FOREIGN KEY ("requisitionId") REFERENCES "PurchaseRequisition" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisitionLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "PurchaseRequisitionLine_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Party" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'CUSTOMER',
    "email" TEXT,
    "phone" TEXT,
    "gstin" TEXT,
    "stateCode" INTEGER,
    "addressLine" TEXT,
    "city" TEXT,
    "pincode" TEXT,
    "msebNo" TEXT,
    "creditLimit" DECIMAL,
    "creditDays" INTEGER,
    "openingBalance" DECIMAL NOT NULL DEFAULT 0,
    "openingBalanceType" TEXT NOT NULL DEFAULT 'DR',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "tallyLedgerName" TEXT,
    "legalName" TEXT,
    "nickName" TEXT,
    "category" TEXT,
    "contactPerson" TEXT,
    "mobile" TEXT,
    "altPhone" TEXT,
    "website" TEXT,
    "gstRegType" TEXT NOT NULL DEFAULT 'REGULAR',
    "panNo" TEXT,
    "tanNo" TEXT,
    "cinNo" TEXT,
    "msmeType" TEXT,
    "udyamNo" TEXT,
    "addressLine2" TEXT,
    "district" TEXT,
    "country" TEXT NOT NULL DEFAULT 'India',
    "shipSameAsBilling" BOOLEAN NOT NULL DEFAULT true,
    "shipName" TEXT,
    "shipAddressLine" TEXT,
    "shipAddressLine2" TEXT,
    "shipCity" TEXT,
    "shipStateCode" INTEGER,
    "shipPincode" TEXT,
    "shipGstin" TEXT,
    "paymentTerms" TEXT,
    "discountPct" DECIMAL,
    "transporterName" TEXT,
    "salespersonId" INTEGER,
    "bankName" TEXT,
    "bankAccountName" TEXT,
    "bankAccountNo" TEXT,
    "bankIfsc" TEXT,
    "bankBranch" TEXT,
    "bankAccountType" TEXT,
    "upiId" TEXT,
    "tdsApplicable" BOOLEAN NOT NULL DEFAULT false,
    "tdsSection" TEXT,
    "tcsApplicable" BOOLEAN NOT NULL DEFAULT false,
    "remarks" TEXT,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Party_salespersonId_fkey" FOREIGN KEY ("salespersonId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Party" ("addressLine", "city", "code", "createdAt", "creditDays", "creditLimit", "email", "gstin", "id", "isActive", "msebNo", "name", "openingBalance", "phone", "pincode", "stateCode", "type") SELECT "addressLine", "city", "code", "createdAt", "creditDays", "creditLimit", "email", "gstin", "id", "isActive", "msebNo", "name", "openingBalance", "phone", "pincode", "stateCode", "type" FROM "Party";
DROP TABLE "Party";
ALTER TABLE "new_Party" RENAME TO "Party";
CREATE UNIQUE INDEX "Party_code_key" ON "Party"("code");
CREATE TABLE "new_Item" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "type" TEXT NOT NULL DEFAULT 'RAW_MATERIAL',
    "categoryId" INTEGER,
    "uomId" INTEGER,
    "hsnCode" TEXT,
    "gstRate" DECIMAL NOT NULL DEFAULT 18,
    "purchaseRate" DECIMAL,
    "saleRate" DECIMAL,
    "minStock" DECIMAL NOT NULL DEFAULT 0,
    "weightKg" DECIMAL,
    "metal" TEXT,
    "shape" TEXT,
    "size" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "partNo" TEXT,
    "drawingNo" TEXT,
    "brand" TEXT,
    "barcode" TEXT,
    "maxStock" DECIMAL,
    "reorderQty" DECIMAL,
    "leadTimeDays" INTEGER,
    "standardCost" DECIMAL,
    "mrp" DECIMAL,
    "altUom" TEXT,
    "altFactor" DECIMAL,
    "rack" TEXT,
    "qcRequired" BOOLEAN NOT NULL DEFAULT false,
    "remarks" TEXT,
    "preferredVendorId" INTEGER,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Item_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ItemCategory" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Item_uomId_fkey" FOREIGN KEY ("uomId") REFERENCES "Uom" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Item_preferredVendorId_fkey" FOREIGN KEY ("preferredVendorId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Item" ("categoryId", "code", "description", "gstRate", "hsnCode", "id", "isActive", "metal", "minStock", "name", "purchaseRate", "saleRate", "shape", "size", "type", "uomId", "weightKg") SELECT "categoryId", "code", "description", "gstRate", "hsnCode", "id", "isActive", "metal", "minStock", "name", "purchaseRate", "saleRate", "shape", "size", "type", "uomId", "weightKg" FROM "Item";
DROP TABLE "Item";
ALTER TABLE "new_Item" RENAME TO "Item";
CREATE UNIQUE INDEX "Item_code_key" ON "Item"("code");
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
    CONSTRAINT "Bom_finishedItemId_fkey" FOREIGN KEY ("finishedItemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_Bom" ("code", "finishedItemId", "id", "name", "notes") SELECT "code", "finishedItemId", "id", "name", "notes" FROM "Bom";
DROP TABLE "Bom";
ALTER TABLE "new_Bom" RENAME TO "Bom";
CREATE UNIQUE INDEX "Bom_code_key" ON "Bom"("code");
CREATE TABLE "new_BomItem" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "bomId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "qty" DECIMAL NOT NULL,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "size" TEXT,
    "uomId" INTEGER,
    "make" TEXT,
    "vendorId" INTEGER,
    "rate" DECIMAL,
    "scrapPct" DECIMAL NOT NULL DEFAULT 0,
    "remarks" TEXT,
    CONSTRAINT "BomItem_bomId_fkey" FOREIGN KEY ("bomId") REFERENCES "Bom" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BomItem_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "BomItem_uomId_fkey" FOREIGN KEY ("uomId") REFERENCES "Uom" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "BomItem_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_BomItem" ("bomId", "id", "itemId", "qty") SELECT "bomId", "id", "itemId", "qty" FROM "BomItem";
DROP TABLE "BomItem";
ALTER TABLE "new_BomItem" RENAME TO "BomItem";
CREATE INDEX "BomItem_bomId_idx" ON "BomItem"("bomId");
CREATE INDEX "BomItem_itemId_idx" ON "BomItem"("itemId");
CREATE INDEX "BomItem_vendorId_idx" ON "BomItem"("vendorId");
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
    CONSTRAINT "Jobcard_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "JobworkTransaction" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_inwardMovementId_fkey" FOREIGN KEY ("inwardMovementId") REFERENCES "CustomerMaterialMovement" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_completedById_fkey" FOREIGN KEY ("completedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_assignedOperatorId_fkey" FOREIGN KEY ("assignedOperatorId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_projectEngineerId_fkey" FOREIGN KEY ("projectEngineerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Jobcard" ("assemblyNumber", "assignedOperatorId", "checklist", "date", "drawingNumber", "endDate", "id", "inwardMovementId", "itemDescription", "itemId", "lotBatchNo", "number", "partyId", "priority", "projectEngineerId", "projectNumber", "qtyOrdered", "qtyProduced", "qtyRejected", "remarks", "startDate", "status", "transactionId", "workStatus") SELECT "assemblyNumber", "assignedOperatorId", "checklist", "date", "drawingNumber", "endDate", "id", "inwardMovementId", "itemDescription", "itemId", "lotBatchNo", "number", "partyId", "priority", "projectEngineerId", "projectNumber", "qtyOrdered", "qtyProduced", "qtyRejected", "remarks", "startDate", "status", "transactionId", "workStatus" FROM "Jobcard";
DROP TABLE "Jobcard";
ALTER TABLE "new_Jobcard" RENAME TO "Jobcard";
CREATE UNIQUE INDEX "Jobcard_number_key" ON "Jobcard"("number");
CREATE INDEX "Jobcard_projectEngineerId_idx" ON "Jobcard"("projectEngineerId");
CREATE INDEX "Jobcard_assignedOperatorId_idx" ON "Jobcard"("assignedOperatorId");
CREATE INDEX "Jobcard_transactionId_idx" ON "Jobcard"("transactionId");
CREATE INDEX "Jobcard_inwardMovementId_idx" ON "Jobcard"("inwardMovementId");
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
    CONSTRAINT "JobcardOperation_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_processId_fkey" FOREIGN KEY ("processId") REFERENCES "Process" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_JobcardOperation" ("actualHours", "assignedTo", "completedAt", "departmentId", "estimatedHours", "id", "instructions", "jobcardId", "machineName", "notes", "processName", "sequence", "startedAt", "status") SELECT "actualHours", "assignedTo", "completedAt", "departmentId", "estimatedHours", "id", "instructions", "jobcardId", "machineName", "notes", "processName", "sequence", "startedAt", "status" FROM "JobcardOperation";
DROP TABLE "JobcardOperation";
ALTER TABLE "new_JobcardOperation" RENAME TO "JobcardOperation";
CREATE INDEX "JobcardOperation_jobcardId_idx" ON "JobcardOperation"("jobcardId");
CREATE INDEX "JobcardOperation_departmentId_idx" ON "JobcardOperation"("departmentId");
CREATE INDEX "JobcardOperation_processId_idx" ON "JobcardOperation"("processId");
CREATE TABLE "new_Lead" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL,
    "company" TEXT,
    "designation" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "altPhone" TEXT,
    "website" TEXT,
    "industry" TEXT,
    "source" TEXT,
    "status" TEXT NOT NULL DEFAULT 'NOT_CONTACTED',
    "rating" TEXT,
    "value" DECIMAL,
    "requirement" TEXT,
    "address" TEXT,
    "city" TEXT,
    "stateCode" INTEGER,
    "ownerId" INTEGER,
    "nextFollowUpAt" DATETIME,
    "lastContactedAt" DATETIME,
    "lostReason" TEXT,
    "convertedAt" DATETIME,
    "partyId" INTEGER,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Lead_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Lead_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Lead" ("company", "createdAt", "email", "id", "name", "notes", "phone", "source", "status", "value") SELECT "company", "createdAt", "email", "id", "name", "notes", "phone", "source", "status", "value" FROM "Lead";
DROP TABLE "Lead";
ALTER TABLE "new_Lead" RENAME TO "Lead";
CREATE INDEX "Lead_status_idx" ON "Lead"("status");
CREATE INDEX "Lead_ownerId_idx" ON "Lead"("ownerId");
CREATE INDEX "Lead_partyId_idx" ON "Lead"("partyId");
CREATE TABLE "new_Process" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "departmentId" INTEGER,
    "stage" TEXT,
    "requiresApproval" BOOLEAN NOT NULL DEFAULT false,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "standardHours" DECIMAL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Process_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Process" ("code", "description", "id", "name") SELECT "code", "description", "id", "name" FROM "Process";
DROP TABLE "Process";
ALTER TABLE "new_Process" RENAME TO "Process";
CREATE UNIQUE INDEX "Process_code_key" ON "Process"("code");
CREATE INDEX "Process_departmentId_idx" ON "Process"("departmentId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "Deal_number_key" ON "Deal"("number");

-- CreateIndex
CREATE INDEX "Deal_stage_idx" ON "Deal"("stage");

-- CreateIndex
CREATE INDEX "Deal_ownerId_idx" ON "Deal"("ownerId");

-- CreateIndex
CREATE INDEX "Deal_partyId_idx" ON "Deal"("partyId");

-- CreateIndex
CREATE INDEX "Deal_leadId_idx" ON "Deal"("leadId");

-- CreateIndex
CREATE INDEX "Deal_quotationId_idx" ON "Deal"("quotationId");

-- CreateIndex
CREATE INDEX "Contact_partyId_idx" ON "Contact"("partyId");

-- CreateIndex
CREATE INDEX "Contact_ownerId_idx" ON "Contact"("ownerId");

-- CreateIndex
CREATE INDEX "CrmTask_status_dueDate_idx" ON "CrmTask"("status", "dueDate");

-- CreateIndex
CREATE INDEX "CrmTask_assignedToId_idx" ON "CrmTask"("assignedToId");

-- CreateIndex
CREATE INDEX "CrmTask_leadId_idx" ON "CrmTask"("leadId");

-- CreateIndex
CREATE INDEX "CrmTask_dealId_idx" ON "CrmTask"("dealId");

-- CreateIndex
CREATE INDEX "CrmActivity_leadId_idx" ON "CrmActivity"("leadId");

-- CreateIndex
CREATE INDEX "CrmActivity_dealId_idx" ON "CrmActivity"("dealId");

-- CreateIndex
CREATE INDEX "CrmActivity_contactId_idx" ON "CrmActivity"("contactId");

-- CreateIndex
CREATE INDEX "CrmActivity_partyId_idx" ON "CrmActivity"("partyId");

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryChallan_number_key" ON "DeliveryChallan"("number");

-- CreateIndex
CREATE INDEX "DeliveryChallan_partyId_idx" ON "DeliveryChallan"("partyId");

-- CreateIndex
CREATE INDEX "DeliveryChallan_status_idx" ON "DeliveryChallan"("status");

-- CreateIndex
CREATE INDEX "DeliveryChallan_warehouseId_idx" ON "DeliveryChallan"("warehouseId");

-- CreateIndex
CREATE INDEX "DeliveryChallan_salesOrderId_idx" ON "DeliveryChallan"("salesOrderId");

-- CreateIndex
CREATE INDEX "DeliveryChallan_jobcardId_idx" ON "DeliveryChallan"("jobcardId");

-- CreateIndex
CREATE INDEX "DeliveryChallan_invoiceId_idx" ON "DeliveryChallan"("invoiceId");

-- CreateIndex
CREATE INDEX "DeliveryChallanLine_challanId_idx" ON "DeliveryChallanLine"("challanId");

-- CreateIndex
CREATE INDEX "DeliveryChallanLine_itemId_idx" ON "DeliveryChallanLine"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryChallanReturn_number_key" ON "DeliveryChallanReturn"("number");

-- CreateIndex
CREATE INDEX "DeliveryChallanReturn_challanId_idx" ON "DeliveryChallanReturn"("challanId");

-- CreateIndex
CREATE INDEX "DeliveryChallanReturnLine_returnId_idx" ON "DeliveryChallanReturnLine"("returnId");

-- CreateIndex
CREATE INDEX "DeliveryChallanReturnLine_lineId_idx" ON "DeliveryChallanReturnLine"("lineId");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseRequisition_number_key" ON "PurchaseRequisition"("number");

-- CreateIndex
CREATE INDEX "PurchaseRequisition_status_idx" ON "PurchaseRequisition"("status");

-- CreateIndex
CREATE INDEX "PurchaseRequisition_departmentId_idx" ON "PurchaseRequisition"("departmentId");

-- CreateIndex
CREATE INDEX "PurchaseRequisition_purchaseOrderId_idx" ON "PurchaseRequisition"("purchaseOrderId");

-- CreateIndex
CREATE INDEX "PurchaseRequisitionLine_requisitionId_idx" ON "PurchaseRequisitionLine"("requisitionId");

-- CreateIndex
CREATE INDEX "PurchaseRequisitionLine_itemId_idx" ON "PurchaseRequisitionLine"("itemId");


-- ── Data fix-ups ──
-- Lead statuses moved from a pipeline (now on Deal) to qualification statuses.
UPDATE "Lead" SET "status" = 'NOT_CONTACTED' WHERE "status" = 'NEW';
UPDATE "Lead" SET "status" = 'QUALIFIED' WHERE "status" = 'PROPOSAL';
UPDATE "Lead" SET "status" = 'CONVERTED', "convertedAt" = COALESCE("convertedAt", strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')) WHERE "status" = 'WON';
-- Parties without a GSTIN are unregistered for GST (GSTIN is mandatory for REGULAR).
UPDATE "Party" SET "gstRegType" = 'UNREGISTERED' WHERE "gstin" IS NULL OR TRIM("gstin") = '';
-- New timestamp columns on existing rows got SQLite's CURRENT_TIMESTAMP ("YYYY-MM-DD HH:MM:SS",
-- UTC); rewrite them in the ISO form Prisma writes so every row parses the same way.
UPDATE "Party" SET "updatedAt" = "createdAt";
UPDATE "Item" SET "updatedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "updatedAt") WHERE "updatedAt" NOT LIKE '%T%';
UPDATE "Bom" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") WHERE "createdAt" NOT LIKE '%T%';
UPDATE "Bom" SET "updatedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "updatedAt") WHERE "updatedAt" NOT LIKE '%T%';
UPDATE "Lead" SET "updatedAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "updatedAt") WHERE "updatedAt" NOT LIKE '%T%';
UPDATE "Process" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") WHERE "createdAt" NOT LIKE '%T%';
