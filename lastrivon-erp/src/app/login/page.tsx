"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Field } from "@/components/ui";
import { Anvil } from "lucide-react";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("admin@shreeforge.example.com");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Login failed");
      }
      router.push("/");
      router.refresh();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-900 px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-600">
            <Anvil className="h-6 w-6 text-white" />
          </div>
          <h1 className="text-2xl font-bold text-white">Lastrivon ERP</h1>
          <p className="mt-1 text-sm text-slate-400">Smart Manufacturing Suite</p>
          <p className="mt-3 text-[11px] text-slate-500">ShreeForge Industries · Pune</p>
        </div>
        <form onSubmit={submit} className="rounded-xl bg-white p-6 shadow-xl">
          <Field label="Email">
            <Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com" />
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
          <p className="mt-4 text-center text-[11px] leading-4 text-slate-400">
            Admin: admin@shreeforge.example.com / forge123 · manager / manager123 · staff / staff123<br />
            Flow demo — engineer: pe.rahul / engineer123 · dept head: dh.suresh / dept123 · operator: op.ganesh / operator123<br />
            <span className="text-slate-300">(emails @shreeforge.example.com)</span>
          </p>
        </form>
      </div>
    </div>
  );
}
