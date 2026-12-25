import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { PrismaLibSQL } from "@prisma/adapter-libsql";
import { createClient, type Client as LibSqlClient } from "@libsql/client";

export type TestDb = {
  prisma: PrismaClient;
  raw: LibSqlClient;
  url: string;
  cleanup: () => Promise<void>;
};

/**
 * Real migrated SQLite for service integration tests. The schema-pinned client
 * engine uses Prisma's official libSQL driver adapter. No app source is modified.
 */
export async function setupPrismaTestDb(): Promise<TestDb> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aether-erp-test-"));
  const filename = path.join(directory, "test.db");
  const url = `file:${filename}`;
  process.env.DATABASE_URL = url;
  const raw = createClient({ url });
  const migrations = path.resolve(process.cwd(), "prisma", "migrations");
  const files = fs.readdirSync(migrations, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(migrations, entry.name, "migration.sql"))
    .filter((file) => fs.existsSync(file))
    .sort();
  for (const file of files) await raw.executeMultiple(fs.readFileSync(file, "utf8"));
  await raw.execute("PRAGMA foreign_keys = ON");

  // schema.prisma pins the client engine, which requires a driver adapter.
  const prisma = new PrismaClient({ adapter: new PrismaLibSQL({ url }) });
  // db.ts intentionally reads this same global in development. Set it before
  // dynamically importing any application service in the test file.
  (globalThis as unknown as { prisma?: PrismaClient }).prisma = prisma;
  await prisma.$executeRawUnsafe("PRAGMA foreign_keys = ON");

  return {
    prisma,
    raw,
    url,
    cleanup: async () => {
      await prisma.$disconnect();
      raw.close();
      delete (globalThis as unknown as { prisma?: PrismaClient }).prisma;
      try {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch (error) {
        // Windows keeps the libsql file handle locked until the process exits; the temp
        // directory is left for the OS to clean rather than failing the test.
        if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
      }
    },
  };
}

export async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${String(body.error ?? "request failed")}`);
  return body;
}
