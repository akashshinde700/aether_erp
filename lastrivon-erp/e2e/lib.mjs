// Small helpers for driving Lastrivon ERP forms through the real UI.
import { expect } from "@playwright/test";

export const BASE = process.env.BASE_URL || "http://localhost:3100";

/**
 * Hooks for the video recorder (no-ops in tests):
 *   before(kind, label, locator, value) runs just before a field is filled, an option chosen or a button
 *   clicked, so the recorder can wait for the narration to reach it; pause() runs right after.
 *   navigate(page, path) may perform a visible navigation and return true. typing > 0 types text key by key.
 */
export const hooks = { step: async () => {}, pause: async () => {}, before: async () => {}, navigate: null, typing: 0, idle: 5000 };

const TYPEABLE = new Set(["", "text", "search", "email", "tel", "number", "url", "password", "textarea"]);
async function typeInto(c, value) {
  const v = String(value);
  if (hooks.typing && v.length <= 90) {
    const kind = await c.evaluate((el) => (el.tagName === "TEXTAREA" ? "textarea" : el.getAttribute("type") ?? "")).catch(() => "x");
    if (TYPEABLE.has(kind)) {
      await c.fill("");
      await c.pressSequentially(v, { delay: hooks.typing });
      return;
    }
  }
  await c.fill(v);
}

/** A form control by its visible label (DocForm/EntityForm wrap inputs in <label><span>Label</span>…). */
export function control(page, label) {
  return page
    .locator("main label")
    .filter({ has: page.locator("span", { hasText: new RegExp(`^\\s*${escape(label)}\\s*\\*?\\s*$`) }) })
    .locator("input, select, textarea")
    .first();
}

export function escape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function fill(page, label, value) {
  const c = control(page, label);
  await c.scrollIntoViewIfNeeded();
  await hooks.before("fill", label, c, value);
  await typeInto(c, value);
  await hooks.pause("type");
}

/** Pick the first <option> whose text contains `text` (case-insensitive). */
export async function choose(target, text, label = null) {
  const value = await target.evaluate((el, t) => {
    const o = [...el.options].find((x) => x.textContent.toLowerCase().includes(t.toLowerCase()) && x.value !== "");
    return o ? o.value : null;
  }, String(text));
  if (value === null) {
    const opts = await target.evaluate((el) => [...el.options].map((o) => o.textContent.trim()).join(" | "));
    throw new Error(`No option containing "${text}". Options: ${opts.slice(0, 400)}`);
  }
  await target.scrollIntoViewIfNeeded();
  await hooks.before("choose", label, target, text);
  await target.selectOption(value);
  await hooks.pause("type");
}

export async function select(page, label, text) {
  await choose(control(page, label), text, label);
}

/** Line-item row i of the DocForm table. */
export function row(page, i) {
  return page.locator("main table tbody tr").nth(i);
}

/** Fill line row i: item text for the row's first <select>, then numbers/text in order for its inputs. */
export async function line(page, i, item, values = []) {
  const r = row(page, i);
  if (!(await r.count())) {
    await page.getByRole("button", { name: /add line/i }).click();
  }
  if (item !== null) await choose(r.locator("select").first(), item);
  const inputs = r.locator("input:not([readonly])");
  for (let k = 0; k < values.length; k++) {
    if (values[k] === undefined || values[k] === null) continue;
    await hooks.before("fill", null, inputs.nth(k), values[k]);
    await typeInto(inputs.nth(k), values[k]);
    await hooks.pause("type");
  }
}

/** Submit a create form and return the new record id from the detail URL. */
export async function save(page, button = /^(create|save)/i) {
  const before = page.url();
  const btn = page.getByRole("button", { name: button }).last();
  await hooks.before("click", null, btn);
  await btn.click();
  const err = page.locator("main .bg-rose-50").first();
  const result = await Promise.race([
    page.waitForURL((u) => u.toString() !== before, { timeout: 20000 }).then(() => "ok"),
    err.waitFor({ state: "visible", timeout: 20000 }).then(() => "error"),
  ]);
  if (result === "error") throw new Error(`Save failed on ${before}: ${await err.innerText()}`);
  await page.waitForLoadState("networkidle", { timeout: hooks.idle }).catch(() => {});
  const m = /\/(\d+)(?:$|[/?#])/.exec(new URL(page.url()).pathname + "/");
  return m ? Number(m[1]) : null;
}

/** Click a DocActions button: waits for its API call, fails on an error status, then for the refresh. */
export async function act(page, name) {
  const btn = page.getByRole("button", { name, exact: true });
  await btn.scrollIntoViewIfNeeded();
  await hooks.before("click", name, btn);
  await hooks.pause("look");
  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/") && ["POST", "PUT"].includes(r.request().method()), { timeout: 20000 }),
    btn.click(),
  ]);
  if (!resp.ok()) {
    const body = await resp.json().catch(() => ({}));
    throw new Error(`Action "${name}" -> HTTP ${resp.status()}: ${body.error || ""}`);
  }
  await page.waitForLoadState("networkidle", { timeout: hooks.idle }).catch(() => {});
  await page.waitForTimeout(400); // router.refresh() re-renders the server component
}

