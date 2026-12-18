-- CreateTable
CREATE TABLE "JobcardOperationAssignee" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "operationId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "instructions" TEXT,
    "status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "submissionRemarks" TEXT,
    "reviewRemarks" TEXT,
    "reworkReason" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "startedAt" DATETIME,
    "submittedAt" DATETIME,
    "reviewedAt" DATETIME,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "JobcardOperationAssignee_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "JobcardOperation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperationAssignee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "JobcardOperationTaskEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "taskId" INTEGER NOT NULL,
    "actorId" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "remarks" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "JobcardOperationTaskEvent_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "JobcardOperationAssignee" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "JobcardOperationTaskEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AssignmentEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "assignmentId" INTEGER NOT NULL,
    "actorId" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "remarks" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AssignmentEvent_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "Assignment" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AssignmentEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "VendorWorkOrder" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "partyId" INTEGER NOT NULL,
    "jobcardId" INTEGER,
    "assignmentId" INTEGER,
    "departmentId" INTEGER,
    "poId" INTEGER,
    "parentWorkOrderId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "instructions" TEXT,
    "expectedReturnDate" DATETIME,
    "drawingRef" TEXT,
    "submittedAt" DATETIME,
    "completedAt" DATETIME,
    "notes" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "VendorWorkOrder_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "VendorWorkOrder_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "VendorWorkOrder_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "Assignment" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "VendorWorkOrder_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "VendorWorkOrder_poId_fkey" FOREIGN KEY ("poId") REFERENCES "PurchaseOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "VendorWorkOrder_parentWorkOrderId_fkey" FOREIGN KEY ("parentWorkOrderId") REFERENCES "VendorWorkOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "VendorWorkOrderLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workOrderId" INTEGER NOT NULL,
    "itemId" INTEGER,
    "description" TEXT NOT NULL,
    "drawingNumber" TEXT,
    "partNumber" TEXT,
    "uom" TEXT NOT NULL DEFAULT 'NOS',
    "qtyOrdered" DECIMAL NOT NULL,
    "qtySent" DECIMAL NOT NULL DEFAULT 0,
    "qtyReceived" DECIMAL NOT NULL DEFAULT 0,
    "qtyRejected" DECIMAL NOT NULL DEFAULT 0,
    "qtyReturned" DECIMAL NOT NULL DEFAULT 0,
    "rate" DECIMAL NOT NULL DEFAULT 0,
    "gstRate" DECIMAL NOT NULL DEFAULT 0,
    "notes" TEXT,
    "poLineId" INTEGER,
    "warehouseId" INTEGER,
    CONSTRAINT "VendorWorkOrderLine_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "VendorWorkOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VendorWorkOrderLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "VendorWorkOrderLine_poLineId_fkey" FOREIGN KEY ("poLineId") REFERENCES "PurchaseOrderLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "VendorWorkOrderLine_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "VendorDeliveryChallan" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "workOrderId" INTEGER NOT NULL,
    "partyId" INTEGER NOT NULL,
    "jobworkChallanId" INTEGER,
    "direction" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "vehicleNo" TEXT,
    "notes" TEXT,
    "submittedAt" DATETIME,
    "receivedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "VendorDeliveryChallan_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "VendorWorkOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VendorDeliveryChallan_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "VendorDeliveryChallan_jobworkChallanId_fkey" FOREIGN KEY ("jobworkChallanId") REFERENCES "JobworkChallan" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "VendorDeliveryLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "deliveryId" INTEGER NOT NULL,
    "workOrderLineId" INTEGER NOT NULL,
    "itemId" INTEGER,
    "qty" DECIMAL NOT NULL,
    "qtyAccepted" DECIMAL NOT NULL DEFAULT 0,
    "qtyRejected" DECIMAL NOT NULL DEFAULT 0,
    "notes" TEXT,
    CONSTRAINT "VendorDeliveryLine_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "VendorDeliveryChallan" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VendorDeliveryLine_workOrderLineId_fkey" FOREIGN KEY ("workOrderLineId") REFERENCES "VendorWorkOrderLine" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "VendorDeliveryLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "VendorRejection" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "grnLineId" INTEGER NOT NULL,
    "workOrderLineId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "partyId" INTEGER NOT NULL,
    "warehouseId" INTEGER,
    "qty" DECIMAL NOT NULL,
    "qtyResolved" DECIMAL NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reason" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "VendorRejection_grnLineId_fkey" FOREIGN KEY ("grnLineId") REFERENCES "GrnLine" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "VendorRejection_workOrderLineId_fkey" FOREIGN KEY ("workOrderLineId") REFERENCES "VendorWorkOrderLine" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "VendorRejection_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "VendorRejection_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "VendorRejection_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "VendorRejectionDisposition" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "rejectionId" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "qty" DECIMAL NOT NULL,
    "reason" TEXT NOT NULL,
    "deliveryChallanId" INTEGER,
    "reworkWorkOrderId" INTEGER,
    "createdById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "VendorRejectionDisposition_rejectionId_fkey" FOREIGN KEY ("rejectionId") REFERENCES "VendorRejection" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VendorRejectionDisposition_deliveryChallanId_fkey" FOREIGN KEY ("deliveryChallanId") REFERENCES "VendorDeliveryChallan" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "VendorRejectionDisposition_reworkWorkOrderId_fkey" FOREIGN KEY ("reworkWorkOrderId") REFERENCES "VendorWorkOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_User" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'STAFF',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "departmentId" INTEGER,
    "partyId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "canApproveHsn" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "User_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "User_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_User" ("canApproveHsn", "createdAt", "departmentId", "email", "id", "isActive", "name", "passwordHash", "role") SELECT "canApproveHsn", "createdAt", "departmentId", "email", "id", "isActive", "name", "passwordHash", "role" FROM "User";
