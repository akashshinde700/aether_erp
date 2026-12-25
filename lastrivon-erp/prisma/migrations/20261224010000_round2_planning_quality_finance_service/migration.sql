-- Round 2: planning, quality, finance and service.
-- MRP runs (forecasts, demands, planned purchase/make lines); RFQs with supplier quotes,
-- quote comparison and item-vendor price history; lot / serial traceability (lots, serials,
-- lot movements, genealogy); quality templates with parameters, measurements and NCRs;
-- work centres, item routings, shifts, holidays, machine downtime and machine logs (OEE);
-- proforma invoices; e-way bills with vehicle updates; party advances with adjustments and
-- refunds; TDS sections, deductions, challans and TDS receivable; service contracts (AMC),
-- service calls, visits and spare parts; projects with phases, tasks, members and timesheets.
-- Existing tables only gain nullable or defaulted columns: Item (lotTracked, serialTracked,
-- shelfLifeDays), SalesInvoice / VendorBill (tdsAmount), Jobcard / Expense (projectId),
-- JobcardOperation (workCenterId, routingOperationId, plannedStart, plannedEnd),
-- QualityCheck (templateId, sampleSize, inspected/accepted/rejectedQty, inspectorId) and
-- Machine (workCenterId). Tables that gain a foreign key (Jobcard, JobcardOperation,
-- QualityCheck, Expense, Machine) are rebuilt by Prisma (RedefineTables) and every existing
-- row is copied unchanged. Item, SalesInvoice and VendorBill gain only plain columns, so they
-- use ALTER TABLE ADD COLUMN instead of Prisma's rebuild. A rebuild copies every current
-- column by name, so it fails when an older migration that adds one of those columns runs
-- after this one (tests/migration-sqlite.test.ts replays the return-lineage migration last).
-- Generated with prisma migrate diff; data fix-ups are at the end.

