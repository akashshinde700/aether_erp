// Deep Hinglish run ke sabse screenshots: real UI par login karke har bade
// module ki screen capture karta hai (evidence ke liye, koi form submit nahi).
// Usage:
//   BASE_URL=http://localhost:3000 CHROME_PATH=/path/to/chromium \
//   node e2e/deep-run-screenshots.mjs [outDir]
// Default outDir: ../download/playwright-deep-run-2026-12-26 (repo root se)
import { chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || path.join(here, "../../download/playwright-deep-run-2026-12-26"));
fs.mkdirSync(out, { recursive: true });

const ADMIN = [process.env.E2E_ADMIN_EMAIL || "admin@shreeforge.example.com", process.env.E2E_ADMIN_PASSWORD || "forge123"];
const VENDOR = [process.env.E2E_VENDOR_EMAIL || "vendor.s0001@shreeforge.example.com", process.env.E2E_VENDOR_PASSWORD || "vendor123"];

const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {}
);
async function login(page, [email, password]) {
  await page.goto(`${BASE}/login`, { timeout: 90000 });
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30000 }),
    page.getByRole("button", { name: /sign in|log in/i }).click(),
  ]);
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
}
async function shot(page, name) {
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(out, `${name}.png`) });
  console.log(`shot ${name}  @ ${new URL(page.url()).pathname}`);
}

const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
await page.goto(`${BASE}/login`, { timeout: 90000 });
await shot(page, "01-login");
await login(page, ADMIN);
const pages = [
  ["02-home-dashboard", "/home"],
  ["03-crm-dashboard", "/crm"],
  ["04-parties", "/parties"],
  ["05-items", "/items"],
  ["06-quotations", "/quotations"],
  ["07-sales-orders", "/sales-orders"],
  ["08-invoices", "/invoices"],
  ["09-jobcards", "/jobcards"],
  ["10-production", "/production"],
  ["11-quality", "/quality"],
  ["12-reports-trial-balance", "/reports/trial-balance"],
  ["13-gst-returns", "/gst-returns"],
  ["14-purchase-orders", "/purchase-orders"],
  ["15-grn", "/grn"],
];
for (const [name, route] of pages) {
  await page.goto(BASE + route, { timeout: 90000 }).catch((e) => console.log(`WARN ${route}: ${e.message.split("\n")[0]}`));
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  await shot(page, name);
}
// Vendor apne portal par (internal dashboard nahi dikhta)
const vctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const vpage = await vctx.newPage();
await login(vpage, VENDOR);
await vpage.waitForTimeout(800);
await shot(vpage, "16-vendor-portal");
await browser.close();
console.log(`done -> ${out}`);
