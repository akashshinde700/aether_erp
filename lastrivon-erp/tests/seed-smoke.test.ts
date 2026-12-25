import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { checkGstin } from "../src/lib/partyMaster";

const appDir = path.resolve(__dirname, "..");

/**
 * End-to-end seed smoke test: applies every migration to a fresh temp database
 * and runs the real `prisma/seed.ts` script (same entry as `npm run db:seed`),
 * then asserts the demo dataset materialized and the ledger balances.
 *
 * This is the regression gate for schema/seed drift — e.g. a migration that
 * drops a table the seed still writes to (broke CI in PR #17).
 */
it("migrations + demo seed run cleanly against a fresh database", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seed-smoke-"));
  const dbPath = path.join(dir, "seed.db");
  const url = `file:${dbPath}`;
  try {
    // 1. Apply all migrations exactly as prisma/migrations defines them.
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys = ON;");
    const migrationsDir = path.join(appDir, "prisma", "migrations");
    const files = fs
      .readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(migrationsDir, entry.name, "migration.sql"))
      .filter((file) => fs.existsSync(file))
      .sort();
    assert.ok(files.length >= 2, "expected baseline + follow-up migrations");
    for (const file of files) db.exec(fs.readFileSync(file, "utf8"));
    db.close();

    // 2. Run the real seed script the same way `npm run db:seed` does.
    // Run tsx's CLI through node directly: node_modules/.bin/tsx is a shell shim that
    // spawnSync cannot execute on Windows.
    const tsxCli = path.join(appDir, "node_modules", "tsx", "dist", "cli.mjs");
    const result = spawnSync(process.execPath, [tsxCli, "prisma/seed.ts"], {
      cwd: appDir,
      env: { ...process.env, DATABASE_URL: url, NODE_ENV: "test" },
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(
      result.status,
      0,
      `seed exited ${result.status}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
    );
    const seededAt = Date.now();

    // 3. Assert key tables actually contain data and the ledger balances.
    const check = new DatabaseSync(dbPath);
    try {
      const count = (table: string): number =>
        (check.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number }).c;
      assert.ok(count("User") >= 7, `expected >= 7 seeded users, got ${count("User")}`);
      assert.ok(count("Account") >= 13, `expected seeded chart of accounts, got ${count("Account")}`);
      assert.ok(count("Item") > 0, "expected seeded items");
      assert.ok(count("SalesInvoice") > 0, "expected seeded invoices");
      assert.ok(count("StockLedger") > 0, "expected seeded stock movements");
      assert.ok(count("JournalEntry") > 0, "expected seeded journal entries");
      const totals = check
        .prepare(
          "SELECT ROUND(SUM(totalDebit), 2) AS d, ROUND(SUM(totalCredit), 2) AS cr FROM JournalEntry WHERE status = 'POSTED'",
        )
        .get() as { d: number; cr: number };
      assert.ok(totals.d > 0, "expected non-zero posted journal totals");
      assert.equal(totals.d, totals.cr, "seeded journal debits must equal credits");

      // 4. Demo-data hygiene: the drawings block ran, every GSTIN has a valid check digit and
      // nothing is stamped after the seed finished (an IST "today 09:15" event must not be ahead).
      const manifest = JSON.parse(fs.readFileSync(path.join(appDir, "prisma", "fixtures", "uploads", "pdf_manifest.json"), "utf8")) as { storedName: string; filename: string; pages: number }[];
      assert.ok(count("Attachment") >= manifest.length, `expected ${manifest.length} drawing attachments, got ${count("Attachment")}`);
      assert.ok(count("Assignment") >= 11, `expected 11 drawing assignments, got ${count("Assignment")}`);
      // The seed stores each drawing's page count (from the manifest), so no page view has to write it.
      for (const m of manifest) {
        const rows = check.prepare("SELECT pageCount FROM Attachment WHERE storedName = ?").all(m.storedName) as { pageCount: number | null }[];
        assert.ok(rows.length > 0, `${m.filename} is attached`);
        for (const r of rows) assert.equal(r.pageCount, m.pages, `${m.filename} pageCount`);
      }
      const gstins = check
        .prepare(
          "SELECT gstin AS g FROM Company WHERE gstin IS NOT NULL UNION ALL SELECT gstin FROM Party WHERE gstin IS NOT NULL" +
            " UNION ALL SELECT fromGstin FROM EwayBill WHERE fromGstin <> 'URP' UNION ALL SELECT toGstin FROM EwayBill WHERE toGstin <> 'URP'" +
            // transporter GSTINs (a TRANSIN has its own format), ship-to and warehouse GSTINs
            " UNION ALL SELECT transporterId FROM EwayBill WHERE transporterId GLOB '[0-9][0-9]*' AND length(transporterId) = 15" +
            " UNION ALL SELECT shipGstin FROM Party WHERE shipGstin IS NOT NULL UNION ALL SELECT gstin FROM Warehouse WHERE gstin IS NOT NULL",
        )
        .all() as { g: string }[];
      assert.ok(gstins.length > 0, "expected seeded GSTINs");
      for (const { g } of gstins) assert.ok(checkGstin(g).ok, `seeded GSTIN ${g} fails the check digit`);
      // Lots never hold more than the stock ledger (a document that took stock out without its lot
      // allocation, like the round-3 dispatch DC-26-00006 once did, leaves the lots ahead of it).
      const lotsAhead = check
        .prepare(
          "WITH l AS (SELECT itemId, warehouseId, SUM(qtyIn - qtyOut) AS q FROM LotMovement WHERE lotId IS NOT NULL AND warehouseId IS NOT NULL GROUP BY itemId, warehouseId)," +
            " s AS (SELECT itemId, warehouseId, SUM(qtyIn - qtyOut) AS q FROM StockLedger GROUP BY itemId, warehouseId)" +
            " SELECT i.code AS item, w.code AS wh, ROUND(l.q, 3) AS lots, ROUND(COALESCE(s.q, 0), 3) AS ledger FROM l" +
            " JOIN Item i ON i.id = l.itemId JOIN Warehouse w ON w.id = l.warehouseId" +
            " LEFT JOIN s ON s.itemId = l.itemId AND s.warehouseId = l.warehouseId WHERE l.q > COALESCE(s.q, 0) + 0.0005",
        )
        .all() as { item: string; wh: string; lots: number; ledger: number }[];
      assert.deepEqual(lotsAhead, [], "lot balances above the stock ledger (a dispatch or issue without its lot allocation)");
      const tables = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
      for (const { name } of tables) {
        const columns = check.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[];
        if (!columns.some((c) => c.name === "createdAt")) continue;
        for (const { v } of check.prepare(`SELECT createdAt AS v FROM "${name}" WHERE createdAt IS NOT NULL`).all() as { v: string | number }[]) {
          const at = typeof v === "number" ? v : Date.parse(v);
          assert.ok(at <= seededAt, `${name}.createdAt ${v} is after the seed finished`);
        }
      }
    } finally {
      check.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