DROP TABLE "User";
ALTER TABLE "new_User" RENAME TO "User";
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");
CREATE INDEX "User_partyId_idx" ON "User"("partyId");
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
    CONSTRAINT "GRN_poId_fkey" FOREIGN KEY ("poId") REFERENCES "PurchaseOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "GRN_vendorWorkOrderId_fkey" FOREIGN KEY ("vendorWorkOrderId") REFERENCES "VendorWorkOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "GRN_vendorDeliveryChallanId_fkey" FOREIGN KEY ("vendorDeliveryChallanId") REFERENCES "VendorDeliveryChallan" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "GRN_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_GRN" ("date", "id", "notes", "number", "partyId", "poId", "status", "vehicleNo") SELECT "date", "id", "notes", "number", "partyId", "poId", "status", "vehicleNo" FROM "GRN";
DROP TABLE "GRN";
ALTER TABLE "new_GRN" RENAME TO "GRN";
CREATE UNIQUE INDEX "GRN_number_key" ON "GRN"("number");
CREATE UNIQUE INDEX "GRN_vendorDeliveryChallanId_key" ON "GRN"("vendorDeliveryChallanId");
CREATE INDEX "GRN_vendorWorkOrderId_idx" ON "GRN"("vendorWorkOrderId");
CREATE TABLE "new_GrnLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "grnId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "qty" DECIMAL NOT NULL,
    "qtyAccepted" DECIMAL NOT NULL DEFAULT 0,
    "qtyRejected" DECIMAL NOT NULL DEFAULT 0,
    "rate" DECIMAL,
    "notes" TEXT,
    "poLineId" INTEGER,
    "vendorWorkOrderLineId" INTEGER,
    "vendorDeliveryLineId" INTEGER,
    CONSTRAINT "GrnLine_grnId_fkey" FOREIGN KEY ("grnId") REFERENCES "GRN" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "GrnLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "GrnLine_poLineId_fkey" FOREIGN KEY ("poLineId") REFERENCES "PurchaseOrderLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "GrnLine_vendorWorkOrderLineId_fkey" FOREIGN KEY ("vendorWorkOrderLineId") REFERENCES "VendorWorkOrderLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "GrnLine_vendorDeliveryLineId_fkey" FOREIGN KEY ("vendorDeliveryLineId") REFERENCES "VendorDeliveryLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_GrnLine" ("grnId", "id", "itemId", "notes", "qty", "qtyAccepted", "qtyRejected", "rate") SELECT "grnId", "id", "itemId", "notes", "qty", "qtyAccepted", "qtyRejected", "rate" FROM "GrnLine";
DROP TABLE "GrnLine";
ALTER TABLE "new_GrnLine" RENAME TO "GrnLine";
CREATE INDEX "GrnLine_grnId_idx" ON "GrnLine"("grnId");
CREATE INDEX "GrnLine_vendorWorkOrderLineId_idx" ON "GrnLine"("vendorWorkOrderLineId");
CREATE INDEX "GrnLine_vendorDeliveryLineId_idx" ON "GrnLine"("vendorDeliveryLineId");
CREATE INDEX "GrnLine_poLineId_idx" ON "GrnLine"("poLineId");
CREATE TABLE "new_JobcardOperation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "jobcardId" INTEGER NOT NULL,
    "departmentId" INTEGER,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "processName" TEXT NOT NULL,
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
    CONSTRAINT "JobcardOperation_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_JobcardOperation" ("actualHours", "assignedTo", "completedAt", "estimatedHours", "id", "jobcardId", "machineName", "notes", "processName", "sequence", "startedAt", "status") SELECT "actualHours", "assignedTo", "completedAt", "estimatedHours", "id", "jobcardId", "machineName", "notes", "processName", "sequence", "startedAt", "status" FROM "JobcardOperation";
