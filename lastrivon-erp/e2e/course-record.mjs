// Records the deep training course: every flow step plus extra tours and chapter cards, each held
// on screen for the length of its narration clip, with field rings, spotlights and captions.
// Usage: node e2e/course-record.mjs <narrationDir> <outDir>
//   COURSE_CALIBRATE=1 runs the flow fast and writes <outDir>/pauses.json (field count per step).
// Needs the same E2E_* credentials as flow.mjs plus VENDOR_EMAIL/VENDOR_PASSWORD and ROLE_USERS
// (JSON [[label,email,password],...]) for the role tour. Run only against a disposable database.
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BASE, autoConfirm, choose, control, fill, go, hooks, login, save } from "./lib.mjs";
import { ctx, steps } from "./flow.mjs";

const [narrDir, outDir] = process.argv.slice(2);
const CALIBRATE = process.env.COURSE_CALIBRATE === "1";
// COURSE_SPLICE=a,b: run the whole flow, but only those segments at narration pace (marked a / a:end); the rest fast-forward
const SPLICE = process.env.COURSE_SPLICE ? new Set(process.env.COURSE_SPLICE.split(",").map((x) => x.trim())) : null;
let FAST = false;
const quiet = () => CALIBRATE || FAST;
fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dur = (id) => {
  const f = path.join(narrDir, `${id}.wav`);
  if (CALIBRATE || !fs.existsSync(f)) return 0;
  return Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).toString());
};

const CHAPTERS = {
  "chapter-masters": ["Master Data", "Parties · Warehouses · Items · Machines · Processes"],
  "chapter-purchase": ["Purchase & Store", "Purchase Order → Approval → GRN (QC) → Stock → Vendor Bill → Payment"],
  "chapter-manufacturing": ["Manufacturing", "BOM → Jobcard → Issue Slip → Production → Quality → Jobwork / Vendor Work"],
  "chapter-sales": ["Sales", "Quotation → Sales Order → Invoice → Dispatch → Payment → Returns / Credit Note"],
  "chapter-accounts": ["Accounts & GST", "Auto Journals · Expenses · Manual Journals · Reports · GST Returns"],
  "chapter-more": ["Daily Tools", "Leads · Purchase Returns · Purchase Suggestions · HSN · Back Orders"],
  "chapter-team": ["Team Workflow", "Project Engineer → Department Head → Operator → Review · Vendor Portal"],
  "chapter-admin": ["Administration & Insight", "Departments · Users · Settings · Approvals · Analytics · Projects · Search"],
};

const ORDER = [
  "intro", "chapter-masters", "login", "home", "customer", "supplier", "warehouse", "item-raw", "item-fg", "machine", "process",
  "chapter-purchase", "po", "po-approve", "grn", "grn-accept", "vendor-bill", "vendor-bill-post", "stock-entry", "stock", "customer-material",
  "chapter-manufacturing", "bom", "jobcard", "issue-slip", "production", "quality", "jobwork",
  "tour-jobwork-transactions", "tour-vendor-work-orders", "tour-vendor-rejections",
  "chapter-sales", "quotation", "quotation-convert", "so-confirm", "invoice", "dispatch", "payment", "sales-return", "credit-note",
  "chapter-accounts", "expense", "journal", "tour-accounts", "reports", "gst",
  "chapter-more", "lead", "purchase-return", "suggestions", "hsn", "back-orders",
  "chapter-team", "pe-upload", "dh-delegate", "op-complete", "dh-approve", "pe-review", "tour-vendor-portal", "admin-again",
  "chapter-admin", "department", "user", "numbering", "approvals", "analytics", "scheduling", "projects", "print", "calculator",
  "search", "notifications", "tour-roles", "outro",
];

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  ...(CALIBRATE ? {} : { recordVideo: { dir: outDir, size: { width: 1440, height: 900 } } }),
});
const page = await context.newPage();
const t0 = Date.now();
autoConfirm(page);

// ---------- overlays (caption pill, focus ring, spotlight) ----------
let caption = null;
async function overlay(fn, arg) {
  if (quiet()) return;
  await page.evaluate(fn, arg).catch(() => {});
}
function drawCaption() {
  return overlay(([m, t]) => {
    let el = document.getElementById("__cap");
    if (!m) { el?.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "__cap";
      Object.assign(el.style, {
        position: "fixed", left: "50%", bottom: "16px", transform: "translateX(-50%)", zIndex: "2147483647",
        background: "rgba(15,23,42,.9)", color: "#fff", padding: "8px 20px", borderRadius: "999px",
        font: "600 15px system-ui, sans-serif", pointerEvents: "none", boxShadow: "0 4px 16px rgba(0,0,0,.25)",
      });
      document.documentElement.appendChild(el);
    }
    el.textContent = `${m}  ·  ${t}`;
  }, caption ?? [null, null]);
}
page.on("load", () => void drawCaption());
page.on("domcontentloaded", () => void drawCaption());