/** Status of a detail page: the value under its "Status"/"Result" label, else its first status badge. */
export async function status(page) {
  const label = page.locator("main").getByText(/^(status|result)$/i).first();
  if (await label.count()) {
    const lines = (await label.locator("xpath=..").innerText()).split("\n").map((l) => l.trim()).filter(Boolean);
    return lines[1] ?? "";
  }
  const badge = page.locator("main span.rounded-full.ring-1, main span[class*='ring-inset']").first();
  return (await badge.count()) ? (await badge.innerText()).trim() : "";
}

export async function expectStatus(page, re) {
  await expect.poll(() => status(page), { timeout: 10000 }).toMatch(re);
}

export async function go(page, path) {
  if (hooks.navigate && (await hooks.navigate(page, path))) return;
  // 90s navigation budget: in `next dev` the first hit on a route pays the
  // Turbopack cold-compile (reports/* are the slowest and blew the 30s
  // default at /reports/party-ledger during the deep Hinglish flow run).
  // Production builds are already compiled, so this only widens the ceiling.
  await page.goto(BASE + path, { timeout: 90000 });
  await page.waitForLoadState("networkidle", { timeout: hooks.idle }).catch(() => {});
}

/** Text of the status badge/fields on a detail page. */
export async function mainText(page) {
  return page.locator("main").innerText();
}

/** Accept confirm() prompts (DocActions asks before status changes). Call once per page. */
export function autoConfirm(page) {
  page.on("dialog", (d) => d.accept().catch(() => {}));
}

export async function login(page, email, password) {
  await page.goto(BASE + "/login", { timeout: 90000 });
  const emailBox = page.locator("input[type=email]");
  await hooks.before("fill", "Email", emailBox, email);
  await typeInto(emailBox, email);
  const pwBox = page.locator("input[type=password]");
  await hooks.before("fill", "Password", pwBox);
  await typeInto(pwBox, password);
  await hooks.pause("type");
  const submit = page.locator("button[type=submit]");
  await hooks.before("click", "Sign in", submit);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20000 }),
    submit.click(),
  ]);
  await page.waitForLoadState("networkidle", { timeout: hooks.idle }).catch(() => {});
}

export async function logout(page) {
  await page.context().clearCookies();
}

/** Open a MiniForm dialog by its button, fill { label: value } (select options matched by text), submit. */
export async function mini(page, button, values) {
  const opener = page.getByRole("button", { name: button, exact: true }).first();
  await hooks.before("click", button, opener);
  await opener.click();
  const form = page.locator("div.fixed form").last();
  await form.waitFor();
  for (const [label, v] of Object.entries(values)) {
    const c = form
      .locator("label")
      .filter({ has: page.locator("span", { hasText: new RegExp(`^\\s*${escape(label)}\\s*\\*?\\s*$`) }) })
      .locator("input, select, textarea")
      .first();
    if ((await c.evaluate((el) => el.tagName)) === "SELECT") await choose(c, v, label);
    else { await hooks.before("fill", label, c, v); await typeInto(c, v); await hooks.pause("type"); }
  }
  const submit = form.locator("button[type=submit]").last();
  await hooks.before("click", null, submit);
  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/") && ["POST", "PUT", "PATCH"].includes(r.request().method()), { timeout: 20000 }),
    submit.click(),
  ]);
  if (!resp.ok()) {
    const body = await resp.json().catch(() => ({}));
    throw new Error(`"${button}" -> HTTP ${resp.status()}: ${body.error || ""}`);
  }
  await form.waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: hooks.idle }).catch(() => {});
}

/** Click a button or link, letting the recorder time it to the narration first. */
export async function click(target, label = null) {
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await hooks.before("click", label, target);
  await target.click();
}
