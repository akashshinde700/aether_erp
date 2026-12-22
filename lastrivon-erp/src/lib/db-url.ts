import path from "node:path";

/**
 * SQLite URL resolution shared by the runtime client (`src/lib/db.ts`) and the
 * Prisma CLI config (`prisma.config.ts`).
 *
 * Prisma CLI resolves relative SQLite URLs from `prisma/`; the libSQL driver
 * adapter resolves them from the process cwd. Relative `file:` URLs are
 * therefore anchored to `<cwd>/prisma` so both agree on the same database file.
 */
export function adapterDatabaseUrl(configured = process.env.DATABASE_URL?.trim() || "file:./dev.db"): string {
  if (!configured.startsWith("file:")) return configured;
  const filename = configured.slice("file:".length);
  if (filename.startsWith("./") || filename.startsWith("../")) {
    return `file:${path.resolve(process.cwd(), "prisma", filename)}`;
  }
  return configured;
}
