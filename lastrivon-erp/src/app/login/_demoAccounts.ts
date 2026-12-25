/**
 * Demo / training sign-in list for the login page (no passwords; each account signs in through
 * /api/auth/demo-login).
 *
 * NEXT_PUBLIC_DEMO_LOGIN is inlined at build time, so a build without it never asks the server for
 * the list: the API would answer 404 and the browser would log that failed request on every visit
 * to /login. The API applies the same flag (plus ALLOW_DEMO_LOGIN in production builds), see
 * demoLoginEnabled() in src/app/api/auth/demo-accounts/route.ts.
 */
export type DemoAccount = { email: string; name: string; role: string };

export const DEMO_ACCOUNTS_URL = "/api/auth/demo-accounts";

/** True when this build offers the demo sign-in (the flag is read as written, so Next inlines it). */
export function demoLoginOffered(): boolean {
  return process.env.NEXT_PUBLIC_DEMO_LOGIN === "true";
}

/** The demo accounts to list, or null (demo login off, the server refused, or nothing to list). Never throws. */
export async function loadDemoAccounts(
  fetcher: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
): Promise<DemoAccount[] | null> {
  if (!demoLoginOffered()) return null;
  try {
    const res = await fetcher(DEMO_ACCOUNTS_URL, { cache: "no-store" });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { accounts?: unknown } | null;
    const accounts = data && Array.isArray(data.accounts) ? data.accounts : [];
    const valid = accounts.filter((a): a is DemoAccount =>
      Boolean(a) && typeof a === "object"
      && typeof (a as DemoAccount).email === "string" && typeof (a as DemoAccount).role === "string");
    return valid.length ? valid.map((a) => ({ email: a.email, name: typeof a.name === "string" ? a.name : "", role: a.role })) : null;
  } catch {
    return null;
  }
}
