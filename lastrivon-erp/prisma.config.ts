import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "prisma/config";

// Prisma 6 skips automatic .env loading once prisma.config.ts is present.
// Load .env via Node 20.12+/22's built-in loader when present (without adding dotenv).
const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  const proc = process as NodeJS.Process & { loadEnvFile?: (file?: string) => void };
  proc.loadEnvFile?.(envPath);
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
});
