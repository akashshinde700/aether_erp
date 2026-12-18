"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "./ui";
import { RefreshCcw } from "lucide-react";

export type Action = {
  label: string;
  endpoint: string;
  method?: "POST" | "PUT";
  confirm?: string;
  variant?: "primary" | "secondary" | "danger" | "success";
  hidden?: boolean;
  body?: Record<string, unknown>;
  prompt?: { key: string; message: string; required?: boolean };
};

/** Generic document status-action bar: POST/PUT to endpoint, then refresh. */
export function DocActions({ actions, backHref }: { actions: Action[]; backHref?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  async function run(a: Action) {
    if (a.confirm && !window.confirm(a.confirm)) return;
    const body = { ...(a.body ?? {}) };
    if (a.prompt) {
      const value = window.prompt(a.prompt.message) ?? "";
      if (a.prompt.required && !value.trim()) return;
      body[a.prompt.key] = value.trim();
    }
    setBusy(a.label); setError("");
    try {
      const res = await fetch(a.endpoint, { method: a.method ?? "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Action failed");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy("");
    }
  }

  const visible = actions.filter((a) => !a.hidden);
  if (visible.length === 0 && !backHref) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {visible.map((a) => (
        <Button key={a.label + a.endpoint} variant={a.variant ?? "secondary"} disabled={busy === a.label} onClick={() => run(a)}>
          {busy === a.label ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : null}
          {a.label}
        </Button>
      ))}
      {backHref && <Button variant="ghost" onClick={() => router.push(backHref)}>← Back</Button>}
      {error && <span className="text-xs text-rose-600">{error}</span>}
    </div>
  );
}
