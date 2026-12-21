import { chromium } from "@playwright/test";
import { login, BASE } from "./lib.mjs";
const pages = process.argv.slice(2);
const b = await chromium.launch();
const p = await (await b.newContext()).newPage();
if (!process.env.E2E_ADMIN_EMAIL || !process.env.E2E_ADMIN_PASSWORD) throw new Error("Set E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD for a disposable seeded test user.");
await login(p, process.env.E2E_ADMIN_EMAIL, process.env.E2E_ADMIN_PASSWORD);
for (const u of pages) {
  await p.goto(BASE + u, { waitUntil: "networkidle" });
  const info = await p.evaluate(() => {
    const lab = el => (el.closest("label")?.querySelector("span")?.textContent || el.getAttribute("aria-label") || el.placeholder || el.name || "").trim();
    const f = [...document.querySelectorAll("main input, main select, main textarea")].filter(e => e.type !== "hidden").map(e => {
      let s = `${lab(e)}<${e.tagName === "SELECT" ? "select" : e.type}${e.required ? "*" : ""}>`;
      if (e.tagName === "SELECT") s += "[" + [...e.options].slice(0, 4).map(o => o.textContent.trim().slice(0, 25)).join("|") + (e.options.length > 4 ? `|+${e.options.length - 4}` : "") + "]";
      return s;
    });
    const btn = [...document.querySelectorAll("main button")].map(b => b.textContent.trim()).filter(Boolean);
    return { h: document.querySelector("main h1")?.textContent, f, btn };
  });
  console.log(`\n## ${u} — ${info.h}\n  fields: ${info.f.join(" ; ")}\n  buttons: ${info.btn.join(" | ")}`);
}
await b.close();
