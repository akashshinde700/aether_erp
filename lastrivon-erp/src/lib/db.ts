import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaLibSQL } from "@prisma/adapter-libsql";
import { adapterDatabaseUrl } from "./db-url";

export { adapterDatabaseUrl } from "./db-url";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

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
