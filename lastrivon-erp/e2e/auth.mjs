// Real-browser login/session smoke test for every supplied role.
// TEST_USERS is JSON [[email,password], ...]; use disposable accounts only.
import { chromium, expect } from "@playwright/test";
import { BASE } from "./lib.mjs";

const users = JSON.parse(process.env.TEST_USERS || "[]");
if (!Array.isArray(users) || users.length === 0 || users.some((u) => !Array.isArray(u) || u.length !== 2 || u.some((value) => typeof value !== "string" || !value))) {
  throw new Error("Set TEST_USERS to JSON pairs of disposable email/password credentials.");
}
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {});
let failures = 0;
try {
  for (const [email, password] of users) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    // Console errors and same-origin HTTP >= 400 answers fail the check as well (a /login fetch answering 404 shows up
    // only there), except while the admin part is offline on purpose: the service worker then answers 503 for every
    // asset it has not cached and for the navigation fallback. page.request probes fire no page events.
    let offline = false;
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (msg) => {
      if (msg.type() === "error" && !offline) errors.push(`console: ${msg.text()}`);
    });
    page.on("response", (res) => {
      if (offline || res.status() < 400) return;
      const url = new URL(res.url());
      if (url.origin === new URL(BASE).origin) errors.push(`HTTP ${res.status()} ${url.pathname}`);
    });
    try {
      await page.goto(`${BASE}/login`);
      await page.locator('input[type="email"]').fill(email);
      await page.locator('input[type="password"]').fill(password);
      await Promise.all([
        page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 }),
        page.getByRole("button", { name: /sign in|log in/i }).click(),
      ]);
      await page.goto(`${BASE}/home`);
      // A VENDOR login has no internal dashboard: /home (and login landing via /)
      // redirects straight to /vendor-portal (see VENDOR_REDIRECTED_HREFS in
      // src/lib/nav.ts). Wait for that redirect to settle first, otherwise the
      // Sign-out evaluate below races the navigation and the execution context
      // is destroyed mid-click.
      if (new URL(page.url()).pathname === "/home" || new URL(page.url()).pathname === "/") {
        await page.waitForURL((url) => url.pathname === "/vendor-portal", { timeout: 15000 }).catch(() => {});
      }
      await expect(page.locator("main")).toBeVisible();
      await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
      if (email === process.env.E2E_OPERATOR_EMAIL) {
        const deniedInvoices = await page.request.get(`${BASE}/api/invoices`);
        if (deniedInvoices.status() !== 403) throw new Error(`operator invoice API expected 403, got ${deniedInvoices.status()}`);
        const readableItems = await page.request.get(`${BASE}/api/items`);
        if (!readableItems.ok()) throw new Error(`operator item read expected success, got ${readableItems.status()}`);
      }
      if (email === process.env.E2E_ADMIN_EMAIL) {
        await page.goto(`${BASE}/home`);
        await page.evaluate(() => navigator.serviceWorker.ready);
        await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15000 });
        offline = true;
        await page.context().setOffline(true);
        await page.goto(`${BASE}/home`);
        await expect(page.locator("body")).toContainText(/You’re offline|offline/i);
        await page.context().setOffline(false);
        offline = false;
        await page.goto(`${BASE}/users`);
        // Scope to the FIRST table (the users grid); /users also renders the
        // HSN-grant panel as a second table, which must not be counted here.
        const tableRows = page.locator("main table").first().locator("tbody tr");
        await expect(tableRows).toHaveCount(10);
        await expect(page.getByText(/Showing 1–10 of \d+ records · page 1 of \d+ \(10 per page\)/)).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${BASE}/home`);
        await page.getByRole("button", { name: "Open navigation" }).click();
        // Group toggles are labelled from NAV_GROUPS in src/lib/nav.ts ("Sales" holds Quotations);
        // exact so pin buttons such as "Pin Sales Orders" never match.
        await page.getByRole("button", { name: "Sales", exact: true }).click();
        await expect(page.getByRole("link", { name: "Quotations" })).toBeVisible();
        await page.keyboard.press("Escape");
        await page.setViewportSize({ width: 1440, height: 900 });
      }
      // The Next.js dev-tools badge (dev mode only, bottom-left corner)
      // overlaps the sidebar's Sign out button and intercepts pointer events;
      // click the element directly so the test behaves as in production
      // (where no overlay exists). The URL assertions below verify the effect.
      await page.getByRole("button", { name: "Sign out" }).evaluate((el) => el.click());
      await page.waitForURL((url) => url.pathname === "/login" || url.pathname === "/", { timeout: 15000 });
      await page.goto(`${BASE}/home`);
      await page.waitForURL((url) => url.pathname === "/login", { timeout: 15000 });
      if (errors.length) throw new Error(`browser errors: ${errors.join("; ")}`);
      console.log(`PASS login → protected home → logout → protected redirect: ${email}`);
      console.log(`::notice::auth PASS ${email}`);
    } catch (error) {
      failures++;
      console.error(`FAIL ${email}: ${error.message}`);
      const msg = `auth failed for ${email}: ${error.message}`.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
      console.log(`::error::${msg}`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
if (failures) process.exitCode = 1;
