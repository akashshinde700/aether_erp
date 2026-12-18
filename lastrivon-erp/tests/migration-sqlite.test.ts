import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

const prismaDir = path.resolve(__dirname, "..", "prisma");
const migrationsDir = path.join(prismaDir, "migrations");
const schemaPath = path.join(prismaDir, "schema.prisma");
const fixturesDir = path.join(prismaDir, "fixtures", "uploads");

describe("SQLite baseline migration & PDF fixtures", () => {
  it("applies every migration cleanly with foreign keys enabled and matches every Prisma model", () => {
    const migrationFiles = fs.readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(migrationsDir, entry.name, "migration.sql"))
      .filter((file) => fs.existsSync(file))
      .sort();
    assert.ok(migrationFiles.length >= 2, "Expected baseline and manufacturing workflow migrations");
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      for (const file of migrationFiles) db.exec(fs.readFileSync(file, "utf8"));

      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]
      ).map((r) => r.name);
      const schema = fs.readFileSync(schemaPath, "utf8");
      const models = [...schema.matchAll(/^model\s+(\w+)\s+\{/gm)].map((m) => m[1]);
      assert.ok(models.length >= 73, "Expected the new manufacturing workflow models");
      assert.equal(tables.length, models.length);
      for (const m of models) {
        assert.ok(tables.includes(m), `Missing table ${m} in baseline migration`);
      }

      const assignmentCols = (db.prepare("PRAGMA table_info('Assignment')").all() as { name: string }[]).map((c) => c.name);
      assert.ok(assignmentCols.includes("parentAssignmentId"), "Assignment.parentAssignmentId missing");
      assert.ok(assignmentCols.includes("submittedAt"), "Assignment review submission field missing");
      assert.ok(assignmentCols.includes("reworkReason"), "Assignment rework reason missing");

      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
      assert.ok(indexes.length >= 82, `Expected >= 82 indexes, got ${indexes.length}`);

      const integrity = db.prepare("PRAGMA integrity_check;").get() as { integrity_check: string };
      assert.equal(integrity.integrity_check, "ok");
      const fkErrors = db.prepare("PRAGMA foreign_key_check;").all();
      assert.equal(fkErrors.length, 0);
    } finally {
      db.close();
    }
  });

  it("includes every PDF referenced by pdf_manifest.json with valid PDF magic bytes", () => {
    const manifestPath = path.join(fixturesDir, "pdf_manifest.json");
    assert.ok(fs.existsSync(manifestPath), "pdf_manifest.json missing");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      storedName: string;
      filename: string;
      size: number;
    }[];
    assert.equal(manifest.length, 7);
    for (const entry of manifest) {
      const full = path.join(fixturesDir, entry.storedName);
      assert.ok(fs.existsSync(full), `Missing fixture PDF ${entry.storedName}`);
      const buf = fs.readFileSync(full);
      assert.equal(buf.subarray(0, 5).toString("ascii"), "%PDF-");
      assert.equal(buf.byteLength, entry.size);
    }
  });
});
