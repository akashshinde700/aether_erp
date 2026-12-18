-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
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
    CONSTRAINT "JobworkChallan_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "JobworkChallan_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_JobworkChallan" ("date", "drawingRef", "expectedReturnDate", "id", "notes", "number", "partyId", "returnNotifiedAt", "status") SELECT "date", "drawingRef", "expectedReturnDate", "id", "notes", "number", "partyId", "returnNotifiedAt", "status" FROM "JobworkChallan";
DROP TABLE "JobworkChallan";
ALTER TABLE "new_JobworkChallan" RENAME TO "JobworkChallan";
CREATE UNIQUE INDEX "JobworkChallan_number_key" ON "JobworkChallan"("number");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

