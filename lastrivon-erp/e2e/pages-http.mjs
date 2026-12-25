// HTTP-level page sweep: fetches every app route as each seeded role and
// flags 5xx responses, SSR error markers, and unexpected redirects.
// Complements sweep.mjs (Playwright, needs a browser) with a zero-dependency
// variant that runs anywhere — CI sandboxes, pre-commit checks, audits.
// Usage: node e2e/pages-http.mjs            (server at BASE_URL, default http://localhost:3000)
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.BASE_URL || "http://localhost:3000";

// Credentials come from TEST_USERS JSON pairs [[email, password], …] — the
// same contract as e2e/auth.mjs and e2e/sweep.mjs. Never hardcode passwords.
const USERS = JSON.parse(process.env.TEST_USERS || "[]");
if (
  !Array.isArray(USERS) || USERS.length === 0 ||
  USERS.some((u) => !Array.isArray(u) || u.length !== 2 || u.some((v) => typeof v !== "string" || !v))
) {
  throw new Error("Set TEST_USERS to JSON pairs of disposable email/password credentials.");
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

const ALL = [...new Set(routes("src/app"))]
  .sort()
  .map((r) => r.replace(/\[[^\]]+\]/g, "1"));
// Hub and module pages that must stay in the sweep. Routes are discovered from src/app, so this
// only fails fast when one of them is no longer discovered (moved folder, renamed page file).
const REQUIRED_ROUTES = [
  "/crm", "/crm/leads", "/crm/deals", "/crm/contacts", "/crm/tasks",
  "/purchase", "/sales", "/inventory", "/manufacturing", "/accounting",
  "/delivery-challans", "/delivery-challans/new", "/requisitions", "/requisitions/new", "/processes",
  "/my-work", "/department", "/boms/new", "/items", "/parties",
];
const missingRoutes = REQUIRED_ROUTES.filter((r) => !ALL.includes(r));
if (missingRoutes.length) throw new Error(`route discovery no longer finds: ${missingRoutes.join(", ")}`);
const ERROR_MARKER = /internal server error|application error|unhandled runtime|something went wrong|digest:|is not a valid path/i;

function cookieHeader(res, jar) {
  const set = res.headers.getSetCookie?.() ?? [];
  for (const c of set) {
    const [pair] = c.split(";");
    const idx = pair.indexOf("=");
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}

function cookieJarHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function login(jar, email, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password }),
    redirect: "manual",
  });
  cookieHeader(res, jar);
  if (res.status !== 200) throw new Error(`login failed for ${email}: HTTP ${res.status}`);
}

async function sweepRole(email, password) {
  const jar = new Map();
  await login(jar, email, password);
  const issues = [];
  let redirected = 0;
  let ok = 0;
  let notFound = 0;
  for (const url of ALL) {
    const res = await fetch(BASE + url, {
      headers: { cookie: cookieJarHeader(jar) },
      redirect: "manual",
    });
    const status = res.status;
    if (status >= 300 && status < 400) {
      const loc = res.headers.get("location") || "";
      if (loc.startsWith("/login")) issues.push([url, "redirect-to-login", loc]);
      else redirected += 1; // RBAC deny → /home or /vendor-portal: expected
      continue;
    }
    if (status === 404) { notFound += 1; continue; } // missing record id=1 or gated page: acceptable
    if (status >= 500) { issues.push([url, `http ${status}`, ""]); continue; }
    const body = await res.text();
    const m = ERROR_MARKER.exec(body);
    if (m) { issues.push([url, "error-marker", m[0].slice(0, 120)]); continue; }
    ok += 1;
  }
  return { email, ok, redirected, notFound, issues };
}

const results = [];
for (const [email, password] of USERS) {
  process.stdout.write(`sweeping ${email} (${ALL.length} routes)... `);
  const r = await sweepRole(email, password);
  results.push(r);
  console.log(`ok=${r.ok} rbd=${r.redirected} nf=${r.notFound} issues=${r.issues.length}`);
}

let failed = 0;
for (const r of results) {
  for (const [url, kind, detail] of r.issues) {
    failed += 1;
    console.log(`FAIL [${r.email}] ${url} — ${kind} ${detail}`);
  }
}
console.log(`\n=== pages-http: ${ALL.length * results.length} fetches, ${failed} issues ===`);
process.exit(failed ? 1 : 0);
