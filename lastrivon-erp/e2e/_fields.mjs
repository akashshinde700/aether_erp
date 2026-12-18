import { chromium } from "@playwright/test";
import { login } from "./sweep.mjs";
const BASE = "http://localhost:3100";
const pages = process.argv.slice(2);
const b = await chromium.launch({ channel: "chrome" });
const p = await (await b.newContext()).newPage();
await login(p, "admin@shreeforge.example.com", "forge123");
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
