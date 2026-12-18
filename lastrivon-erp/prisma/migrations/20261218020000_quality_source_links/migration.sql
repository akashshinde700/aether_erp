-- Nullable typed QC source links preserve legacy refType/refNo payloads while
-- allowing row-scoped authorization and durable source reconciliation.
ALTER TABLE "QualityCheck" ADD COLUMN "jobcardId" INTEGER REFERENCES "Jobcard"("id") ON DELETE SET NULL;
ALTER TABLE "QualityCheck" ADD COLUMN "grnId" INTEGER REFERENCES "GRN"("id") ON DELETE SET NULL;
ALTER TABLE "QualityCheck" ADD COLUMN "productionBatchId" INTEGER REFERENCES "ProductionBatch"("id") ON DELETE SET NULL;

CREATE INDEX "QualityCheck_jobcardId_idx" ON "QualityCheck"("jobcardId");
CREATE INDEX "QualityCheck_grnId_idx" ON "QualityCheck"("grnId");
CREATE INDEX "QualityCheck_productionBatchId_idx" ON "QualityCheck"("productionBatchId");
