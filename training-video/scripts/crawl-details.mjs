// Read-only detail/print crawl using existing record IDs from DETAIL_IDS_FILE.
// LOGIN_JSON='["email","password"]'; BASE_URL and browser options match crawl-ui.mjs.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium: playwright } = require("../../lastrivon-erp/node_modules/@playwright/test");
const root = path.resolve(import.meta.dirname, "../..");
const base = process.env.BASE_URL || "http://127.0.0.1:3100";
const [email, password] = JSON.parse(process.env.LOGIN_JSON || "[]");
const ids = JSON.parse(fs.readFileSync(process.env.DETAIL_IDS_FILE || "/tmp/aether-detail-ids.json", "utf8"));
const output = process.env.UI_INVENTORY_OUT || "/tmp/aether-detail-inventory.json";
const screenshotDir = process.env.SCREENSHOT_DIR || "";
let executablePath = process.env.CHROMIUM_EXECUTABLE || undefined;
let args = ["--no-sandbox", "--disable-dev-shm-usage"];
if (process.env.SPARTICUZ_CHROMIUM_MODULE) {
  const chromium = (await import(pathToFileURL(path.resolve(process.env.SPARTICUZ_CHROMIUM_MODULE)).href)).default;
  executablePath = await chromium.executablePath(); args = chromium.args;
}
const browser = await playwright.launch({ executablePath, headless: true, args });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.goto(base + "/login", { waitUntil: "load" });
await page.waitForTimeout(350);
await page.locator("input[type=email]").fill(email);
await page.locator("input[type=password]").fill(password);
await Promise.all([page.waitForURL((url) => !url.pathname.startsWith("/login")), page.locator("button[type=submit]").click()]);
const source = JSON.parse(fs.readFileSync(path.join(root, "training-video/source-inventory.json"), "utf8"));
const templates = source.routes.map((r) => r.route).filter((route) => route.includes("["));
const results = [];
for (const template of templates) {
  const baseRoute = template.slice(0, template.indexOf("[")).replace(/\/$/, "");
  const key = baseRoute.slice(1);
  const id = ids[key];
  const suffix = template.slice(template.indexOf("]") + 1);
  if (!id) { results.push({ template, skipped: "No existing demo record" }); continue; }
  const route = `${baseRoute}/${id}${suffix}`;
  try {
    const response = await page.goto(base + route, { waitUntil: "load", timeout: 30000 });
    await page.waitForTimeout(250);
    const main = page.locator("main");
    const scope = (await main.count()) ? main : page.locator("body");
    const item = {
      template, requested: route, status: response?.status() ?? 0, finalPath: new URL(page.url()).pathname,
      heading: await page.locator("h1").first().innerText().catch(() => ""),
      text: (await scope.innerText().catch(() => "")).slice(0, 10000),
      buttons: await scope.locator("button:visible").evaluateAll((els) => els.map((el) => ({ text: el.innerText.trim(), aria: el.getAttribute("aria-label") || "", disabled: el.disabled }))),
      fields: await scope.locator("input:visible, select:visible, textarea:visible").evaluateAll((els) => els.map((el) => ({ tag: el.tagName.toLowerCase(), type: el.type || "", required: el.required, label: (el.closest("label")?.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 300), options: el.tagName === "SELECT" ? [...el.options].map((o) => o.textContent.trim()).filter(Boolean).slice(0, 100) : [] }))),
      links: await scope.locator("a:visible").evaluateAll((els) => els.map((el) => ({ text: el.innerText.trim().slice(0, 200), href: el.getAttribute("href") || "" }))),
    };
    results.push(item);
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, `DETAIL${template.replaceAll("/", "_")}.png`), fullPage: true });
    }
    console.log(template, item.status, item.heading, `buttons=${item.buttons.length}`);
  } catch (error) { results.push({ template, requested: route, crawlError: error.message.split("\n")[0] }); }
  fs.writeFileSync(output, `${JSON.stringify({ results, errors }, null, 2)}\n`);
}
await browser.close();
console.log(`Wrote ${output}`);
