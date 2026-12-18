import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

const prismaDir = path.resolve(__dirname, "..", "prisma");
const migrationSqlPath = path.join(prismaDir, "migrations", "20261217000000_init", "migration.sql");
const schemaPath = path.join(prismaDir, "schema.prisma");
const fixturesDir = path.join(prismaDir, "fixtures", "uploads");

describe("SQLite baseline migration & PDF fixtures", () => {
  it("applies cleanly with foreign keys enabled and matches all 64 Prisma models", () => {
    const sql = fs.readFileSync(migrationSqlPath, "utf8");
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(sql);

      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]
      ).map((r) => r.name);
      assert.equal(tables.length, 64);

      const schema = fs.readFileSync(schemaPath, "utf8");
      const models = [...schema.matchAll(/^model\s+(\w+)\s+\{/gm)].map((m) => m[1]);
      assert.equal(models.length, 64);
      for (const m of models) {
        assert.ok(tables.includes(m), `Missing table ${m} in baseline migration`);
      }

      const assignmentCols = (db.prepare("PRAGMA table_info('Assignment')").all() as { name: string }[]).map((c) => c.name);
      assert.ok(assignmentCols.includes("parentAssignmentId"), "Assignment.parentAssignmentId missing");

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
