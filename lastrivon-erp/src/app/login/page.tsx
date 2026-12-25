"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Field } from "@/components/ui";
import { Anvil, ChevronDown, ChevronRight } from "lucide-react";
import { loadDemoAccounts, type DemoAccount } from "./_demoAccounts";

/** Demo / training sign-in helper. The account list comes from the server
 *  (/api/auth/demo-accounts) and contains no passwords; each row signs in via
 *  /api/auth/demo-login. Both endpoints exist only when the server enables
 *  NEXT_PUBLIC_DEMO_LOGIN=true, and a build without that flag never requests
 *  the list (see ./_demoAccounts). */
export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [demo, setDemo] = useState<DemoAccount[] | null>(null);
  const [showDemo, setShowDemo] = useState(false);

  useEffect(() => {
    // Resolves to null at once, without a request, when the build has demo login off.
    let live = true;
    void loadDemoAccounts().then((accounts) => { if (live) setDemo(accounts); });
    return () => { live = false; };
  }, []);

  async function signIn(withEmail: string, withPassword: string) {
    setBusy(true); setError("");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: withEmail, password: withPassword }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Login failed");
      }
      router.push("/");
      router.refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setBusy(false);
    }
  }

  async function demoSignIn(accountEmail: string) {
    setBusy(true); setError("");
    try {
      const res = await fetch("/api/auth/demo-login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: accountEmail }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Demo sign-in failed");
      }
      router.push("/");
      router.refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Demo sign-in failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-900 px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-600">
            <Anvil className="h-6 w-6 text-white" />
          </div>
          <h1 className="text-2xl font-bold text-white">Lastrivon ERP</h1>
          <p className="mt-1 text-sm text-slate-400">Smart Manufacturing Suite</p>
          <p className="mt-3 text-[11px] text-slate-500">ShreeForge Industries · Pune</p>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); signIn(email, password); }} className="rounded-xl bg-white p-6 shadow-xl">
          <Field label="Email">
            <Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com" />
          </Field>
          <div className="mt-3">
            <Field label="Password">
              <Input type="password" required value={password} onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••" />
            </Field>
          </div>
          {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
          <Button type="submit" className="mt-4 w-full justify-center" disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
          </Button>
          <p className="mt-4 text-center text-xs leading-5 text-slate-500">Use your organization-provided account. Contact your administrator if you need access.</p>
        </form>

        {demo && (
          <div className="mt-4 rounded-xl bg-slate-800/60 p-4 ring-1 ring-slate-700">
            <button type="button" onClick={() => setShowDemo((s) => !s)}
              className="flex w-full items-center justify-between text-left text-xs font-semibold text-slate-300 hover:text-white">
              <span>Demo / training accounts</span>
              {showDemo ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </button>
            {showDemo && (
              <div className="mt-3 space-y-1.5">
                {demo.map((a) => (
                  <button key={a.email} type="button" disabled={busy}
                    onClick={() => demoSignIn(a.email)}
                    className="flex w-full items-center justify-between rounded-md bg-slate-900/70 px-3 py-2 text-left text-[11px] text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700/60 hover:text-white">
                    <span>
                      <span className="font-semibold">{a.role}</span>
                      <span className="block text-slate-500">{a.email}</span>
                    </span>
                    <span className="shrink-0 rounded bg-indigo-600/80 px-2 py-1 font-medium text-white">Sign in</span>
                  </button>
                ))}
                <p className="pt-1 text-[10px] leading-4 text-slate-500">Demo accounts are listed only when the server enables NEXT_PUBLIC_DEMO_LOGIN. Change all seeded passwords before any real use.</p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