function ring(rect) {
  return overlay((r) => {
    let el = document.getElementById("__ring");
    if (!r) { el?.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "__ring";
      Object.assign(el.style, {
        position: "fixed", zIndex: "2147483646", pointerEvents: "none", borderRadius: "10px",
        border: "3px solid #f59e0b", boxShadow: "0 0 0 6px rgba(245,158,11,.25)", transition: "all .35s ease",
      });
      document.documentElement.appendChild(el);
    }
    Object.assign(el.style, { left: `${r.x - 6}px`, top: `${r.y - 6}px`, width: `${r.w + 12}px`, height: `${r.h + 12}px` });
  }, rect);
}

async function ringActive() {
  if (quiet()) return;
  const rect = await page
    .evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const box = (el.closest("label") ?? el).getBoundingClientRect();
      return box.width ? { x: box.x, y: box.y, w: box.width, h: box.height } : null;
    })
    .catch(() => null);
  await ring(rect);
}

// ---------- narration cues ----------
// cues.json (from align.py): per clip, the start time of every sentence. Each action waits for the
// sentence that names its field/button/value; sentences in between highlight what they name on screen.
const cuesFile = process.env.COURSE_CUES || path.join(narrDir, "..", "cues.json");
const CUES = fs.existsSync(cuesFile) ? JSON.parse(fs.readFileSync(cuesFile, "utf8")) : {};
const LEAD_MS = 300; // mux_course.mjs places each clip 0.3 s after its mark
let seg = null; // { t0, cues, cursor, pos, shown, endAt }
const until = (t) => sleep(Math.max(0, t - Date.now()));
const NORM_RE = /[*₹()[\]:,.;"'’|/\\&+?!।-]+/g;
const norm = (x) => String(x ?? "").toLowerCase().replace(NORM_RE, " ").replace(/\s+/g, " ").trim();

function candidates(...xs) {
  const out = new Set();
  for (const x of xs) {
    const n = norm(x);
    if (n.length < 3 || n.length > 60) continue;
    if (!/[a-z]/.test(n) && !/^\d{3,}$/.test(n)) continue;
    out.add(n);
    const w = n.split(" ");
    const plain = w.filter((t) => !/\d/.test(t) || /^\d+$/.test(t)).join(" "); // drop run-unique ids like 1YIL
    if (plain.length >= 3 && plain !== n) out.add(plain);
    if (w.length > 2) out.add(w.slice(0, 2).join(" "));
  }
  return [...out];
}
/** Character position in `sent` where one of `cands` occurs at or after `from`, or -1. */
function matchPos(sent, cands, from = 0) {
  const s = ` ${norm(sent)} `;
  let best = -1, bestLen = 0;
  for (const c of cands) {
    const i = s.indexOf(` ${c} `, from);
    if (i >= 0 && (best < 0 || i < best || (i === best && c.length > bestLen))) { best = i; bestLen = c.length; }
  }
  return best < 0 ? -1 : best;
}
function findCue(cands, look = 8) {
  return findCueIn(cands, look) ?? (look < 30 ? findCueIn(cands, 30) : null);
}
function findCueIn(cands, look) {
  if (!seg || !seg.cues.length || !cands.length) return null;
  for (let k = Math.max(0, seg.cursor); k < Math.min(seg.cues.length, seg.cursor + look); k++) {
    const i = matchPos(seg.cues[k].text, cands, k === seg.cursor ? seg.pos : 0);
    if (i >= 0) {
      const c = seg.cues[k];
      const len = Math.max(1, norm(c.text).length);
      return { k, pos: i + 1, at: seg.t0 + (c.t + (c.end - c.t) * Math.min(0.85, i / len)) * 1000 };
    }
  }
  return null;
}

async function ringLocator(loc) {
  if (quiet() || !loc) return;
  const rect = await loc
    .evaluate((el) => {
      const box = (el.closest("label") ?? el).getBoundingClientRect();
      return box.width ? { x: box.x, y: box.y, w: box.width, h: box.height } : null;
    }, null, { timeout: 4000 })
    .catch(() => null);
  await ring(rect);
}

/** Highlight the on-screen element a sentence names (label, heading, column, button, sidebar link). */
async function spotSentence(text) {
  const rect = await page
    .evaluate(([sent, re]) => {
      const rx = new RegExp(re, "g");
      const n = (x) => String(x ?? "").toLowerCase().replace(rx, " ").replace(/\s+/g, " ").trim();
      const s = ` ${n(sent)} `;
      const sel = "main h1, main h2, main h3, main label > span, main th, main dt, main button, main a, main [class*='uppercase'], main td, main span, nav a, nav button";
      let best = null, bl = 0;
      for (const e of document.querySelectorAll(sel)) {
        if (e.closest("#__cap")) continue;
        const r = e.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const t = n(e.textContent);
        if (t.length < 4 || t.length > 40 || !/[a-z]/.test(t)) continue;
        if (s.includes(` ${t} `) && t.length > bl) { best = e; bl = t.length; }
      }
      if (!best) return null;
      const r0 = best.getBoundingClientRect();
      if (r0.top < 70 || r0.bottom > innerHeight - 70) best.scrollIntoView({ block: "center" });
      const r = best.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }, [text, NORM_RE.source])
    .catch(() => null);
  await ring(rect);
}

/** Let the narration run to time `t`, highlighting what each sentence that starts before then names. */
async function playUntil(t) {
  if (quiet() || !seg) return;
  for (let k = seg.shown + 1; k < seg.cues.length; k++) {
    const at = seg.t0 + seg.cues[k].t * 1000;
    if (at >= t) break;
    await until(at);
    await spotSentence(seg.cues[k].text);
    seg.shown = k;
  }
  await until(t);
}

hooks.typing = CALIBRATE ? 0 : 40;
hooks.idle = 1500;
hooks.before = async (kind, label, loc, value) => {
  if (quiet() || !seg) return;
  const found = loc
    ? await loc
      .evaluate((el) => {
        const out = [];
        const lab = el.closest("label")?.querySelector("span")?.textContent;
        if (lab) out.push(lab);
        for (const a of ["aria-label", "placeholder", "name"]) if (el.getAttribute(a)) out.push(el.getAttribute(a));
        const td = el.closest("td");
        if (td) {
          const th = td.closest("table")?.querySelectorAll("thead th")[td.cellIndex];
          if (th) out.push(th.textContent);
        }
        if (el.tagName === "BUTTON" || el.tagName === "A") out.push(el.textContent);
        return out;
      }, null, { timeout: 8000 })
      .catch(() => [])
    : [];
  const hit = findCue(candidates(label, ...found, value));
  // Behind the narration: type faster, or fill at once, so the screen catches up with the voice.
  const behind = hit ? Date.now() - hit.at : 0;
  hooks.typing = behind > 2500 ? 0 : behind > 800 ? 15 : 40;
  if (hit) {
    seg.hits++;
    if (behind > 2500) seg.late++;
    await playUntil(hit.at);
    seg.cursor = hit.k; seg.pos = hit.pos; seg.shown = Math.max(seg.shown, hit.k);
  }
  else seg.misses++;
  await ringLocator(loc);
  await sleep(behind > 800 ? 120 : hit ? 250 : 450);
};
hooks.pause = async () => {
  if (quiet()) return;
  await ringActive();
  await sleep(hooks.typing ? 300 : 120);
  await drawCaption();
};

// ---------- visible navigation through the real sidebar ----------
// The sidebar renders NAV_GROUPS from src/lib/nav.ts: `{ id: "...", ..., label: "Group", ... items: [`
// opens a group and `{ href: "/path", label: "Link", ... }` is one of its links.
const NAVMAP = {};
{
  const src = fs.readFileSync("src/lib/nav.ts", "utf8");
  const body = src.slice(src.indexOf("export const NAV_GROUPS"), src.indexOf("export const ALL_NAV_LINKS"));
  let group = "";
  for (const m of body.matchAll(/\bid:\s*"[^"]+",[^\n]*?\blabel:\s*"([^"]*)"|href:\s*"([^"]+)",\s*label:\s*"([^"]+)"/g)) {
    if (m[1] !== undefined) group = m[1];
    else NAVMAP[m[2]] = { group, label: m[3] };
  }
}
const navHref = (p) => Object.keys(NAVMAP).filter((h) => p === h || p.startsWith(`${h}/`) || p.startsWith(`${h}?`)).sort((a, b) => b.length - a.length)[0];
const settle = (p) => p.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});
hooks.navigate = async (p, target) => {
  const cur = new URL(p.url());
  if (cur.pathname + cur.search === target) return false; // same page: plain reload
  const h = navHref(target.split("?")[0]);
  if (!h) return false;
  try {
    const nav = p.locator('nav[aria-label="Main navigation"]');
    if (cur.pathname !== h) {
      const link = nav.locator(`a[href="${h}"]`);
      if (!(await link.isVisible()) && NAVMAP[h].group) {
        const btn = nav.locator("button", { hasText: new RegExp(`^\\s*${NAVMAP[h].group.replace(/[.*+?^${}()|[\]\\&]/g, "\\$&")}\\s*$`, "i") }).first();
        if (await btn.count()) { await hooks.before("click", `${NAVMAP[h].group} group`, btn); await btn.click(); }
      }
      if (!(await link.isVisible())) return false;
      await link.scrollIntoViewIfNeeded();
      await hooks.before("go", NAVMAP[h].label, link);
      await link.click();
      await p.waitForURL((u) => u.pathname === h, { timeout: 20000 });
      await settle(p);
    }
    if (target !== h) {
      const a = p.locator(`main a[href="${target}"]`).first();
      if ((await a.count()) && (await a.isVisible())) {
        await hooks.before("click", null, a);
        await a.click();
        await p.waitForURL((u) => u.pathname + u.search === target, { timeout: 20000 });
      } else {
        await p.goto(BASE + target);
      }
      await settle(p);
    }
    // a slow server render leaves the loading skeleton up: wait for the real page heading
    await p.locator("main h1").first().waitFor({ timeout: 20000 }).catch(() => {});
    return true;
  } catch {
    return false;
  }
};

