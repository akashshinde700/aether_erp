import path from "node:path";
import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaLibSQL } from "@prisma/adapter-libsql";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

/** Prisma resolves relative SQLite paths from prisma/; libSQL uses cwd. */
export function adapterDatabaseUrl(configured = process.env.DATABASE_URL?.trim() || "file:./dev.db"): string {
  if (!configured.startsWith("file:")) return configured;
  const filename = configured.slice("file:".length);
  if (filename.startsWith("./") || filename.startsWith("../")) {
    return `file:${path.resolve(process.cwd(), "prisma", filename)}`;
  }
  return configured;
}

function createClient(): PrismaClient {
  // schema.prisma pins Prisma's client engine. Driver adapters are required for
  // that engine in Node.js; PrismaLibSQL is Prisma's official SQLite adapter.
  return new PrismaClient({ adapter: new PrismaLibSQL({ url: adapterDatabaseUrl() }) });
}

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

/** Either the root PrismaClient or a scoped transaction client. */
export type DbClient = PrismaClient | Prisma.TransactionClient;

export default prisma;
