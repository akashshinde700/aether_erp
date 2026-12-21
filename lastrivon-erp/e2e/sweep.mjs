// Opens every page as each role and reports broken pages, script errors and failed requests.
// Usage: node e2e/sweep.mjs            (server at BASE_URL, default http://localhost:3100)
import { chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
const BASE = process.env.BASE_URL || "http://localhost:3100";
// Supply TEST_USERS as JSON: [[email,password], ...]. Never bake demo credentials into source.
const USERS = JSON.parse(process.env.TEST_USERS || "[]");
if (!Array.isArray(USERS) || USERS.length === 0 || USERS.some((u) => !Array.isArray(u) || u.length !== 2 || u.some((v) => typeof v !== "string" || !v))) {
  throw new Error('Set TEST_USERS to JSON pairs, e.g. \'[["admin@example.test","password"]]\'. Use disposable seeded test accounts only.');
}
function routes(dir, prefix = "") {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === "api" || e.name.startsWith("[...")) continue;
    const seg = e.name.startsWith("(") ? "" : "/" + e.name;
    const p = path.join(dir, e.name);
    if (fs.existsSync(path.join(p, "page.tsx"))) out.push(prefix + seg);
    out = out.concat(routes(p, prefix + seg));
  }
  return out;
}
const ALL = [...new Set(routes("src/app"))].sort().map(r => r.replace(/\[[^\]]+\]/g, "1"));
const BAD = /application error|unhandled runtime|something went wrong|internal server error|this page could not be found/i;

export async function login(page, email, pw) {
  await page.goto(BASE + "/login");
  await page.fill("input[type=email]", email);
  await page.fill("input[type=password]", pw);
  await Promise.all([page.waitForURL(u => !u.pathname.startsWith("/login"), { timeout: 20000 }), page.click("button[type=submit]")]);
}

async function sweep(browser, email, pw) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const issues = [];
  let cur = "/login";
  page.on("console", m => { if (m.type() === "error" && !/status of 40[34]/.test(m.text())) issues.push([cur, "console", m.text().slice(0, 180)]); });
  page.on("pageerror", e => issues.push([cur, "pageerror", e.message.slice(0, 180)]));
  page.on("response", r => { if (r.status() >= 500) issues.push([cur, "http " + r.status(), r.url().replace(BASE, "")]); });
  try { await login(page, email, pw); } catch (e) { await ctx.close(); return { email, issues: [["/login", "login failed", e.message.slice(0, 120)]], denied: [] }; }
  const denied = [];
  for (const url of ALL) {
    cur = url;
    try {
      const resp = await page.goto(BASE + url, { waitUntil: "load", timeout: 30000 });
      await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
      const st = resp?.status() ?? 0;
      const body = await page.locator("body").innerText().catch(() => "");
      const bad = BAD.exec(body);
      const landed = new URL(page.url()).pathname;
      if (st >= 500 || bad) issues.push([url, "page " + st, bad?.[0] || ""]);
      else if (st === 404 && !url.endsWith("/1")) issues.push([url, "page 404", ""]);
      if (landed !== url && url !== "/" && url !== "/login") denied.push(url);
    } catch (e) { issues.push([url, "nav", e.message.split("\n")[0].slice(0, 120)]); }
  }
  await ctx.close();
  return { email, issues, denied };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}`) {
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {});
  const anon = await browser.newPage();
  const r = await anon.goto(BASE + "/home");
  console.log(`anonymous /home -> ${new URL(anon.url()).pathname} (${r.status()})`);
  const res = await Promise.all(USERS.map(([e, p]) => sweep(browser, e, p)));
  await browser.close();
  let total = 0;
  for (const { email, issues, denied } of res) {
    total += issues.length;
    console.log(`\n== ${email}: ${ALL.length - denied.length} pages open, ${denied.length} redirected by role, ${issues.length} issues`);
    for (const i of issues) console.log("  " + i.join(" | "));
  }
  process.exitCode = total ? 1 : 0;
}