async function card(title, sub, ms) {
  if (quiet()) return;
  caption = null;
  await page.setContent(`<body style="margin:0;height:100vh;display:grid;place-items:center;
    background:radial-gradient(circle at 30% 20%,#4338ca,#1e1b4b 70%);font-family:system-ui,sans-serif;color:#fff">
    <div style="text-align:center;max-width:1100px;padding:0 40px">
      <div style="font-size:18px;letter-spacing:.3em;opacity:.7;text-transform:uppercase">Lastrivon ERP · Training</div>
      <div style="font-size:64px;font-weight:800;margin-top:18px">${title}</div>
      <div style="font-size:26px;line-height:1.6;opacity:.9;margin-top:26px">${sub}</div></div></body>`);
  await sleep(ms);
}

// ---------- tours ----------
const roleUsers = JSON.parse(process.env.ROLE_USERS || "[]");
async function openFirstRow(p) {
  const link = p.locator("main tbody tr a[href]").first();
  if (await link.count()) await link.click();
  else if (await p.locator("main tbody tr").count()) await p.locator("main tbody tr").first().click();
  else return;
  await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
}
const TOURS = {
  "tour-jobwork-transactions": ["Jobwork Transactions", "Inward / Outward / Bill To", async (p) => {
    await go(p, "/jobwork-transactions");
    await sleep(2500);
    await go(p, "/jobwork-transactions/new");
    await choose(control(p, "Inward Party (material owner)"), ctx.customer);
    await hooks.pause("type");
    await choose(control(p, "Outward Party (dispatch customer)"), ctx.customer);
    await hooks.pause("type");
    await choose(control(p, "Bill To Party (invoice customer)"), ctx.customer);
    await hooks.pause("type");
    await fill(p, "Notes", "Customer sends SS304 bar for machining; we return finished bodies and bill job charges");
    await save(p);
  }],
  "tour-vendor-work-orders": ["Vendor Work Orders", "Company material issued to vendors", async (p) => { await go(p, "/vendor-work-orders"); await sleep(2500); await openFirstRow(p); }],
  "tour-vendor-rejections": ["Vendor Rejections", "Quarantine and dispositions", async (p) => { await go(p, "/vendor-rejections"); }],
  "tour-accounts": ["Chart of Accounts", "Account groups behind every journal", async (p) => { await go(p, "/accounts"); }],
  "tour-vendor-portal": ["Vendor Portal", "What a vendor sees", async (p) => {
    await p.context().clearCookies();
    await login(p, process.env.VENDOR_EMAIL, process.env.VENDOR_PASSWORD);
    await go(p, "/vendor-portal");
  }],
};
async function roleTour() {
  for (const [label, email, password] of roleUsers) {
    const hit = findCue(candidates(label), 40);
    if (hit) { await playUntil(hit.at); seg.cursor = hit.k; seg.pos = hit.pos; seg.shown = Math.max(seg.shown, hit.k); }
    caption = ["Roles", label];
    await page.context().clearCookies();
    await login(page, email, password);
    await drawCaption();
    await sleep(1200);
  }
  await playUntil(seg.endAt);
  await page.context().clearCookies();
  await login(page, process.env.E2E_ADMIN_EMAIL, process.env.E2E_ADMIN_PASSWORD);
}