DROP TABLE "JobcardOperation";
ALTER TABLE "new_JobcardOperation" RENAME TO "JobcardOperation";
CREATE INDEX "JobcardOperation_jobcardId_idx" ON "JobcardOperation"("jobcardId");
CREATE INDEX "JobcardOperation_departmentId_idx" ON "JobcardOperation"("departmentId");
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
    "machineName" TEXT,
    "notes" TEXT,
    "finishedWarehouseId" INTEGER,
    "reworkOfBatchId" INTEGER,
    "reworkReason" TEXT,
    CONSTRAINT "ProductionBatch_jobcardId_fkey" FOREIGN KEY ("jobcardId") REFERENCES "Jobcard" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProductionBatch_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ProductionBatch_bomId_fkey" FOREIGN KEY ("bomId") REFERENCES "Bom" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProductionBatch_finishedWarehouseId_fkey" FOREIGN KEY ("finishedWarehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProductionBatch_reworkOfBatchId_fkey" FOREIGN KEY ("reworkOfBatchId") REFERENCES "ProductionBatch" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_ProductionBatch" ("bomId", "date", "id", "itemId", "jobcardId", "machineName", "notes", "number", "qtyPlanned", "qtyProduced", "qtyRejected", "status") SELECT "bomId", "date", "id", "itemId", "jobcardId", "machineName", "notes", "number", "qtyPlanned", "qtyProduced", "qtyRejected", "status" FROM "ProductionBatch";
DROP TABLE "ProductionBatch";
ALTER TABLE "new_ProductionBatch" RENAME TO "ProductionBatch";
CREATE UNIQUE INDEX "ProductionBatch_number_key" ON "ProductionBatch"("number");
CREATE INDEX "ProductionBatch_reworkOfBatchId_idx" ON "ProductionBatch"("reworkOfBatchId");
CREATE INDEX "ProductionBatch_finishedWarehouseId_idx" ON "ProductionBatch"("finishedWarehouseId");
CREATE TABLE "new_ProductionMaterial" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "batchId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "qtyPlanned" DECIMAL NOT NULL,
    "qtyConsumed" DECIMAL NOT NULL DEFAULT 0,
    "bomItemId" INTEGER,
    "bomPath" TEXT,
    "warehouseId" INTEGER,
    "consumptionReason" TEXT,
    CONSTRAINT "ProductionMaterial_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ProductionBatch" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProductionMaterial_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ProductionMaterial_bomItemId_fkey" FOREIGN KEY ("bomItemId") REFERENCES "BomItem" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProductionMaterial_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_ProductionMaterial" ("batchId", "id", "itemId", "qtyConsumed", "qtyPlanned") SELECT "batchId", "id", "itemId", "qtyConsumed", "qtyPlanned" FROM "ProductionMaterial";
DROP TABLE "ProductionMaterial";
ALTER TABLE "new_ProductionMaterial" RENAME TO "ProductionMaterial";
CREATE INDEX "ProductionMaterial_batchId_idx" ON "ProductionMaterial"("batchId");
CREATE INDEX "ProductionMaterial_bomItemId_idx" ON "ProductionMaterial"("bomItemId");
CREATE INDEX "ProductionMaterial_warehouseId_idx" ON "ProductionMaterial"("warehouseId");
CREATE TABLE "new_JobworkChallan" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "partyId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ISSUED',
    "warehouseId" INTEGER,
    "expectedReturnDate" DATETIME,
    "drawingRef" TEXT,
    "returnNotifiedAt" DATETIME,
    "notes" TEXT,
    "vendorWorkOrderId" INTEGER,
    CONSTRAINT "JobworkChallan_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "JobworkChallan_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "JobworkChallan_vendorWorkOrderId_fkey" FOREIGN KEY ("vendorWorkOrderId") REFERENCES "VendorWorkOrder" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_JobworkChallan" ("date", "drawingRef", "expectedReturnDate", "id", "notes", "number", "partyId", "returnNotifiedAt", "status", "warehouseId") SELECT "date", "drawingRef", "expectedReturnDate", "id", "notes", "number", "partyId", "returnNotifiedAt", "status", "warehouseId" FROM "JobworkChallan";
DROP TABLE "JobworkChallan";
ALTER TABLE "new_JobworkChallan" RENAME TO "JobworkChallan";
CREATE UNIQUE INDEX "JobworkChallan_number_key" ON "JobworkChallan"("number");
CREATE INDEX "JobworkChallan_vendorWorkOrderId_idx" ON "JobworkChallan"("vendorWorkOrderId");
CREATE TABLE "new_JobworkLine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "challanId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "qtySent" DECIMAL NOT NULL,
    "qtyReceived" DECIMAL NOT NULL DEFAULT 0,
    "qtyUsed" DECIMAL NOT NULL DEFAULT 0,
    "qtyRejected" DECIMAL NOT NULL DEFAULT 0,
    "qtyReturned" DECIMAL NOT NULL DEFAULT 0,
    "rejectLocation" TEXT,
    "rate" DECIMAL,
    "vendorWorkOrderLineId" INTEGER,
    CONSTRAINT "JobworkLine_challanId_fkey" FOREIGN KEY ("challanId") REFERENCES "JobworkChallan" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "JobworkLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "JobworkLine_vendorWorkOrderLineId_fkey" FOREIGN KEY ("vendorWorkOrderLineId") REFERENCES "VendorWorkOrderLine" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_JobworkLine" ("challanId", "id", "itemId", "qtyReceived", "qtyRejected", "qtyReturned", "qtySent", "qtyUsed", "rate", "rejectLocation") SELECT "challanId", "id", "itemId", "qtyReceived", "qtyRejected", "qtyReturned", "qtySent", "qtyUsed", "rate", "rejectLocation" FROM "JobworkLine";
DROP TABLE "JobworkLine";
ALTER TABLE "new_JobworkLine" RENAME TO "JobworkLine";
CREATE INDEX "JobworkLine_challanId_idx" ON "JobworkLine"("challanId");
CREATE INDEX "JobworkLine_vendorWorkOrderLineId_idx" ON "JobworkLine"("vendorWorkOrderLineId");
CREATE TABLE "new_Assignment" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "attachmentId" INTEGER NOT NULL,
    "pageNumbers" TEXT,
    "departmentId" INTEGER,
    "assignedById" INTEGER NOT NULL,
    "assignedToId" INTEGER NOT NULL,
    "instructions" TEXT,
    "priority" TEXT NOT NULL DEFAULT 'MEDIUM',
    "dueDate" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'ASSIGNED',
    "assignedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "parentAssignmentId" INTEGER,
    "startedAt" DATETIME,
    "submittedAt" DATETIME,
    "completedAt" DATETIME,
    "completionRemarks" TEXT,
    "reviewedById" INTEGER,
    "reviewedAt" DATETIME,
    "reworkReason" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Assignment_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "Attachment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Assignment_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Assignment_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Assignment_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Assignment_parentAssignmentId_fkey" FOREIGN KEY ("parentAssignmentId") REFERENCES "Assignment" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Assignment_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Assignment" ("assignedAt", "assignedById", "assignedToId", "attachmentId", "completedAt", "completionRemarks", "createdAt", "departmentId", "dueDate", "id", "instructions", "pageNumbers", "parentAssignmentId", "priority", "startedAt", "status", "updatedAt") SELECT "assignedAt", "assignedById", "assignedToId", "attachmentId", "completedAt", "completionRemarks", "createdAt", "departmentId", "dueDate", "id", "instructions", "pageNumbers", "parentAssignmentId", "priority", "startedAt", "status", "updatedAt" FROM "Assignment";
DROP TABLE "Assignment";
ALTER TABLE "new_Assignment" RENAME TO "Assignment";
CREATE INDEX "Assignment_attachmentId_idx" ON "Assignment"("attachmentId");
CREATE INDEX "Assignment_assignedToId_idx" ON "Assignment"("assignedToId");
CREATE INDEX "Assignment_assignedById_idx" ON "Assignment"("assignedById");
CREATE INDEX "Assignment_departmentId_idx" ON "Assignment"("departmentId");
CREATE INDEX "Assignment_status_idx" ON "Assignment"("status");
CREATE INDEX "Assignment_parentAssignmentId_idx" ON "Assignment"("parentAssignmentId");
CREATE INDEX "Assignment_reviewedById_idx" ON "Assignment"("reviewedById");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "JobcardOperationAssignee_userId_status_idx" ON "JobcardOperationAssignee"("userId", "status");

-- CreateIndex
CREATE INDEX "JobcardOperationAssignee_operationId_status_idx" ON "JobcardOperationAssignee"("operationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "JobcardOperationAssignee_operationId_userId_key" ON "JobcardOperationAssignee"("operationId", "userId");

-- CreateIndex
CREATE INDEX "JobcardOperationTaskEvent_taskId_createdAt_idx" ON "JobcardOperationTaskEvent"("taskId", "createdAt");

-- CreateIndex
CREATE INDEX "AssignmentEvent_assignmentId_createdAt_idx" ON "AssignmentEvent"("assignmentId", "createdAt");

-- CreateIndex
CREATE INDEX "AssignmentEvent_actorId_idx" ON "AssignmentEvent"("actorId");

-- CreateIndex
CREATE UNIQUE INDEX "VendorWorkOrder_number_key" ON "VendorWorkOrder"("number");

-- CreateIndex
CREATE INDEX "VendorWorkOrder_partyId_status_idx" ON "VendorWorkOrder"("partyId", "status");

-- CreateIndex
CREATE INDEX "VendorWorkOrder_jobcardId_idx" ON "VendorWorkOrder"("jobcardId");

-- CreateIndex
CREATE INDEX "VendorWorkOrder_assignmentId_idx" ON "VendorWorkOrder"("assignmentId");

-- CreateIndex
CREATE INDEX "VendorWorkOrder_departmentId_idx" ON "VendorWorkOrder"("departmentId");

-- CreateIndex
CREATE INDEX "VendorWorkOrder_poId_idx" ON "VendorWorkOrder"("poId");

-- CreateIndex
CREATE INDEX "VendorWorkOrder_parentWorkOrderId_idx" ON "VendorWorkOrder"("parentWorkOrderId");

-- CreateIndex
CREATE INDEX "VendorWorkOrderLine_workOrderId_idx" ON "VendorWorkOrderLine"("workOrderId");

-- CreateIndex
CREATE INDEX "VendorWorkOrderLine_itemId_idx" ON "VendorWorkOrderLine"("itemId");

-- CreateIndex
CREATE INDEX "VendorWorkOrderLine_poLineId_idx" ON "VendorWorkOrderLine"("poLineId");

-- CreateIndex
CREATE INDEX "VendorWorkOrderLine_warehouseId_idx" ON "VendorWorkOrderLine"("warehouseId");

-- CreateIndex
CREATE UNIQUE INDEX "VendorDeliveryChallan_number_key" ON "VendorDeliveryChallan"("number");

-- CreateIndex
CREATE INDEX "VendorDeliveryChallan_workOrderId_direction_idx" ON "VendorDeliveryChallan"("workOrderId", "direction");

-- CreateIndex
CREATE INDEX "VendorDeliveryChallan_partyId_status_idx" ON "VendorDeliveryChallan"("partyId", "status");

-- CreateIndex
CREATE INDEX "VendorDeliveryChallan_jobworkChallanId_idx" ON "VendorDeliveryChallan"("jobworkChallanId");

-- CreateIndex
CREATE INDEX "VendorDeliveryLine_deliveryId_idx" ON "VendorDeliveryLine"("deliveryId");

-- CreateIndex
CREATE INDEX "VendorDeliveryLine_workOrderLineId_idx" ON "VendorDeliveryLine"("workOrderLineId");

-- CreateIndex
CREATE INDEX "VendorDeliveryLine_itemId_idx" ON "VendorDeliveryLine"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "VendorRejection_number_key" ON "VendorRejection"("number");

-- CreateIndex
CREATE UNIQUE INDEX "VendorRejection_grnLineId_key" ON "VendorRejection"("grnLineId");

-- CreateIndex
CREATE INDEX "VendorRejection_partyId_status_idx" ON "VendorRejection"("partyId", "status");

-- CreateIndex
CREATE INDEX "VendorRejection_workOrderLineId_idx" ON "VendorRejection"("workOrderLineId");

-- CreateIndex
CREATE INDEX "VendorRejection_itemId_idx" ON "VendorRejection"("itemId");

-- CreateIndex
CREATE INDEX "VendorRejectionDisposition_rejectionId_createdAt_idx" ON "VendorRejectionDisposition"("rejectionId", "createdAt");

-- CreateIndex
CREATE INDEX "VendorRejectionDisposition_deliveryChallanId_idx" ON "VendorRejectionDisposition"("deliveryChallanId");

-- CreateIndex
CREATE INDEX "VendorRejectionDisposition_reworkWorkOrderId_idx" ON "VendorRejectionDisposition"("reworkWorkOrderId");

-- CreateIndex
CREATE INDEX "BomItem_itemId_idx" ON "BomItem"("itemId");
