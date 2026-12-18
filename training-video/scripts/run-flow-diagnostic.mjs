// Diagnostic runner for the repository's existing E2E steps.
// It never starts a server and must only be pointed at a disposable BASE_URL.
// Usage: BASE_URL=http://127.0.0.1:3100 node training-video/scripts/run-flow-diagnostic.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("../../lastrivon-erp/node_modules/@playwright/test");
const { steps } = await import("../../lastrivon-erp/e2e/flow.mjs");
const { autoConfirm, hooks } = await import("../../lastrivon-erp/e2e/lib.mjs");
if (!process.env.BASE_URL || !/127\.0\.0\.1|localhost/.test(process.env.BASE_URL)) {
  throw new Error("Set BASE_URL to an explicit local disposable training server");
}
if (process.env.ALLOW_MUTATING_DIAGNOSTIC !== "YES") {
  throw new Error("Set ALLOW_MUTATING_DIAGNOSTIC=YES only after backing up the disposable DB");
}
let executablePath = process.env.CHROMIUM_EXECUTABLE || undefined;
let args = ["--no-sandbox", "--disable-dev-shm-usage"];
if (process.env.SPARTICUZ_CHROMIUM_MODULE) {
  const chromiumPackage = (await import(pathToFileURL(path.resolve(process.env.SPARTICUZ_CHROMIUM_MODULE)).href)).default;
  executablePath = await chromiumPackage.executablePath(); args = chromiumPackage.args;
}
const browser = await chromium.launch({ executablePath, headless: true, args });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
autoConfirm(page);
const out = process.env.FLOW_RESULT_OUT || "/tmp/aether-flow-diagnostic.json";
const results = [];
const started = Date.now();
for (const step of steps) {
  const began = Date.now();
  try {
    await hooks.step(step);
    await step.run(page);
    results.push({ id: step.id, module: step.module, title: step.title, ok: true, seconds: (Date.now() - began) / 1000, url: page.url() });
    console.log(`OK ${step.id} ${((Date.now() - began) / 1000).toFixed(1)}s`);
  } catch (error) {
    results.push({ id: step.id, module: step.module, title: step.title, ok: false, seconds: (Date.now() - began) / 1000, url: page.url(), error: error.message.split("\n").slice(0, 8).join("\n") });
    console.log(`FAIL ${step.id}: ${error.message.split("\n")[0]}`);
    const dir = process.env.FLOW_FAILURE_SCREENSHOT_DIR;
    if (dir) { fs.mkdirSync(dir, { recursive: true }); await page.screenshot({ path: path.join(dir, `${step.id}.png`), fullPage: true }).catch(() => {}); }
    if (!process.env.CONTINUE) break;
  }
  fs.writeFileSync(out, JSON.stringify({ baseUrl: process.env.BASE_URL, startedAt: new Date(started).toISOString(), results }, null, 2));
}
await browser.close();
console.log(`Wrote ${out}; ${results.filter((r) => r.ok).length}/${results.length} steps passed`);
process.exitCode = results.some((r) => !r.ok) ? 1 : 0;