-- AlterTable
ALTER TABLE "Item" ADD COLUMN "lotTracked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Item" ADD COLUMN "serialTracked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Item" ADD COLUMN "shelfLifeDays" INTEGER;
ALTER TABLE "SalesInvoice" ADD COLUMN "tdsAmount" DECIMAL NOT NULL DEFAULT 0;
ALTER TABLE "VendorBill" ADD COLUMN "tdsAmount" DECIMAL NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "WorkCenter" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "departmentId" INTEGER,
    "kind" TEXT NOT NULL DEFAULT 'MACHINE',
    "capacityHoursPerDay" DECIMAL NOT NULL DEFAULT 8,
    "efficiencyPct" DECIMAL NOT NULL DEFAULT 100,
    "costPerHour" DECIMAL NOT NULL DEFAULT 0,
    "parallelStations" INTEGER NOT NULL DEFAULT 1,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "remarks" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkCenter_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "RoutingOperation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "itemId" INTEGER NOT NULL,
    "bomId" INTEGER,
    "sequence" INTEGER NOT NULL DEFAULT 10,
    "operationName" TEXT NOT NULL,
    "workCenterId" INTEGER,
    "processId" INTEGER,
    "setupMinutes" DECIMAL NOT NULL DEFAULT 0,
    "runMinutesPerUnit" DECIMAL NOT NULL DEFAULT 0,
    "queueMinutes" DECIMAL NOT NULL DEFAULT 0,
    "moveMinutes" DECIMAL NOT NULL DEFAULT 0,
    "isOutsourced" BOOLEAN NOT NULL DEFAULT false,
    "vendorId" INTEGER,
    "outsourceRate" DECIMAL,
    "inspectionRequired" BOOLEAN NOT NULL DEFAULT false,
    "instructions" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RoutingOperation_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "RoutingOperation_bomId_fkey" FOREIGN KEY ("bomId") REFERENCES "Bom" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RoutingOperation_workCenterId_fkey" FOREIGN KEY ("workCenterId") REFERENCES "WorkCenter" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "RoutingOperation_processId_fkey" FOREIGN KEY ("processId") REFERENCES "Process" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "RoutingOperation_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Shift" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,
    "breakMinutes" INTEGER NOT NULL DEFAULT 0,
    "daysMask" TEXT NOT NULL DEFAULT '1111110',
    "workCenterId" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Shift_workCenterId_fkey" FOREIGN KEY ("workCenterId") REFERENCES "WorkCenter" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Holiday" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "date" DATETIME NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "MachineDowntime" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "machineId" INTEGER,
    "workCenterId" INTEGER,
    "startAt" DATETIME NOT NULL,
    "endAt" DATETIME,
    "minutes" INTEGER,
    "category" TEXT NOT NULL DEFAULT 'BREAKDOWN',
    "isPlanned" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "actionTaken" TEXT,
    "reportedById" INTEGER,
    "closedById" INTEGER,
    "jobcardId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MachineDowntime_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MachineDowntime_workCenterId_fkey" FOREIGN KEY ("workCenterId") REFERENCES "WorkCenter" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MachineDowntime_reportedById_fkey" FOREIGN KEY ("reportedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MachineDowntime_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MachineLog" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "date" DATETIME NOT NULL,
    "shiftId" INTEGER,
    "machineId" INTEGER,
    "workCenterId" INTEGER,
    "jobcardId" INTEGER,
    "operationId" INTEGER,
    "operatorId" INTEGER,
    "plannedMinutes" INTEGER NOT NULL DEFAULT 0,
    "runMinutes" INTEGER NOT NULL DEFAULT 0,
    "idealCycleSeconds" DECIMAL NOT NULL DEFAULT 0,
    "totalQty" DECIMAL NOT NULL DEFAULT 0,
    "goodQty" DECIMAL NOT NULL DEFAULT 0,
    "rejectQty" DECIMAL NOT NULL DEFAULT 0,
    "remarks" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MachineLog_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "Shift" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MachineLog_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MachineLog_workCenterId_fkey" FOREIGN KEY ("workCenterId") REFERENCES "WorkCenter" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MachineLog_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MachineLog_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "JobcardOperation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MachineLog_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "QualityTemplate" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "stage" TEXT NOT NULL DEFAULT 'INCOMING',
    "itemId" INTEGER,
    "categoryId" INTEGER,
    "processId" INTEGER,
    "samplingMethod" TEXT NOT NULL DEFAULT 'FIXED',
    "sampleSize" INTEGER,
    "samplePercent" DECIMAL,
    "aqlLevel" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "instructions" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "QualityTemplate_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityTemplate_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ItemCategory" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityTemplate_processId_fkey" FOREIGN KEY ("processId") REFERENCES "Process" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "QualityParameter" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "templateId" INTEGER NOT NULL,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'NUMERIC',
    "unit" TEXT,
    "nominal" DECIMAL,
    "minValue" DECIMAL,
    "maxValue" DECIMAL,
    "expectedText" TEXT,
    "method" TEXT,
    "instrument" TEXT,
    "isCritical" BOOLEAN NOT NULL DEFAULT false,
    "isRequired" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "QualityParameter_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "QualityTemplate" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "QualityMeasurement" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "checkId" INTEGER NOT NULL,
    "parameterId" INTEGER NOT NULL,
    "sampleNo" INTEGER NOT NULL DEFAULT 1,
    "numericValue" DECIMAL,
    "passFail" BOOLEAN,
    "textValue" TEXT,
    "minValue" DECIMAL,
    "maxValue" DECIMAL,
    "result" TEXT NOT NULL,
    "remarks" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "QualityMeasurement_checkId_fkey" FOREIGN KEY ("checkId") REFERENCES "QualityCheck" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "QualityMeasurement_parameterId_fkey" FOREIGN KEY ("parameterId") REFERENCES "QualityParameter" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "QualityNcr" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "source" TEXT,
    "checkId" INTEGER,
    "itemId" INTEGER,
    "partyId" INTEGER,
    "lotId" INTEGER,
    "jobcardId" INTEGER,
    "description" TEXT NOT NULL,
    "defectType" TEXT,
    "qty" DECIMAL NOT NULL DEFAULT 0,
    "disposition" TEXT,
    "rootCause" TEXT,
    "correctiveAction" TEXT,
    "preventiveAction" TEXT,
    "costImpact" DECIMAL,
    "ownerId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "closedAt" DATETIME,
    "closedById" INTEGER,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "QualityNcr_checkId_fkey" FOREIGN KEY ("checkId") REFERENCES "QualityCheck" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityNcr_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityNcr_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityNcr_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "InventoryLot" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityNcr_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityNcr_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "InventoryLot" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "lotNo" TEXT NOT NULL,
    "itemId" INTEGER NOT NULL,
    "warehouseId" INTEGER,
    "supplierLotNo" TEXT,
    "mfgDate" DATETIME,
    "expiryDate" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'RELEASED',
    "holdReason" TEXT,
    "qtyReceived" DECIMAL NOT NULL DEFAULT 0,
    "qtyAvailable" DECIMAL NOT NULL DEFAULT 0,
    "unitCost" DECIMAL,
    "sourceType" TEXT NOT NULL,
    "sourceId" INTEGER,
    "sourceNo" TEXT,
    "grnLineId" INTEGER,
    "productionBatchId" INTEGER,
    "qualityCheckId" INTEGER,
    "partyId" INTEGER,
    "remarks" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InventoryLot_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "InventoryLot_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "InventoryLot_grnLineId_fkey" FOREIGN KEY ("grnLineId") REFERENCES "GrnLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "InventoryLot_productionBatchId_fkey" FOREIGN KEY ("productionBatchId") REFERENCES "ProductionBatch" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "InventoryLot_qualityCheckId_fkey" FOREIGN KEY ("qualityCheckId") REFERENCES "QualityCheck" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "InventoryLot_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SerialNumber" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serialNo" TEXT NOT NULL,
    "itemId" INTEGER NOT NULL,
    "lotId" INTEGER,
    "warehouseId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'IN_STOCK',
    "partyId" INTEGER,
    "dispatchedAt" DATETIME,
    "warrantyUntil" DATETIME,
    "sourceType" TEXT NOT NULL,
    "sourceId" INTEGER,
    "sourceNo" TEXT,
    "remarks" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SerialNumber_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SerialNumber_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "InventoryLot" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SerialNumber_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SerialNumber_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "LotMovement" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "itemId" INTEGER NOT NULL,
    "lotId" INTEGER,
    "serialId" INTEGER,
    "warehouseId" INTEGER,
    "date" DATETIME NOT NULL,
    "refType" TEXT NOT NULL,
    "refId" INTEGER,
    "refNo" TEXT,
    "qtyIn" DECIMAL NOT NULL DEFAULT 0,
    "qtyOut" DECIMAL NOT NULL DEFAULT 0,
    "remarks" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LotMovement_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LotMovement_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "InventoryLot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "LotMovement_serialId_fkey" FOREIGN KEY ("serialId") REFERENCES "SerialNumber" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "LotMovement_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "LotGenealogy" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "parentLotId" INTEGER NOT NULL,
    "childLotId" INTEGER NOT NULL,
    "qty" DECIMAL NOT NULL,
    "productionBatchId" INTEGER,
    "jobcardId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LotGenealogy_parentLotId_fkey" FOREIGN KEY ("parentLotId") REFERENCES "InventoryLot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "LotGenealogy_childLotId_fkey" FOREIGN KEY ("childLotId") REFERENCES "InventoryLot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "LotGenealogy_productionBatchId_fkey" FOREIGN KEY ("productionBatchId") REFERENCES "ProductionBatch" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "LotGenealogy_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Rfq" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "dueDate" DATETIME,
    "requisitionId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "terms" TEXT,
    "notes" TEXT,
    "sentAt" DATETIME,
    "awardedAt" DATETIME,
    "awardedById" INTEGER,
    "awardReason" TEXT,
    "closedAt" DATETIME,
    "cancelReason" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Rfq_requisitionId_fkey" FOREIGN KEY ("requisitionId") REFERENCES "PurchaseRequisition" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "RfqLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "rfqId" INTEGER NOT NULL,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "itemId" INTEGER,
    "description" TEXT NOT NULL,
    "qty" DECIMAL NOT NULL,
    "uom" TEXT,
    "requiredBy" DATETIME,
    "specs" TEXT,
    "requisitionLineId" INTEGER,
    CONSTRAINT "RfqLine_rfqId_fkey" FOREIGN KEY ("rfqId") REFERENCES "Rfq" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RfqLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "RfqLine_requisitionLineId_fkey" FOREIGN KEY ("requisitionLineId") REFERENCES "PurchaseRequisitionLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "RfqSupplier" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "rfqId" INTEGER NOT NULL,
    "partyId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'INVITED',
    "contactEmail" TEXT,
    "sentAt" DATETIME,
    "respondedAt" DATETIME,
    "declineReason" TEXT,
    "purchaseOrderId" INTEGER,
    CONSTRAINT "RfqSupplier_rfqId_fkey" FOREIGN KEY ("rfqId") REFERENCES "Rfq" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RfqSupplier_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "RfqSupplier_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SupplierQuote" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "rfqId" INTEGER NOT NULL,
    "partyId" INTEGER NOT NULL,
    "quoteRef" TEXT,
    "quoteDate" DATETIME NOT NULL,
    "validUntil" DATETIME,
    "deliveryDays" INTEGER,
    "freight" DECIMAL NOT NULL DEFAULT 0,
    "otherCharges" DECIMAL NOT NULL DEFAULT 0,
    "subtotal" DECIMAL NOT NULL DEFAULT 0,
    "taxAmount" DECIMAL NOT NULL DEFAULT 0,
    "landedTotal" DECIMAL NOT NULL DEFAULT 0,
    "paymentTerms" TEXT,
    "deliveryTerms" TEXT,
    "warranty" TEXT,
    "status" TEXT NOT NULL DEFAULT 'RECEIVED',
    "rejectionReason" TEXT,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SupplierQuote_rfqId_fkey" FOREIGN KEY ("rfqId") REFERENCES "Rfq" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SupplierQuote_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SupplierQuoteLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "quoteId" INTEGER NOT NULL,
    "rfqLineId" INTEGER NOT NULL,
    "qty" DECIMAL,
    "rate" DECIMAL NOT NULL,
    "discountPct" DECIMAL NOT NULL DEFAULT 0,
    "gstRate" DECIMAL NOT NULL DEFAULT 18,
    "amount" DECIMAL NOT NULL DEFAULT 0,
    "make" TEXT,
    "leadTimeDays" INTEGER,
    "moq" DECIMAL,
    "remarks" TEXT,
    "awarded" BOOLEAN NOT NULL DEFAULT false,
    "awardedQty" DECIMAL,
    "awardReason" TEXT,
    CONSTRAINT "SupplierQuoteLine_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "SupplierQuote" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SupplierQuoteLine_rfqLineId_fkey" FOREIGN KEY ("rfqLineId") REFERENCES "RfqLine" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ItemVendor" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "itemId" INTEGER NOT NULL,
    "partyId" INTEGER NOT NULL,
    "vendorItemCode" TEXT,
    "lastRate" DECIMAL,
    "lastQuotedAt" DATETIME,
    "lastSource" TEXT,
    "lastRefNo" TEXT,
    "leadTimeDays" INTEGER,
    "moq" DECIMAL,
    "isPreferred" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "validUntil" DATETIME,
    "notes" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ItemVendor_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ItemVendor_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MrpForecast" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "itemId" INTEGER NOT NULL,
    "forecastDate" DATETIME NOT NULL,
    "qty" DECIMAL NOT NULL,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MrpForecast_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MrpRun" (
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
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "MrpDemand" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "runId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "qty" DECIMAL NOT NULL,
    "requiredDate" DATETIME NOT NULL,
    "source" TEXT NOT NULL,
    "sourceRef" TEXT,
    "salesOrderId" INTEGER,
    "salesOrderLineId" INTEGER,
    "remarks" TEXT,
    CONSTRAINT "MrpDemand_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MrpRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "MrpDemand_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "MrpDemand_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MrpDemand_salesOrderLineId_fkey" FOREIGN KEY ("salesOrderLineId") REFERENCES "SalesOrderLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MrpLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "runId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "level" INTEGER NOT NULL DEFAULT 0,
    "action" TEXT NOT NULL,
    "grossRequirement" DECIMAL NOT NULL DEFAULT 0,
    "onHand" DECIMAL NOT NULL DEFAULT 0,
    "scheduledReceipts" DECIMAL NOT NULL DEFAULT 0,
    "poQty" DECIMAL NOT NULL DEFAULT 0,
    "requisitionQty" DECIMAL NOT NULL DEFAULT 0,
    "wipQty" DECIMAL NOT NULL DEFAULT 0,
    "safetyStock" DECIMAL NOT NULL DEFAULT 0,
    "netRequirement" DECIMAL NOT NULL DEFAULT 0,
    "plannedQty" DECIMAL NOT NULL DEFAULT 0,
    "rate" DECIMAL,
    "requiredDate" DATETIME NOT NULL,
    "orderDate" DATETIME,
    "leadTimeDays" INTEGER NOT NULL DEFAULT 0,
    "isLate" BOOLEAN NOT NULL DEFAULT false,
    "vendorId" INTEGER,
    "bomId" INTEGER,
    "pegging" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "ignoreReason" TEXT,
    "requisitionId" INTEGER,
    "purchaseOrderId" INTEGER,
    "jobcardId" INTEGER,
    "productionBatchId" INTEGER,
    "remarks" TEXT,
    CONSTRAINT "MrpLine_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MrpRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "MrpLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "MrpLine_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MrpLine_bomId_fkey" FOREIGN KEY ("bomId") REFERENCES "Bom" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MrpLine_requisitionId_fkey" FOREIGN KEY ("requisitionId") REFERENCES "PurchaseRequisition" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MrpLine_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MrpLine_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MrpLine_productionBatchId_fkey" FOREIGN KEY ("productionBatchId") REFERENCES "ProductionBatch" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProformaInvoice" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "validUntil" DATETIME,
    "partyId" INTEGER NOT NULL,
    "quotationId" INTEGER,
    "salesOrderId" INTEGER,
    "dealId" INTEGER,
    "customerRef" TEXT,
    "placeOfSupplyStateCode" INTEGER,
    "interState" BOOLEAN NOT NULL DEFAULT false,
    "subtotal" DECIMAL NOT NULL DEFAULT 0,
    "discountTotal" DECIMAL NOT NULL DEFAULT 0,
    "cgstTotal" DECIMAL NOT NULL DEFAULT 0,
    "sgstTotal" DECIMAL NOT NULL DEFAULT 0,
    "igstTotal" DECIMAL NOT NULL DEFAULT 0,
    "roundOff" DECIMAL NOT NULL DEFAULT 0,
    "total" DECIMAL NOT NULL DEFAULT 0,
    "advanceRequestedPct" DECIMAL,
    "advanceRequestedAmount" DECIMAL,
    "paymentInstructions" TEXT,
    "terms" TEXT,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "invoiceId" INTEGER,
    "sentAt" DATETIME,
    "acceptedAt" DATETIME,
    "convertedAt" DATETIME,
    "cancelledAt" DATETIME,
    "cancelReason" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProformaInvoice_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ProformaInvoice_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProformaInvoice_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProformaInvoice_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "Deal" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProformaInvoice_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "SalesInvoice" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProformaInvoiceLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "proformaId" INTEGER NOT NULL,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "itemId" INTEGER,
    "description" TEXT NOT NULL,
    "hsnCode" TEXT,
    "qty" DECIMAL NOT NULL,
    "uom" TEXT,
    "rate" DECIMAL NOT NULL,
    "discountPct" DECIMAL NOT NULL DEFAULT 0,
    "taxableValue" DECIMAL NOT NULL DEFAULT 0,
    "gstRate" DECIMAL NOT NULL DEFAULT 18,
    "cgst" DECIMAL NOT NULL DEFAULT 0,
    "sgst" DECIMAL NOT NULL DEFAULT 0,
    "igst" DECIMAL NOT NULL DEFAULT 0,
    "lineTotal" DECIMAL NOT NULL DEFAULT 0,
    CONSTRAINT "ProformaInvoiceLine_proformaId_fkey" FOREIGN KEY ("proformaId") REFERENCES "ProformaInvoice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProformaInvoiceLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EwayBill" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "refType" TEXT NOT NULL,
    "refId" INTEGER,
    "refNo" TEXT,
    "docType" TEXT NOT NULL DEFAULT 'INV',
    "docNo" TEXT NOT NULL,
    "docDate" DATETIME NOT NULL,
    "supplyType" TEXT NOT NULL DEFAULT 'OUTWARD',
    "subSupplyType" TEXT NOT NULL DEFAULT 'SUPPLY',
    "subSupplyDesc" TEXT,
    "transactionType" TEXT NOT NULL DEFAULT 'REGULAR',
    "fromGstin" TEXT,
    "fromName" TEXT NOT NULL,
    "fromAddress1" TEXT,
    "fromAddress2" TEXT,
    "fromPlace" TEXT,
    "fromPincode" TEXT,
    "fromStateCode" INTEGER,
    "actFromStateCode" INTEGER,
    "toGstin" TEXT,
    "toName" TEXT NOT NULL,
    "toAddress1" TEXT,
    "toAddress2" TEXT,
    "toPlace" TEXT,
    "toPincode" TEXT,
    "toStateCode" INTEGER,
    "actToStateCode" INTEGER,
    "partyId" INTEGER,
    "taxableValue" DECIMAL NOT NULL DEFAULT 0,
    "cgst" DECIMAL NOT NULL DEFAULT 0,
    "sgst" DECIMAL NOT NULL DEFAULT 0,
    "igst" DECIMAL NOT NULL DEFAULT 0,
    "cess" DECIMAL NOT NULL DEFAULT 0,
    "otherValue" DECIMAL NOT NULL DEFAULT 0,
    "totalValue" DECIMAL NOT NULL DEFAULT 0,
    "mainHsn" TEXT,
    "transMode" TEXT,
    "vehicleNo" TEXT,
    "vehicleType" TEXT NOT NULL DEFAULT 'REGULAR',
    "transporterId" TEXT,
    "transporterName" TEXT,
    "transDocNo" TEXT,
    "transDocDate" DATETIME,
    "distanceKm" INTEGER,
    "ewbNo" TEXT,
    "ewbDate" DATETIME,
    "validUntil" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "cancelReason" TEXT,
    "cancelRemarks" TEXT,
    "cancelledAt" DATETIME,
    "extensionCount" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EwayBill_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EwayBillItem" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ewbId" INTEGER NOT NULL,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "itemId" INTEGER,
    "productName" TEXT NOT NULL,
    "description" TEXT,
    "hsnCode" TEXT,
    "qty" DECIMAL NOT NULL DEFAULT 0,
    "uom" TEXT,
    "taxableValue" DECIMAL NOT NULL DEFAULT 0,
    "cgstRate" DECIMAL NOT NULL DEFAULT 0,
    "sgstRate" DECIMAL NOT NULL DEFAULT 0,
    "igstRate" DECIMAL NOT NULL DEFAULT 0,
    "cessRate" DECIMAL NOT NULL DEFAULT 0,
    CONSTRAINT "EwayBillItem_ewbId_fkey" FOREIGN KEY ("ewbId") REFERENCES "EwayBill" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EwayBillItem_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EwayBillVehicleUpdate" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ewbId" INTEGER NOT NULL,
    "date" DATETIME NOT NULL,
    "vehicleNo" TEXT NOT NULL,
    "transMode" TEXT,
    "fromPlace" TEXT,
    "fromStateCode" INTEGER,
    "reason" TEXT NOT NULL DEFAULT 'FIRST_TIME',
    "remarks" TEXT,
    "transDocNo" TEXT,
    "transDocDate" DATETIME,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EwayBillVehicleUpdate_ewbId_fkey" FOREIGN KEY ("ewbId") REFERENCES "EwayBill" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PartyAdvance" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "partyId" INTEGER NOT NULL,
    "direction" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'BANK',
    "accountCode" TEXT NOT NULL,
    "reference" TEXT,
    "amount" DECIMAL NOT NULL,
    "adjustedAmount" DECIMAL NOT NULL DEFAULT 0,
    "refundedAmount" DECIMAL NOT NULL DEFAULT 0,
    "tdsAmount" DECIMAL NOT NULL DEFAULT 0,
    "salesOrderId" INTEGER,
    "purchaseOrderId" INTEGER,
    "proformaInvoiceId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "journalEntryId" INTEGER,
    "paymentId" INTEGER,
    "cancelledAt" DATETIME,
    "cancelReason" TEXT,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PartyAdvance_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "PartyAdvance_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PartyAdvance_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PartyAdvance_proformaInvoiceId_fkey" FOREIGN KEY ("proformaInvoiceId") REFERENCES "ProformaInvoice" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PartyAdvance_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PartyAdvance_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AdvanceAdjustment" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "advanceId" INTEGER NOT NULL,
    "date" DATETIME NOT NULL,
    "invoiceId" INTEGER,
    "vendorBillId" INTEGER,
    "amount" DECIMAL NOT NULL,
    "journalEntryId" INTEGER,
    "paymentAllocationId" INTEGER,
    "invoicePaymentId" INTEGER,
    "reversedAt" DATETIME,
    "reversalReason" TEXT,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdvanceAdjustment_advanceId_fkey" FOREIGN KEY ("advanceId") REFERENCES "PartyAdvance" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AdvanceAdjustment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "SalesInvoice" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "AdvanceAdjustment_vendorBillId_fkey" FOREIGN KEY ("vendorBillId") REFERENCES "VendorBill" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "AdvanceAdjustment_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "AdvanceAdjustment_paymentAllocationId_fkey" FOREIGN KEY ("paymentAllocationId") REFERENCES "PaymentAllocation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "AdvanceAdjustment_invoicePaymentId_fkey" FOREIGN KEY ("invoicePaymentId") REFERENCES "InvoicePayment" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AdvanceRefund" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "advanceId" INTEGER NOT NULL,
    "date" DATETIME NOT NULL,
    "amount" DECIMAL NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'BANK',
    "accountCode" TEXT NOT NULL,
    "reference" TEXT,
    "journalEntryId" INTEGER,
    "paymentId" INTEGER,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdvanceRefund_advanceId_fkey" FOREIGN KEY ("advanceId") REFERENCES "PartyAdvance" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AdvanceRefund_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "AdvanceRefund_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TdsSection" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "natureOfPayment" TEXT,
    "rateIndividual" DECIMAL NOT NULL,
    "rateOthers" DECIMAL NOT NULL,
    "rateNoPan" DECIMAL NOT NULL DEFAULT 20,
    "thresholdSingle" DECIMAL,
    "thresholdAnnual" DECIMAL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "TdsDeduction" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "partyId" INTEGER NOT NULL,
    "sectionId" INTEGER NOT NULL,
    "refType" TEXT NOT NULL,
    "refId" INTEGER,
    "refNo" TEXT,
    "baseAmount" DECIMAL NOT NULL,
    "rate" DECIMAL NOT NULL,
    "amount" DECIMAL NOT NULL,
    "panNo" TEXT,
    "deducteeType" TEXT NOT NULL,
    "lowerDeductionCertNo" TEXT,
    "financialYear" TEXT NOT NULL,
    "quarter" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING_DEPOSIT',
    "challanId" INTEGER,
    "certificateNo" TEXT,
    "journalEntryId" INTEGER,
    "paymentId" INTEGER,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TdsDeduction_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "TdsDeduction_sectionId_fkey" FOREIGN KEY ("sectionId") REFERENCES "TdsSection" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "TdsDeduction_challanId_fkey" FOREIGN KEY ("challanId") REFERENCES "TdsChallan" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "TdsDeduction_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "TdsDeduction_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TdsChallan" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "depositDate" DATETIME NOT NULL,
    "bsrCode" TEXT,
    "challanSerialNo" TEXT,
    "cin" TEXT,
    "sectionId" INTEGER,
    "financialYear" TEXT NOT NULL,
    "quarter" INTEGER NOT NULL,
    "taxAmount" DECIMAL NOT NULL DEFAULT 0,
    "interest" DECIMAL NOT NULL DEFAULT 0,
    "lateFee" DECIMAL NOT NULL DEFAULT 0,
    "totalAmount" DECIMAL NOT NULL DEFAULT 0,
    "accountCode" TEXT NOT NULL,
    "journalEntryId" INTEGER,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TdsChallan_sectionId_fkey" FOREIGN KEY ("sectionId") REFERENCES "TdsSection" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "TdsChallan_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TdsReceivable" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "date" DATETIME NOT NULL,
    "invoiceId" INTEGER,
    "paymentId" INTEGER,
    "invoicePaymentId" INTEGER,
    "partyId" INTEGER NOT NULL,
    "sectionCode" TEXT NOT NULL,
    "amount" DECIMAL NOT NULL,
    "financialYear" TEXT,
    "quarter" INTEGER,
    "certificateNo" TEXT,
    "certificateStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "certificateDate" DATETIME,
    "journalEntryId" INTEGER,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TdsReceivable_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "SalesInvoice" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "TdsReceivable_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "TdsReceivable_invoicePaymentId_fkey" FOREIGN KEY ("invoicePaymentId") REFERENCES "InvoicePayment" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "TdsReceivable_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "TdsReceivable_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ServiceContract" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "partyId" INTEGER NOT NULL,
    "contractType" TEXT NOT NULL DEFAULT 'AMC',
    "itemId" INTEGER,
    "serialNo" TEXT,
    "serialId" INTEGER,
    "siteAddress" TEXT,
    "startDate" DATETIME NOT NULL,
    "endDate" DATETIME NOT NULL,
    "visitsIncluded" INTEGER,
    "value" DECIMAL,
    "invoiceId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ServiceContract_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ServiceContract_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ServiceContract_serialId_fkey" FOREIGN KEY ("serialId") REFERENCES "SerialNumber" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ServiceContract_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "SalesInvoice" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ServiceCall" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "openedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "partyId" INTEGER NOT NULL,
    "contactName" TEXT,
    "contactPhone" TEXT,
    "siteAddress" TEXT,
    "source" TEXT,
    "itemId" INTEGER,
    "serialNo" TEXT,
    "serialId" INTEGER,
    "contractId" INTEGER,
    "underWarranty" BOOLEAN NOT NULL DEFAULT false,
    "callType" TEXT NOT NULL DEFAULT 'BREAKDOWN',
    "priority" TEXT NOT NULL DEFAULT 'MEDIUM',
    "issue" TEXT NOT NULL,
    "slaDueAt" DATETIME,
    "assignedToId" INTEGER,
    "assignedAt" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "holdReason" TEXT,
    "resolution" TEXT,
    "rootCause" TEXT,
    "resolvedAt" DATETIME,
    "closedAt" DATETIME,
    "customerSignOffName" TEXT,
    "rating" INTEGER,
    "feedback" TEXT,
    "isChargeable" BOOLEAN NOT NULL DEFAULT false,
    "serviceCharge" DECIMAL NOT NULL DEFAULT 0,
    "invoiceId" INTEGER,
    "cancelReason" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ServiceCall_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ServiceCall_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ServiceCall_serialId_fkey" FOREIGN KEY ("serialId") REFERENCES "SerialNumber" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ServiceCall_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "ServiceContract" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ServiceCall_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ServiceCall_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "SalesInvoice" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ServiceVisit" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "callId" INTEGER NOT NULL,
    "visitDate" DATETIME NOT NULL,
    "engineerId" INTEGER,
    "engineerName" TEXT,
    "startTime" DATETIME,
    "endTime" DATETIME,
    "hours" DECIMAL,
    "workDone" TEXT,
    "nextAction" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ServiceVisit_callId_fkey" FOREIGN KEY ("callId") REFERENCES "ServiceCall" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ServiceVisit_engineerId_fkey" FOREIGN KEY ("engineerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ServiceSparePart" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "callId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "qty" DECIMAL NOT NULL,
    "rate" DECIMAL NOT NULL DEFAULT 0,
    "isChargeable" BOOLEAN NOT NULL DEFAULT true,
    "warehouseId" INTEGER,
    "issuedAt" DATETIME,
    "stockRefNo" TEXT,
    "remarks" TEXT,
    CONSTRAINT "ServiceSparePart_callId_fkey" FOREIGN KEY ("callId") REFERENCES "ServiceCall" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ServiceSparePart_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ServiceSparePart_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Project" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "partyId" INTEGER,
    "managerId" INTEGER,
    "salesOrderId" INTEGER,
    "location" TEXT,
    "startDate" DATETIME,
    "endDate" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'PLANNING',
    "priority" TEXT NOT NULL DEFAULT 'MEDIUM',
    "contractValue" DECIMAL NOT NULL DEFAULT 0,
    "budgetMaterial" DECIMAL NOT NULL DEFAULT 0,
    "budgetLabour" DECIMAL NOT NULL DEFAULT 0,
    "budgetOther" DECIMAL NOT NULL DEFAULT 0,
    "description" TEXT,
    "completedAt" DATETIME,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Project_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Project_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Project_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProjectPhase" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "projectId" INTEGER NOT NULL,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "startDate" DATETIME,
    "endDate" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "progressPct" INTEGER,
    "completedAt" DATETIME,
    CONSTRAINT "ProjectPhase_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProjectTask" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "projectId" INTEGER NOT NULL,
    "phaseId" INTEGER,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "assigneeId" INTEGER,
    "startDate" DATETIME,
    "dueDate" DATETIME,
    "plannedHours" DECIMAL,
    "priority" TEXT NOT NULL DEFAULT 'MEDIUM',
    "status" TEXT NOT NULL DEFAULT 'TODO',
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "dependsOnId" INTEGER,
    "completedAt" DATETIME,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProjectTask_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProjectTask_phaseId_fkey" FOREIGN KEY ("phaseId") REFERENCES "ProjectPhase" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProjectTask_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProjectTask_dependsOnId_fkey" FOREIGN KEY ("dependsOnId") REFERENCES "ProjectTask" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProjectMember" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "projectId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "role" TEXT,
    "costRatePerHour" DECIMAL NOT NULL DEFAULT 0,
    "billRatePerHour" DECIMAL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProjectMember_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProjectMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Timesheet" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "phaseId" INTEGER,
    "taskId" INTEGER,
    "date" DATETIME NOT NULL,
    "hours" DECIMAL NOT NULL,
    "billable" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "submittedAt" DATETIME,
    "approvedById" INTEGER,
    "approvedAt" DATETIME,
    "rejectReason" TEXT,
    "costRate" DECIMAL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Timesheet_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Timesheet_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Timesheet_phaseId_fkey" FOREIGN KEY ("phaseId") REFERENCES "ProjectPhase" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Timesheet_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "ProjectTask" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Timesheet_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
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
    CONSTRAINT "Jobcard_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "JobworkTransaction" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_inwardMovementId_fkey" FOREIGN KEY ("inwardMovementId") REFERENCES "CustomerMaterialMovement" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_completedById_fkey" FOREIGN KEY ("completedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_assignedOperatorId_fkey" FOREIGN KEY ("assignedOperatorId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_projectEngineerId_fkey" FOREIGN KEY ("projectEngineerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Jobcard_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Jobcard" ("assemblyNumber", "assignedOperatorId", "checklist", "completedAt", "completedById", "date", "drawingNumber", "endDate", "id", "inwardMovementId", "itemDescription", "itemId", "lotBatchNo", "number", "partyId", "priority", "projectEngineerId", "projectNumber", "qtyOrdered", "qtyProduced", "qtyRejected", "remarks", "startDate", "status", "transactionId", "workStatus") SELECT "assemblyNumber", "assignedOperatorId", "checklist", "completedAt", "completedById", "date", "drawingNumber", "endDate", "id", "inwardMovementId", "itemDescription", "itemId", "lotBatchNo", "number", "partyId", "priority", "projectEngineerId", "projectNumber", "qtyOrdered", "qtyProduced", "qtyRejected", "remarks", "startDate", "status", "transactionId", "workStatus" FROM "Jobcard";
DROP TABLE "Jobcard";
ALTER TABLE "new_Jobcard" RENAME TO "Jobcard";
CREATE UNIQUE INDEX "Jobcard_number_key" ON "Jobcard"("number");
CREATE INDEX "Jobcard_projectEngineerId_idx" ON "Jobcard"("projectEngineerId");
CREATE INDEX "Jobcard_assignedOperatorId_idx" ON "Jobcard"("assignedOperatorId");
CREATE INDEX "Jobcard_transactionId_idx" ON "Jobcard"("transactionId");
CREATE INDEX "Jobcard_inwardMovementId_idx" ON "Jobcard"("inwardMovementId");
CREATE INDEX "Jobcard_projectId_idx" ON "Jobcard"("projectId");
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
    CONSTRAINT "JobcardOperation_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_processId_fkey" FOREIGN KEY ("processId") REFERENCES "Process" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_workCenterId_fkey" FOREIGN KEY ("workCenterId") REFERENCES "WorkCenter" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperation_routingOperationId_fkey" FOREIGN KEY ("routingOperationId") REFERENCES "RoutingOperation" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_JobcardOperation" ("actualHours", "assignedTo", "completedAt", "departmentId", "estimatedHours", "id", "instructions", "jobcardId", "machineName", "notes", "processId", "processName", "requiresApproval", "sequence", "stage", "startedAt", "status") SELECT "actualHours", "assignedTo", "completedAt", "departmentId", "estimatedHours", "id", "instructions", "jobcardId", "machineName", "notes", "processId", "processName", "requiresApproval", "sequence", "stage", "startedAt", "status" FROM "JobcardOperation";
DROP TABLE "JobcardOperation";
ALTER TABLE "new_JobcardOperation" RENAME TO "JobcardOperation";
CREATE INDEX "JobcardOperation_jobcardId_idx" ON "JobcardOperation"("jobcardId");
CREATE INDEX "JobcardOperation_departmentId_idx" ON "JobcardOperation"("departmentId");
CREATE INDEX "JobcardOperation_processId_idx" ON "JobcardOperation"("processId");
CREATE INDEX "JobcardOperation_workCenterId_idx" ON "JobcardOperation"("workCenterId");
CREATE INDEX "JobcardOperation_routingOperationId_idx" ON "JobcardOperation"("routingOperationId");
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
    CONSTRAINT "QualityCheck_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_grnId_fkey" FOREIGN KEY ("grnId") REFERENCES "GRN" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_productionBatchId_fkey" FOREIGN KEY ("productionBatchId") REFERENCES "ProductionBatch" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "QualityTemplate" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "QualityCheck_inspectorId_fkey" FOREIGN KEY ("inspectorId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_QualityCheck" ("date", "grnId", "id", "inspector", "jobcardId", "number", "productionBatchId", "refNo", "refType", "remarks", "result") SELECT "date", "grnId", "id", "inspector", "jobcardId", "number", "productionBatchId", "refNo", "refType", "remarks", "result" FROM "QualityCheck";
DROP TABLE "QualityCheck";
ALTER TABLE "new_QualityCheck" RENAME TO "QualityCheck";
CREATE UNIQUE INDEX "QualityCheck_number_key" ON "QualityCheck"("number");
CREATE INDEX "QualityCheck_jobcardId_idx" ON "QualityCheck"("jobcardId");
CREATE INDEX "QualityCheck_grnId_idx" ON "QualityCheck"("grnId");
CREATE INDEX "QualityCheck_productionBatchId_idx" ON "QualityCheck"("productionBatchId");
CREATE INDEX "QualityCheck_templateId_idx" ON "QualityCheck"("templateId");
CREATE INDEX "QualityCheck_inspectorId_idx" ON "QualityCheck"("inspectorId");
CREATE TABLE "new_Expense" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "category" TEXT NOT NULL,
    "partyId" INTEGER,
    "description" TEXT NOT NULL,
    "amount" DECIMAL NOT NULL,
    "taxAmount" DECIMAL NOT NULL DEFAULT 0,
    "paymentMode" TEXT NOT NULL DEFAULT 'CASH',
    "reference" TEXT,
    "notes" TEXT,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "projectId" INTEGER,
    CONSTRAINT "Expense_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Expense_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Expense" ("amount", "category", "createdAt", "createdById", "date", "description", "id", "notes", "number", "partyId", "paymentMode", "reference", "taxAmount") SELECT "amount", "category", "createdAt", "createdById", "date", "description", "id", "notes", "number", "partyId", "paymentMode", "reference", "taxAmount" FROM "Expense";
DROP TABLE "Expense";
ALTER TABLE "new_Expense" RENAME TO "Expense";
CREATE UNIQUE INDEX "Expense_number_key" ON "Expense"("number");
CREATE INDEX "Expense_category_idx" ON "Expense"("category");
CREATE INDEX "Expense_date_idx" ON "Expense"("date");
CREATE INDEX "Expense_projectId_idx" ON "Expense"("projectId");
CREATE TABLE "new_Machine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "departmentId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "workCenterId" INTEGER,
    CONSTRAINT "Machine_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Machine_workCenterId_fkey" FOREIGN KEY ("workCenterId") REFERENCES "WorkCenter" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Machine" ("code", "departmentId", "id", "name", "notes", "status") SELECT "code", "departmentId", "id", "name", "notes", "status" FROM "Machine";
DROP TABLE "Machine";
ALTER TABLE "new_Machine" RENAME TO "Machine";
CREATE UNIQUE INDEX "Machine_code_key" ON "Machine"("code");
CREATE INDEX "Machine_workCenterId_idx" ON "Machine"("workCenterId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "WorkCenter_code_key" ON "WorkCenter"("code");

-- CreateIndex
CREATE INDEX "WorkCenter_departmentId_idx" ON "WorkCenter"("departmentId");

-- CreateIndex
CREATE INDEX "RoutingOperation_itemId_sequence_idx" ON "RoutingOperation"("itemId", "sequence");

-- CreateIndex
CREATE INDEX "RoutingOperation_bomId_idx" ON "RoutingOperation"("bomId");

-- CreateIndex
CREATE INDEX "RoutingOperation_workCenterId_idx" ON "RoutingOperation"("workCenterId");

-- CreateIndex
CREATE INDEX "RoutingOperation_processId_idx" ON "RoutingOperation"("processId");

-- CreateIndex
CREATE INDEX "RoutingOperation_vendorId_idx" ON "RoutingOperation"("vendorId");

-- CreateIndex
CREATE UNIQUE INDEX "Shift_code_key" ON "Shift"("code");

-- CreateIndex
CREATE INDEX "Shift_workCenterId_idx" ON "Shift"("workCenterId");

-- CreateIndex
CREATE UNIQUE INDEX "Holiday_date_key" ON "Holiday"("date");

-- CreateIndex
CREATE INDEX "MachineDowntime_machineId_startAt_idx" ON "MachineDowntime"("machineId", "startAt");

-- CreateIndex
CREATE INDEX "MachineDowntime_workCenterId_startAt_idx" ON "MachineDowntime"("workCenterId", "startAt");

-- CreateIndex
CREATE INDEX "MachineDowntime_reportedById_idx" ON "MachineDowntime"("reportedById");

-- CreateIndex
CREATE INDEX "MachineDowntime_jobcardId_idx" ON "MachineDowntime"("jobcardId");

-- CreateIndex
CREATE INDEX "MachineLog_date_idx" ON "MachineLog"("date");

-- CreateIndex
CREATE INDEX "MachineLog_machineId_date_idx" ON "MachineLog"("machineId", "date");

-- CreateIndex
CREATE INDEX "MachineLog_workCenterId_date_idx" ON "MachineLog"("workCenterId", "date");

-- CreateIndex
CREATE INDEX "MachineLog_shiftId_idx" ON "MachineLog"("shiftId");

-- CreateIndex
CREATE INDEX "MachineLog_jobcardId_idx" ON "MachineLog"("jobcardId");

-- CreateIndex
CREATE INDEX "MachineLog_operationId_idx" ON "MachineLog"("operationId");

-- CreateIndex
CREATE INDEX "MachineLog_operatorId_idx" ON "MachineLog"("operatorId");

-- CreateIndex
CREATE UNIQUE INDEX "QualityTemplate_code_key" ON "QualityTemplate"("code");

-- CreateIndex
CREATE INDEX "QualityTemplate_stage_isActive_idx" ON "QualityTemplate"("stage", "isActive");

-- CreateIndex
CREATE INDEX "QualityTemplate_itemId_idx" ON "QualityTemplate"("itemId");

-- CreateIndex
CREATE INDEX "QualityTemplate_categoryId_idx" ON "QualityTemplate"("categoryId");

-- CreateIndex
CREATE INDEX "QualityTemplate_processId_idx" ON "QualityTemplate"("processId");

-- CreateIndex
CREATE INDEX "QualityParameter_templateId_sequence_idx" ON "QualityParameter"("templateId", "sequence");

-- CreateIndex
CREATE INDEX "QualityMeasurement_parameterId_idx" ON "QualityMeasurement"("parameterId");

-- CreateIndex
CREATE UNIQUE INDEX "QualityMeasurement_checkId_parameterId_sampleNo_key" ON "QualityMeasurement"("checkId", "parameterId", "sampleNo");

-- CreateIndex
CREATE UNIQUE INDEX "QualityNcr_number_key" ON "QualityNcr"("number");

-- CreateIndex
CREATE INDEX "QualityNcr_status_idx" ON "QualityNcr"("status");

-- CreateIndex
CREATE INDEX "QualityNcr_checkId_idx" ON "QualityNcr"("checkId");

-- CreateIndex
CREATE INDEX "QualityNcr_itemId_idx" ON "QualityNcr"("itemId");

-- CreateIndex
CREATE INDEX "QualityNcr_partyId_idx" ON "QualityNcr"("partyId");

-- CreateIndex
CREATE INDEX "QualityNcr_lotId_idx" ON "QualityNcr"("lotId");

-- CreateIndex
CREATE INDEX "QualityNcr_jobcardId_idx" ON "QualityNcr"("jobcardId");

-- CreateIndex
CREATE INDEX "QualityNcr_ownerId_idx" ON "QualityNcr"("ownerId");

-- CreateIndex
CREATE INDEX "InventoryLot_itemId_status_idx" ON "InventoryLot"("itemId", "status");

-- CreateIndex
CREATE INDEX "InventoryLot_warehouseId_idx" ON "InventoryLot"("warehouseId");

-- CreateIndex
CREATE INDEX "InventoryLot_expiryDate_idx" ON "InventoryLot"("expiryDate");

-- CreateIndex
CREATE INDEX "InventoryLot_sourceType_sourceId_idx" ON "InventoryLot"("sourceType", "sourceId");

-- CreateIndex
CREATE INDEX "InventoryLot_grnLineId_idx" ON "InventoryLot"("grnLineId");

-- CreateIndex
CREATE INDEX "InventoryLot_productionBatchId_idx" ON "InventoryLot"("productionBatchId");

-- CreateIndex
CREATE INDEX "InventoryLot_qualityCheckId_idx" ON "InventoryLot"("qualityCheckId");

-- CreateIndex
CREATE INDEX "InventoryLot_partyId_idx" ON "InventoryLot"("partyId");

-- CreateIndex
CREATE UNIQUE INDEX "InventoryLot_itemId_lotNo_key" ON "InventoryLot"("itemId", "lotNo");

-- CreateIndex
CREATE INDEX "SerialNumber_serialNo_idx" ON "SerialNumber"("serialNo");

-- CreateIndex
CREATE INDEX "SerialNumber_lotId_idx" ON "SerialNumber"("lotId");

-- CreateIndex
CREATE INDEX "SerialNumber_warehouseId_idx" ON "SerialNumber"("warehouseId");

-- CreateIndex
CREATE INDEX "SerialNumber_partyId_idx" ON "SerialNumber"("partyId");

-- CreateIndex
CREATE INDEX "SerialNumber_status_idx" ON "SerialNumber"("status");

-- CreateIndex
CREATE UNIQUE INDEX "SerialNumber_itemId_serialNo_key" ON "SerialNumber"("itemId", "serialNo");

-- CreateIndex
CREATE INDEX "LotMovement_lotId_date_idx" ON "LotMovement"("lotId", "date");

-- CreateIndex
CREATE INDEX "LotMovement_serialId_idx" ON "LotMovement"("serialId");

-- CreateIndex
CREATE INDEX "LotMovement_itemId_date_idx" ON "LotMovement"("itemId", "date");

-- CreateIndex
CREATE INDEX "LotMovement_warehouseId_idx" ON "LotMovement"("warehouseId");

-- CreateIndex
CREATE INDEX "LotMovement_refType_refId_idx" ON "LotMovement"("refType", "refId");

-- CreateIndex
CREATE INDEX "LotGenealogy_childLotId_idx" ON "LotGenealogy"("childLotId");

-- CreateIndex
CREATE INDEX "LotGenealogy_productionBatchId_idx" ON "LotGenealogy"("productionBatchId");

-- CreateIndex
CREATE INDEX "LotGenealogy_jobcardId_idx" ON "LotGenealogy"("jobcardId");

-- CreateIndex
CREATE UNIQUE INDEX "LotGenealogy_parentLotId_childLotId_key" ON "LotGenealogy"("parentLotId", "childLotId");

-- CreateIndex
CREATE UNIQUE INDEX "Rfq_number_key" ON "Rfq"("number");

-- CreateIndex
CREATE INDEX "Rfq_status_date_idx" ON "Rfq"("status", "date");

-- CreateIndex
CREATE INDEX "Rfq_requisitionId_idx" ON "Rfq"("requisitionId");

-- CreateIndex
CREATE INDEX "RfqLine_rfqId_idx" ON "RfqLine"("rfqId");

-- CreateIndex
CREATE INDEX "RfqLine_itemId_idx" ON "RfqLine"("itemId");

-- CreateIndex
CREATE INDEX "RfqLine_requisitionLineId_idx" ON "RfqLine"("requisitionLineId");

-- CreateIndex
CREATE INDEX "RfqSupplier_partyId_idx" ON "RfqSupplier"("partyId");

-- CreateIndex
CREATE INDEX "RfqSupplier_purchaseOrderId_idx" ON "RfqSupplier"("purchaseOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "RfqSupplier_rfqId_partyId_key" ON "RfqSupplier"("rfqId", "partyId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierQuote_number_key" ON "SupplierQuote"("number");

-- CreateIndex
CREATE INDEX "SupplierQuote_partyId_idx" ON "SupplierQuote"("partyId");

-- CreateIndex
CREATE INDEX "SupplierQuote_status_idx" ON "SupplierQuote"("status");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierQuote_rfqId_partyId_key" ON "SupplierQuote"("rfqId", "partyId");

-- CreateIndex
CREATE INDEX "SupplierQuoteLine_rfqLineId_idx" ON "SupplierQuoteLine"("rfqLineId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierQuoteLine_quoteId_rfqLineId_key" ON "SupplierQuoteLine"("quoteId", "rfqLineId");

-- CreateIndex
CREATE INDEX "ItemVendor_partyId_idx" ON "ItemVendor"("partyId");

-- CreateIndex
CREATE UNIQUE INDEX "ItemVendor_itemId_partyId_key" ON "ItemVendor"("itemId", "partyId");

-- CreateIndex
CREATE INDEX "MrpForecast_itemId_forecastDate_idx" ON "MrpForecast"("itemId", "forecastDate");

-- CreateIndex
CREATE INDEX "MrpForecast_forecastDate_idx" ON "MrpForecast"("forecastDate");

-- CreateIndex
CREATE UNIQUE INDEX "MrpRun_number_key" ON "MrpRun"("number");

-- CreateIndex
CREATE INDEX "MrpRun_status_runDate_idx" ON "MrpRun"("status", "runDate");

-- CreateIndex
CREATE INDEX "MrpDemand_runId_idx" ON "MrpDemand"("runId");

-- CreateIndex
CREATE INDEX "MrpDemand_itemId_idx" ON "MrpDemand"("itemId");

-- CreateIndex
CREATE INDEX "MrpDemand_salesOrderId_idx" ON "MrpDemand"("salesOrderId");

-- CreateIndex
CREATE INDEX "MrpDemand_salesOrderLineId_idx" ON "MrpDemand"("salesOrderLineId");

-- CreateIndex
CREATE INDEX "MrpLine_runId_level_idx" ON "MrpLine"("runId", "level");

-- CreateIndex
CREATE INDEX "MrpLine_runId_status_idx" ON "MrpLine"("runId", "status");

-- CreateIndex
CREATE INDEX "MrpLine_itemId_idx" ON "MrpLine"("itemId");

-- CreateIndex
CREATE INDEX "MrpLine_vendorId_idx" ON "MrpLine"("vendorId");

-- CreateIndex
CREATE INDEX "MrpLine_bomId_idx" ON "MrpLine"("bomId");

-- CreateIndex
CREATE INDEX "MrpLine_requisitionId_idx" ON "MrpLine"("requisitionId");

-- CreateIndex
CREATE INDEX "MrpLine_purchaseOrderId_idx" ON "MrpLine"("purchaseOrderId");

-- CreateIndex
CREATE INDEX "MrpLine_jobcardId_idx" ON "MrpLine"("jobcardId");

-- CreateIndex
CREATE INDEX "MrpLine_productionBatchId_idx" ON "MrpLine"("productionBatchId");

-- CreateIndex
CREATE UNIQUE INDEX "ProformaInvoice_number_key" ON "ProformaInvoice"("number");

-- CreateIndex
CREATE INDEX "ProformaInvoice_partyId_idx" ON "ProformaInvoice"("partyId");

-- CreateIndex
CREATE INDEX "ProformaInvoice_status_date_idx" ON "ProformaInvoice"("status", "date");

-- CreateIndex
CREATE INDEX "ProformaInvoice_quotationId_idx" ON "ProformaInvoice"("quotationId");

-- CreateIndex
CREATE INDEX "ProformaInvoice_salesOrderId_idx" ON "ProformaInvoice"("salesOrderId");

-- CreateIndex
CREATE INDEX "ProformaInvoice_dealId_idx" ON "ProformaInvoice"("dealId");

-- CreateIndex
CREATE INDEX "ProformaInvoice_invoiceId_idx" ON "ProformaInvoice"("invoiceId");

-- CreateIndex
CREATE INDEX "ProformaInvoiceLine_proformaId_idx" ON "ProformaInvoiceLine"("proformaId");

-- CreateIndex
CREATE INDEX "ProformaInvoiceLine_itemId_idx" ON "ProformaInvoiceLine"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "EwayBill_number_key" ON "EwayBill"("number");

-- CreateIndex
CREATE UNIQUE INDEX "EwayBill_ewbNo_key" ON "EwayBill"("ewbNo");

-- CreateIndex
CREATE INDEX "EwayBill_refType_refId_idx" ON "EwayBill"("refType", "refId");

-- CreateIndex
CREATE INDEX "EwayBill_status_docDate_idx" ON "EwayBill"("status", "docDate");

-- CreateIndex
CREATE INDEX "EwayBill_partyId_idx" ON "EwayBill"("partyId");

-- CreateIndex
CREATE INDEX "EwayBillItem_ewbId_idx" ON "EwayBillItem"("ewbId");

-- CreateIndex
CREATE INDEX "EwayBillItem_itemId_idx" ON "EwayBillItem"("itemId");

-- CreateIndex
CREATE INDEX "EwayBillVehicleUpdate_ewbId_date_idx" ON "EwayBillVehicleUpdate"("ewbId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "PartyAdvance_number_key" ON "PartyAdvance"("number");

-- CreateIndex
CREATE UNIQUE INDEX "PartyAdvance_paymentId_key" ON "PartyAdvance"("paymentId");

-- CreateIndex
CREATE INDEX "PartyAdvance_partyId_status_idx" ON "PartyAdvance"("partyId", "status");

-- CreateIndex
CREATE INDEX "PartyAdvance_direction_date_idx" ON "PartyAdvance"("direction", "date");

-- CreateIndex
CREATE INDEX "PartyAdvance_salesOrderId_idx" ON "PartyAdvance"("salesOrderId");

-- CreateIndex
CREATE INDEX "PartyAdvance_purchaseOrderId_idx" ON "PartyAdvance"("purchaseOrderId");

-- CreateIndex
CREATE INDEX "PartyAdvance_proformaInvoiceId_idx" ON "PartyAdvance"("proformaInvoiceId");

-- CreateIndex
CREATE INDEX "PartyAdvance_journalEntryId_idx" ON "PartyAdvance"("journalEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "AdvanceAdjustment_paymentAllocationId_key" ON "AdvanceAdjustment"("paymentAllocationId");

-- CreateIndex
CREATE UNIQUE INDEX "AdvanceAdjustment_invoicePaymentId_key" ON "AdvanceAdjustment"("invoicePaymentId");

-- CreateIndex
CREATE INDEX "AdvanceAdjustment_advanceId_idx" ON "AdvanceAdjustment"("advanceId");

-- CreateIndex
CREATE INDEX "AdvanceAdjustment_invoiceId_idx" ON "AdvanceAdjustment"("invoiceId");

-- CreateIndex
CREATE INDEX "AdvanceAdjustment_vendorBillId_idx" ON "AdvanceAdjustment"("vendorBillId");

-- CreateIndex
CREATE INDEX "AdvanceAdjustment_journalEntryId_idx" ON "AdvanceAdjustment"("journalEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "AdvanceRefund_paymentId_key" ON "AdvanceRefund"("paymentId");

-- CreateIndex
CREATE INDEX "AdvanceRefund_advanceId_idx" ON "AdvanceRefund"("advanceId");

-- CreateIndex
CREATE INDEX "AdvanceRefund_journalEntryId_idx" ON "AdvanceRefund"("journalEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "TdsSection_code_key" ON "TdsSection"("code");

-- CreateIndex
CREATE UNIQUE INDEX "TdsDeduction_number_key" ON "TdsDeduction"("number");

-- CreateIndex
CREATE UNIQUE INDEX "TdsDeduction_paymentId_key" ON "TdsDeduction"("paymentId");

-- CreateIndex
CREATE INDEX "TdsDeduction_partyId_idx" ON "TdsDeduction"("partyId");

-- CreateIndex
CREATE INDEX "TdsDeduction_sectionId_idx" ON "TdsDeduction"("sectionId");

-- CreateIndex
CREATE INDEX "TdsDeduction_refType_refId_idx" ON "TdsDeduction"("refType", "refId");

-- CreateIndex
CREATE INDEX "TdsDeduction_financialYear_quarter_idx" ON "TdsDeduction"("financialYear", "quarter");

-- CreateIndex
CREATE INDEX "TdsDeduction_status_idx" ON "TdsDeduction"("status");

-- CreateIndex
CREATE INDEX "TdsDeduction_challanId_idx" ON "TdsDeduction"("challanId");

-- CreateIndex
CREATE INDEX "TdsDeduction_journalEntryId_idx" ON "TdsDeduction"("journalEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "TdsChallan_number_key" ON "TdsChallan"("number");

-- CreateIndex
CREATE INDEX "TdsChallan_financialYear_quarter_idx" ON "TdsChallan"("financialYear", "quarter");

-- CreateIndex
CREATE INDEX "TdsChallan_sectionId_idx" ON "TdsChallan"("sectionId");

-- CreateIndex
CREATE INDEX "TdsChallan_journalEntryId_idx" ON "TdsChallan"("journalEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "TdsReceivable_invoicePaymentId_key" ON "TdsReceivable"("invoicePaymentId");

-- CreateIndex
CREATE INDEX "TdsReceivable_invoiceId_idx" ON "TdsReceivable"("invoiceId");

-- CreateIndex
CREATE INDEX "TdsReceivable_paymentId_idx" ON "TdsReceivable"("paymentId");

-- CreateIndex
CREATE INDEX "TdsReceivable_partyId_idx" ON "TdsReceivable"("partyId");

-- CreateIndex
CREATE INDEX "TdsReceivable_journalEntryId_idx" ON "TdsReceivable"("journalEntryId");

-- CreateIndex
CREATE INDEX "TdsReceivable_certificateStatus_idx" ON "TdsReceivable"("certificateStatus");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceContract_number_key" ON "ServiceContract"("number");

-- CreateIndex
CREATE INDEX "ServiceContract_partyId_idx" ON "ServiceContract"("partyId");

-- CreateIndex
CREATE INDEX "ServiceContract_status_endDate_idx" ON "ServiceContract"("status", "endDate");

-- CreateIndex
CREATE INDEX "ServiceContract_itemId_idx" ON "ServiceContract"("itemId");

-- CreateIndex
CREATE INDEX "ServiceContract_serialId_idx" ON "ServiceContract"("serialId");

-- CreateIndex
CREATE INDEX "ServiceContract_invoiceId_idx" ON "ServiceContract"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceCall_number_key" ON "ServiceCall"("number");

-- CreateIndex
CREATE INDEX "ServiceCall_partyId_idx" ON "ServiceCall"("partyId");

-- CreateIndex
CREATE INDEX "ServiceCall_status_slaDueAt_idx" ON "ServiceCall"("status", "slaDueAt");

-- CreateIndex
CREATE INDEX "ServiceCall_assignedToId_idx" ON "ServiceCall"("assignedToId");

-- CreateIndex
CREATE INDEX "ServiceCall_contractId_idx" ON "ServiceCall"("contractId");

-- CreateIndex
CREATE INDEX "ServiceCall_itemId_idx" ON "ServiceCall"("itemId");

-- CreateIndex
CREATE INDEX "ServiceCall_serialId_idx" ON "ServiceCall"("serialId");

-- CreateIndex
CREATE INDEX "ServiceCall_invoiceId_idx" ON "ServiceCall"("invoiceId");

-- CreateIndex
CREATE INDEX "ServiceVisit_callId_idx" ON "ServiceVisit"("callId");

-- CreateIndex
CREATE INDEX "ServiceVisit_engineerId_visitDate_idx" ON "ServiceVisit"("engineerId", "visitDate");

-- CreateIndex
CREATE INDEX "ServiceSparePart_callId_idx" ON "ServiceSparePart"("callId");

-- CreateIndex
CREATE INDEX "ServiceSparePart_itemId_idx" ON "ServiceSparePart"("itemId");

-- CreateIndex
CREATE INDEX "ServiceSparePart_warehouseId_idx" ON "ServiceSparePart"("warehouseId");

-- CreateIndex
CREATE UNIQUE INDEX "Project_code_key" ON "Project"("code");

-- CreateIndex
CREATE INDEX "Project_partyId_idx" ON "Project"("partyId");

-- CreateIndex
CREATE INDEX "Project_managerId_idx" ON "Project"("managerId");

-- CreateIndex
CREATE INDEX "Project_salesOrderId_idx" ON "Project"("salesOrderId");

-- CreateIndex
CREATE INDEX "Project_status_idx" ON "Project"("status");

-- CreateIndex
CREATE INDEX "ProjectPhase_projectId_sequence_idx" ON "ProjectPhase"("projectId", "sequence");

-- CreateIndex
CREATE INDEX "ProjectTask_projectId_sequence_idx" ON "ProjectTask"("projectId", "sequence");

-- CreateIndex
CREATE INDEX "ProjectTask_phaseId_idx" ON "ProjectTask"("phaseId");

-- CreateIndex
CREATE INDEX "ProjectTask_assigneeId_status_idx" ON "ProjectTask"("assigneeId", "status");

-- CreateIndex
CREATE INDEX "ProjectTask_dependsOnId_idx" ON "ProjectTask"("dependsOnId");

-- CreateIndex
CREATE INDEX "ProjectMember_userId_idx" ON "ProjectMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectMember_projectId_userId_key" ON "ProjectMember"("projectId", "userId");

-- CreateIndex
CREATE INDEX "Timesheet_userId_date_idx" ON "Timesheet"("userId", "date");

-- CreateIndex
CREATE INDEX "Timesheet_projectId_date_idx" ON "Timesheet"("projectId", "date");

-- CreateIndex
CREATE INDEX "Timesheet_phaseId_idx" ON "Timesheet"("phaseId");

-- CreateIndex
CREATE INDEX "Timesheet_taskId_idx" ON "Timesheet"("taskId");

-- CreateIndex
CREATE INDEX "Timesheet_status_idx" ON "Timesheet"("status");

-- CreateIndex
CREATE INDEX "Timesheet_approvedById_idx" ON "Timesheet"("approvedById");

-- ── Data fix-ups ──
-- (a) No existing table gains a DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP column here: the
-- new columns on existing tables are nullable or have constant defaults, and the rebuilt
-- tables copy their existing timestamps as they were. No timestamp rewrite is needed.

-- (b) Ledger accounts for party advances and TDS. They are added only to a database that
-- already has a chart of accounts, under the matching group when it exists. On an empty
-- database the seed, or ensureAccount() in src/lib/journal.ts, creates them when first used.
INSERT INTO "Account" ("code", "name", "type", "parentId", "isGroup", "isActive")
SELECT '1150', 'Advances to Suppliers', 'ASSET', (SELECT "id" FROM "Account" WHERE "code" = '1000'), 0, 1
WHERE EXISTS (SELECT 1 FROM "Account") AND NOT EXISTS (SELECT 1 FROM "Account" WHERE "code" = '1150');
INSERT INTO "Account" ("code", "name", "type", "parentId", "isGroup", "isActive")
SELECT '1310', 'TDS Receivable', 'ASSET', (SELECT "id" FROM "Account" WHERE "code" = '1000'), 0, 1
WHERE EXISTS (SELECT 1 FROM "Account") AND NOT EXISTS (SELECT 1 FROM "Account" WHERE "code" = '1310');
INSERT INTO "Account" ("code", "name", "type", "parentId", "isGroup", "isActive")
SELECT '2150', 'Advances from Customers', 'LIABILITY', (SELECT "id" FROM "Account" WHERE "code" = '2000'), 0, 1
WHERE EXISTS (SELECT 1 FROM "Account") AND NOT EXISTS (SELECT 1 FROM "Account" WHERE "code" = '2150');
INSERT INTO "Account" ("code", "name", "type", "parentId", "isGroup", "isActive")
SELECT '2240', 'TDS Payable', 'LIABILITY', (SELECT "id" FROM "Account" WHERE "code" = '2000'), 0, 1
WHERE EXISTS (SELECT 1 FROM "Account") AND NOT EXISTS (SELECT 1 FROM "Account" WHERE "code" = '2240');
INSERT INTO "Account" ("code", "name", "type", "parentId", "isGroup", "isActive")
SELECT '5910', 'Interest & Late Fee on TDS', 'EXPENSE', (SELECT "id" FROM "Account" WHERE "code" = '5000'), 0, 1
WHERE EXISTS (SELECT 1 FROM "Account") AND NOT EXISTS (SELECT 1 FROM "Account" WHERE "code" = '5910');

-- (c) Default TDS sections (editable master data). Codes use the familiar Income-tax Act 1961
-- section numbers. The Income-tax Act 2025 (in force from 1 April 2026) renumbers these
-- provisions, so check each rate and threshold before relying on them.
-- Rates are percentages. rateNoPan is the rate when the deductee has no valid PAN.
-- thresholdSingle is the per-bill limit (per month for rent); thresholdAnnual is per year.
INSERT INTO "TdsSection" ("code", "name", "natureOfPayment", "rateIndividual", "rateOthers", "rateNoPan", "thresholdSingle", "thresholdAnnual", "isActive", "notes", "createdAt", "updatedAt")
SELECT '194C', 'Contractors and job work', 'Payments to contractors and sub-contractors, including job work and labour supply', 1, 2, 20, 30000, 100000, 1, 'Individual or HUF 1%, others 2%. Deduct when one bill is above 30,000 or the year total is above 1,00,000.', strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
WHERE NOT EXISTS (SELECT 1 FROM "TdsSection" WHERE "code" = '194C');
INSERT INTO "TdsSection" ("code", "name", "natureOfPayment", "rateIndividual", "rateOthers", "rateNoPan", "thresholdSingle", "thresholdAnnual", "isActive", "notes", "createdAt", "updatedAt")
SELECT '194J(a)', 'Fees for technical services', 'Technical services (other than professional services) and royalty on films', 2, 2, 20, NULL, 50000, 1, 'Deduct when the year total is above 50,000.', strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
WHERE NOT EXISTS (SELECT 1 FROM "TdsSection" WHERE "code" = '194J(a)');
INSERT INTO "TdsSection" ("code", "name", "natureOfPayment", "rateIndividual", "rateOthers", "rateNoPan", "thresholdSingle", "thresholdAnnual", "isActive", "notes", "createdAt", "updatedAt")
SELECT '194J(b)', 'Professional fees', 'Professional services, royalty and non-compete fees', 10, 10, 20, NULL, 50000, 1, 'Deduct when the year total is above 50,000.', strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
WHERE NOT EXISTS (SELECT 1 FROM "TdsSection" WHERE "code" = '194J(b)');
INSERT INTO "TdsSection" ("code", "name", "natureOfPayment", "rateIndividual", "rateOthers", "rateNoPan", "thresholdSingle", "thresholdAnnual", "isActive", "notes", "createdAt", "updatedAt")
SELECT '194H', 'Commission and brokerage', 'Commission or brokerage, other than insurance commission', 2, 2, 20, NULL, 20000, 1, 'Deduct when the year total is above 20,000.', strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
WHERE NOT EXISTS (SELECT 1 FROM "TdsSection" WHERE "code" = '194H');
INSERT INTO "TdsSection" ("code", "name", "natureOfPayment", "rateIndividual", "rateOthers", "rateNoPan", "thresholdSingle", "thresholdAnnual", "isActive", "notes", "createdAt", "updatedAt")
SELECT '194I(a)', 'Rent of plant and machinery', 'Rent for plant, machinery or equipment', 2, 2, 20, 50000, NULL, 1, 'Deduct when rent is above 50,000 for a month or part of a month.', strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
WHERE NOT EXISTS (SELECT 1 FROM "TdsSection" WHERE "code" = '194I(a)');
INSERT INTO "TdsSection" ("code", "name", "natureOfPayment", "rateIndividual", "rateOthers", "rateNoPan", "thresholdSingle", "thresholdAnnual", "isActive", "notes", "createdAt", "updatedAt")
SELECT '194I(b)', 'Rent of land, building or furniture', 'Rent for land, building, factory or furniture', 10, 10, 20, 50000, NULL, 1, 'Deduct when rent is above 50,000 for a month or part of a month.', strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
WHERE NOT EXISTS (SELECT 1 FROM "TdsSection" WHERE "code" = '194I(b)');
INSERT INTO "TdsSection" ("code", "name", "natureOfPayment", "rateIndividual", "rateOthers", "rateNoPan", "thresholdSingle", "thresholdAnnual", "isActive", "notes", "createdAt", "updatedAt")
SELECT '194Q', 'Purchase of goods', 'Purchase of goods from a resident seller, when the buyer''s turnover last year was above 10 crore', 0.1, 0.1, 5, NULL, 5000000, 1, 'Deduct on the amount above 50,00,000 paid to one seller in the year.', strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
WHERE NOT EXISTS (SELECT 1 FROM "TdsSection" WHERE "code" = '194Q');
INSERT INTO "TdsSection" ("code", "name", "natureOfPayment", "rateIndividual", "rateOthers", "rateNoPan", "thresholdSingle", "thresholdAnnual", "isActive", "notes", "createdAt", "updatedAt")
SELECT '194A', 'Interest other than on securities', 'Interest on loans, deposits or late payment, paid by a payer that is not a bank', 10, 10, 20, NULL, 10000, 1, 'Deduct when the year total is above 10,000.', strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
WHERE NOT EXISTS (SELECT 1 FROM "TdsSection" WHERE "code" = '194A');
