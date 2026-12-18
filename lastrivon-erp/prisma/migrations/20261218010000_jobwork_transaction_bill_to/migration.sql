-- Optional transaction spine for Inward -> Jobcard -> Outward -> Billing.
-- Existing rows remain valid: every new document link is nullable.

CREATE TABLE "JobworkTransaction" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "inwardPartyId" INTEGER NOT NULL,
    "outwardPartyId" INTEGER NOT NULL,
    "billToPartyId" INTEGER NOT NULL,
    "originalBillToPartyId" INTEGER NOT NULL,
    "notes" TEXT,
    "cancelledAt" DATETIME,
    "cancellationReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "JobworkTransaction_inwardPartyId_fkey" FOREIGN KEY ("inwardPartyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "JobworkTransaction_outwardPartyId_fkey" FOREIGN KEY ("outwardPartyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "JobworkTransaction_billToPartyId_fkey" FOREIGN KEY ("billToPartyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "JobworkTransaction_originalBillToPartyId_fkey" FOREIGN KEY ("originalBillToPartyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "JobworkTransaction_number_key" ON "JobworkTransaction"("number");
CREATE INDEX "JobworkTransaction_inwardPartyId_idx" ON "JobworkTransaction"("inwardPartyId");
CREATE INDEX "JobworkTransaction_outwardPartyId_idx" ON "JobworkTransaction"("outwardPartyId");
CREATE INDEX "JobworkTransaction_billToPartyId_idx" ON "JobworkTransaction"("billToPartyId");
CREATE INDEX "JobworkTransaction_date_idx" ON "JobworkTransaction"("date");

CREATE TABLE "BillToShift" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "transactionId" INTEGER NOT NULL,
    "fromPartyId" INTEGER NOT NULL,
    "toPartyId" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "requestedById" INTEGER,
    "confirmedById" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" DATETIME,
    "cancelledAt" DATETIME,
    "cancellationReason" TEXT,
    CONSTRAINT "BillToShift_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "JobworkTransaction" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BillToShift_fromPartyId_fkey" FOREIGN KEY ("fromPartyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "BillToShift_toPartyId_fkey" FOREIGN KEY ("toPartyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "BillToShift_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "BillToShift_confirmedById_fkey" FOREIGN KEY ("confirmedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "BillToShift_transactionId_createdAt_idx" ON "BillToShift"("transactionId", "createdAt");
CREATE INDEX "BillToShift_status_idx" ON "BillToShift"("status");

ALTER TABLE "CustomerMaterialMovement" ADD COLUMN "transactionId" INTEGER REFERENCES "JobworkTransaction"("id") ON DELETE SET NULL;
ALTER TABLE "CustomerMaterialMovement" ADD COLUMN "inwardMovementId" INTEGER REFERENCES "CustomerMaterialMovement"("id") ON DELETE SET NULL;
ALTER TABLE "CustomerMaterialMovement" ADD COLUMN "itemId" INTEGER REFERENCES "Item"("id") ON DELETE SET NULL;
ALTER TABLE "CustomerMaterialMovement" ADD COLUMN "lotBatchNo" TEXT;
CREATE INDEX "CustomerMaterialMovement_transactionId_idx" ON "CustomerMaterialMovement"("transactionId");
CREATE INDEX "CustomerMaterialMovement_inwardMovementId_idx" ON "CustomerMaterialMovement"("inwardMovementId");
CREATE INDEX "CustomerMaterialMovement_itemId_lotBatchNo_idx" ON "CustomerMaterialMovement"("itemId", "lotBatchNo");

ALTER TABLE "Jobcard" ADD COLUMN "transactionId" INTEGER REFERENCES "JobworkTransaction"("id") ON DELETE SET NULL;
ALTER TABLE "Jobcard" ADD COLUMN "inwardMovementId" INTEGER REFERENCES "CustomerMaterialMovement"("id") ON DELETE SET NULL;
ALTER TABLE "Jobcard" ADD COLUMN "lotBatchNo" TEXT;
CREATE INDEX "Jobcard_transactionId_idx" ON "Jobcard"("transactionId");
CREATE INDEX "Jobcard_inwardMovementId_idx" ON "Jobcard"("inwardMovementId");

ALTER TABLE "DispatchChallan" ADD COLUMN "transactionId" INTEGER REFERENCES "JobworkTransaction"("id") ON DELETE SET NULL;
ALTER TABLE "DispatchChallan" ADD COLUMN "jobcardId" INTEGER REFERENCES "Jobcard"("id") ON DELETE SET NULL;
CREATE INDEX "DispatchChallan_transactionId_idx" ON "DispatchChallan"("transactionId");
CREATE INDEX "DispatchChallan_jobcardId_idx" ON "DispatchChallan"("jobcardId");

ALTER TABLE "SalesInvoice" ADD COLUMN "transactionId" INTEGER REFERENCES "JobworkTransaction"("id") ON DELETE SET NULL;
ALTER TABLE "SalesInvoice" ADD COLUMN "jobcardId" INTEGER REFERENCES "Jobcard"("id") ON DELETE SET NULL;
ALTER TABLE "SalesInvoice" ADD COLUMN "billToShiftId" INTEGER REFERENCES "BillToShift"("id") ON DELETE SET NULL;
CREATE INDEX "SalesInvoice_transactionId_idx" ON "SalesInvoice"("transactionId");
CREATE INDEX "SalesInvoice_jobcardId_idx" ON "SalesInvoice"("jobcardId");
