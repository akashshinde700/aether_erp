// Records the full e2e flow as a narrated walkthrough video.
// Usage: node e2e/record.mjs <narrationDir> <outDir>
//   narrationDir holds <stepId>.wav (plus intro.wav / outro.wav); each step is held on screen
//   at least as long as its narration. Writes <outDir>/raw.webm and <outDir>/timeline.json.
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { autoConfirm, hooks } from "./lib.mjs";
import { steps } from "./flow.mjs";

const [narrDir, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const dur = (id) => {
  const f = path.join(narrDir, `${id}.wav`);
  if (!fs.existsSync(f)) return 0;
  return Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).toString());
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  recordVideo: { dir: outDir, size: { width: 1440, height: 900 } },
});
const page = await context.newPage();
const t0 = Date.now();
autoConfirm(page);

let caption = null;
async function drawCaption() {
  if (!caption) return;
  await page
    .evaluate(([m, t]) => {
      let el = document.getElementById("__cap");
      if (!el) {
        el = document.createElement("div");
        el.id = "__cap";
        Object.assign(el.style, {
          position: "fixed", left: "50%", bottom: "18px", transform: "translateX(-50%)", zIndex: "2147483647",
          background: "rgba(15,23,42,.88)", color: "#fff", padding: "8px 18px", borderRadius: "999px",
          font: "600 15px system-ui, sans-serif", pointerEvents: "none", boxShadow: "0 4px 16px rgba(0,0,0,.25)",
        });
        document.documentElement.appendChild(el);
      }
      el.textContent = `${m}  ·  ${t}`;
    }, caption)
    .catch(() => {});
}
page.on("load", () => void drawCaption());
page.on("domcontentloaded", () => void drawCaption());

hooks.pause = async (kind) => {
  await sleep(kind === "look" ? 900 : 350);
  await drawCaption();
};

async function card(title, sub, seconds) {
  await page.setContent(`<body style="margin:0;height:100vh;display:grid;place-items:center;background:linear-gradient(135deg,#1e1b4b,#4338ca);font-family:system-ui;color:#fff">
    <div style="text-align:center"><div style="font-size:64px;font-weight:800">${title}</div>
    <div style="font-size:24px;opacity:.85;margin-top:16px">${sub}</div></div></body>`);
  await sleep(seconds * 1000);
}

const timeline = [];
const mark = (id, module, title) => timeline.push({ id, module, title, at: (Date.now() - t0) / 1000 });

mark("intro", "Intro", "Lastrivon ERP");
await card("Lastrivon ERP", "Purchase · Store · Production · Sales · Accounts · HR", dur("intro") + 0.8);

let failed = 0;
for (const s of steps) {
  const start = Date.now();
  caption = [s.module, s.title];
  mark(s.id, s.module, s.title);
  await drawCaption();
  try {
    await s.run(page);
  } catch (e) {
    failed++;
    console.log(`FAIL ${s.id}: ${e.message.split("\n")[0]}`);
  }
  await drawCaption();
  const need = dur(s.id) * 1000 + 700 - (Date.now() - start);
  await sleep(Math.max(1200, need));
  console.log(`ok ${s.id}`);
}

caption = null;
mark("outro", "Outro", "Summary");
await card("Ek entry, har jagah update", "Lastrivon ERP — full business cycle", dur("outro") + 1.5);
mark("end", "", "");

const video = page.video();
await context.close();
await browser.close();
fs.renameSync(await video.path(), path.join(outDir, "raw.webm"));
fs.writeFileSync(path.join(outDir, "timeline.json"), JSON.stringify(timeline, null, 1));
console.log(`done, ${failed} failed, ${timeline.at(-1).at.toFixed(0)}s`);
process.exitCode = failed ? 1 : 0;
