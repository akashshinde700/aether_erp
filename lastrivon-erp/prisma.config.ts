import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "prisma/config";
import { PrismaLibSQL } from "@prisma/adapter-libsql";
import { adapterDatabaseUrl } from "./src/lib/db-url";

// Prisma 6 skips automatic .env loading once prisma.config.ts is present.
const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  const proc = process as NodeJS.Process & { loadEnvFile?: (file?: string) => void };
  proc.loadEnvFile?.(envPath);
}

export default defineConfig({
  experimental: { adapter: true },
  schema: "prisma/schema.prisma",
  // Official packaged WASM schema engine: no native engine download is needed.
  // PrismaLibSQL is also a migration-aware adapter factory, not only a runtime adapter.
  engine: "js",
  adapter: async () => new PrismaLibSQL({ url: adapterDatabaseUrl() }),
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
});
