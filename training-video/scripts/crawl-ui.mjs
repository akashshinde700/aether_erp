// Crawl the running ERP without submitting forms or clicking mutating actions.
// Requires TRAINING_USERS_JSON='[["ROLE","email","password"],...]'.
// Optional: BASE_URL, UI_INVENTORY_OUT, SCREENSHOT_DIR, CHROMIUM_EXECUTABLE,
// SPARTICUZ_CHROMIUM_MODULE (path to @sparticuz/chromium/build/index.js).
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium: playwright } = require("../../lastrivon-erp/node_modules/@playwright/test");
const root = path.resolve(import.meta.dirname, "../..");
const base = process.env.BASE_URL || "http://127.0.0.1:3100";
const output = process.env.UI_INVENTORY_OUT || "/tmp/aether-ui-inventory.json";
const screenshotDir = process.env.SCREENSHOT_DIR || "";
const users = JSON.parse(process.env.TRAINING_USERS_JSON || "[]");
if (!users.length) throw new Error("Set TRAINING_USERS_JSON to [[role,email,password], …]");

let executablePath = process.env.CHROMIUM_EXECUTABLE || undefined;
let args = ["--no-sandbox", "--disable-dev-shm-usage"];
if (process.env.SPARTICUZ_CHROMIUM_MODULE) {
  const modulePath = path.resolve(process.env.SPARTICUZ_CHROMIUM_MODULE);
  const chromium = (await import(pathToFileURL(modulePath).href)).default;
  executablePath = await chromium.executablePath();
  args = chromium.args;
}
const browser = await playwright.launch({ executablePath, headless: true, args });
const source = JSON.parse(fs.readFileSync(path.join(root, "training-video/source-inventory.json"), "utf8"));
const templates = source.routes.map((r) => r.route).filter((route) => !["/", "/login", "/offline"].includes(route));
const staticRoutes = templates.filter((route) => !route.includes("["));
const dynamicRoutes = templates.filter((route) => route.includes("["));
const report = { base, generatedAt: new Date().toISOString(), roles: {}, dynamicAdmin: [], notes: ["Read-only crawl: no form submits or action-button clicks.", "A redirect/403 is recorded separately from a missing route or application error."] };
fs.mkdirSync(path.dirname(output), { recursive: true });
if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
const save = () => fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);

async function snapshot(page, route, template = route) {
  const response = await page.goto(base + route, { waitUntil: "load", timeout: 30000 });
  await page.waitForTimeout(250);
  const main = page.locator("main");
  const scope = (await main.count()) ? main : page.locator("body");
  const data = {
    template,
    requested: route,
    status: response?.status() ?? 0,
    finalPath: new URL(page.url()).pathname,
    heading: await page.locator("h1").first().innerText().catch(() => ""),
    text: (await scope.innerText().catch(() => "")).slice(0, 6000),
    buttons: await scope.locator("button:visible").evaluateAll((els) => els.map((el) => ({ text: el.innerText.trim(), aria: el.getAttribute("aria-label") || "", title: el.getAttribute("title") || "", disabled: el.disabled }))),
    fields: await scope.locator("input:visible, select:visible, textarea:visible").evaluateAll((els) => els.map((el) => ({
      tag: el.tagName.toLowerCase(), type: el.type || "", name: el.name || "", required: el.required,
      label: (el.closest("label")?.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "").trim().slice(0, 300),
      options: el.tagName === "SELECT" ? [...el.options].map((o) => o.textContent.trim()).filter(Boolean).slice(0, 120) : [],
    }))),
    links: await scope.locator("a:visible").evaluateAll((els) => els.map((el) => ({ text: el.innerText.trim().slice(0, 300), href: el.getAttribute("href") || "" }))),
  };
  return data;
}

for (const [role, email, password] of users) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push({ type: "pageerror", text: error.message.slice(0, 500) }));
  page.on("response", (response) => { if (response.status() >= 500) errors.push({ type: "http", status: response.status(), url: response.url() }); });
  const roleReport = { email, login: null, navigation: [], pages: [], errors };
  report.roles[role] = roleReport;
  try {
    await page.goto(base + "/login", { waitUntil: "load", timeout: 30000 });
    await page.waitForTimeout(350);
    await page.locator("input[type=email]").fill(email);
    await page.locator("input[type=password]").fill(password);
    await Promise.all([
      page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 }),
      page.locator("button[type=submit]").click(),
    ]);
    await page.waitForTimeout(350);
    roleReport.login = { ok: true, finalPath: new URL(page.url()).pathname };
    roleReport.navigation = await page.locator("nav[aria-label='Main navigation'] a").evaluateAll((els) => els.map((el) => ({ text: el.innerText.trim(), href: el.getAttribute("href") })));
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${role}-dashboard.png`), fullPage: true });
    for (const route of staticRoutes) {
      try {
        const item = await snapshot(page, route);
        roleReport.pages.push(item);
        if (screenshotDir && role === "ADMIN") await page.screenshot({ path: path.join(screenshotDir, `ADMIN${route.replaceAll("/", "_")}.png`), fullPage: true });
      } catch (error) {
        roleReport.pages.push({ template: route, requested: route, crawlError: error.message.split("\n")[0] });
      }
      if (roleReport.pages.length % 20 === 0) save();
    }
  } catch (error) {
    roleReport.login = { ok: false, error: error.message.split("\n")[0], body: (await page.locator("body").innerText().catch(() => "")).slice(0, 1000) };
  }
  save();
  console.log(`${role}: login=${roleReport.login?.ok} nav=${roleReport.navigation.length} pages=${roleReport.pages.length} errors=${errors.length}`);
  if (role === "ADMIN") {
    const byRoute = new Map(roleReport.pages.map((item) => [item.template, item]));
    for (const template of dynamicRoutes) {
      const baseRoute = template.slice(0, template.indexOf("[")).replace(/\/$/, "") || "/";
      const suffix = template.slice(template.indexOf("]") + 1);
      const links = byRoute.get(baseRoute)?.links || [];
      const href = links.map((link) => link.href).find((href) => href?.startsWith(`${baseRoute}/`) && !href.startsWith(`${baseRoute}/new`) && !href.includes("?"));
      if (!href) {
        report.dynamicAdmin.push({ template, skipped: "No linked demo record on list screen" });
        continue;
      }
      const route = `${href}${suffix}`;
      try {
        report.dynamicAdmin.push(await snapshot(page, route, template));
        if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `ADMIN${template.replaceAll("/", "_")}.png`), fullPage: true });
      } catch (error) {
        report.dynamicAdmin.push({ template, requested: route, crawlError: error.message.split("\n")[0] });
      }
    }
    save();
    console.log(`ADMIN dynamic/detail screens: ${report.dynamicAdmin.length}`);
  }
  await context.close();
}
await browser.close();
save();
console.log(`Wrote ${output}`);