// ---------- main loop ----------
const timeline = [];
const mark = (id, module, title) => { if (!FAST) timeline.push({ id, module, title, at: (Date.now() - t0) / 1000 }); };
const byId = Object.fromEntries(steps.map((s) => [s.id, s]));
let failed = 0;

let pwaHidden = false;
async function hidePwaButton() {
  if (pwaHidden || quiet()) return;
  const b = page.getByRole("button", { name: "Hide the install button" });
  if (await b.isVisible().catch(() => false)) { await b.click().catch(() => {}); pwaHidden = true; }
}
const stats = [];

const LIMIT = Number(process.env.COURSE_LIMIT || ORDER.length);
// COURSE_ONLY=a,b re-records just those segments (signed in as admin first, unmarked) for splicing into a full take
const ONLY = process.env.COURSE_ONLY ? process.env.COURSE_ONLY.split(",").map((x) => x.trim()) : null;
if (ONLY) {
  await login(page, process.env.E2E_ADMIN_EMAIL, process.env.E2E_ADMIN_PASSWORD);
  await hidePwaButton();
  mark("start", "", "");
}
for (const id of ONLY ? ORDER.filter((x) => ONLY.includes(x)) : ORDER.slice(0, LIMIT)) {
  FAST = !!SPLICE && !SPLICE.has(id);
  if (FAST && (id === "intro" || id === "outro" || CHAPTERS[id] || id === "tour-roles" || (TOURS[id] && id !== "tour-vendor-portal"))) continue;
  hooks.typing = quiet() ? 0 : 40;
  const ms = FAST ? 0 : dur(id) * 1000 + 900;
  const start = Date.now();
  seg = { t0: start + LEAD_MS, cues: CUES[id] ?? [], cursor: 0, pos: 0, shown: -1, endAt: start + ms, hits: 0, misses: 0, late: 0 };
  try {
    if (id === "intro" || id === "outro") {
      mark(id, id === "intro" ? "Intro" : "Outro", "Lastrivon ERP");
      await card(id === "intro" ? "Lastrivon ERP" : "Ek entry, har jagah update",
        id === "intro" ? "Complete practical training — every module, every form, how they connect" : "Masters → Purchase → Store → Production → Quality → Sales → Accounts → Reports", ms + 600);
    } else if (CHAPTERS[id]) {
      mark(id, CHAPTERS[id][0], "Chapter");
      await card(...CHAPTERS[id], ms);
    } else if (id === "tour-roles") {
      mark(id, "Roles", "What each role sees");
      if (CALIBRATE) continue;
      await roleTour();
    } else if (TOURS[id]) {
      const [module, title, run] = TOURS[id];
      mark(id, module, title);
      caption = [module, title];
      await drawCaption();
      await run(page);
      await drawCaption();
      await playUntil(seg.endAt);
      await ring(null);
    } else {
      const s = byId[id];
      if (!s) throw new Error(`no flow step ${id}`);
      mark(id, s.module, s.title);
      caption = [s.module, s.title];
      await drawCaption();
      await hidePwaButton();
      await s.run(page);
      await ring(null);
      await drawCaption();
      await hidePwaButton();
      await playUntil(seg.endAt);
      await ring(null);
    }
    if (SPLICE && !FAST) mark(`${id}:end`, "", "");
    const over = (Date.now() - start - ms) / 1000;
    stats.push({ id, hits: seg.hits, misses: seg.misses, late: seg.late, over: +over.toFixed(1) });
    console.log(`ok   ${id.padEnd(26)} ${((Date.now() - start) / 1000).toFixed(1)}s / narration ${(ms / 1000).toFixed(1)}s  cues ${seg.hits} hit, ${seg.misses} unmatched, ${seg.late} late`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${id}: ${e.message.split("\n")[0]}`);
    await page.screenshot({ path: path.join(outDir, `fail-${id}.png`) }).catch(() => {});
    await sleep(Math.max(0, ms - (Date.now() - start)));
  }
}
FAST = false;
mark("end", "", "");

fs.writeFileSync(path.join(outDir, CALIBRATE ? "stats-calibrate.json" : "stats.json"), JSON.stringify(stats, null, 1));
const video = CALIBRATE ? null : page.video();
await context.close();
await browser.close();
if (video) fs.renameSync(await video.path(), path.join(outDir, "raw.webm"));
fs.writeFileSync(path.join(outDir, CALIBRATE ? "timeline-calibrate.json" : "timeline.json"), JSON.stringify(timeline, null, 1));
console.log(`done, ${failed} failed, ${timeline.at(-1).at.toFixed(0)}s`);
process.exitCode = failed ? 1 : 0;
