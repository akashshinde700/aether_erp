import { readFile } from "node:fs/promises";
import path from "node:path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

async function buildVersion() {
  const configured = process.env.APP_BUILD_ID || process.env.VERCEL_GIT_COMMIT_SHA || process.env.GITHUB_SHA;
  if (configured) return configured.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 80) || "build";
  try {
    return (await readFile(path.join(process.cwd(), ".next", "BUILD_ID"), "utf8")).trim();
  } catch {
    return "dev";
  }
}

export async function GET() {
  const source = await readFile(path.join(process.cwd(), "public", "sw.js"), "utf8");
  const script = source.replaceAll("__APP_BUILD_ID__", await buildVersion());
  return new Response(script, {
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      "Service-Worker-Allowed": "/",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
