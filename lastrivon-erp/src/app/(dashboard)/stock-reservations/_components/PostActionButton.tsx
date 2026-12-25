"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCcw } from "lucide-react";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";

export type PostActionProps = {
  label: string;
  /** API path, e.g. /api/stock-reservations/4/release */
  endpoint: string;
  variant?: "primary" | "secondary" | "danger" | "success";
  /** Ask before posting (plain confirm). */
  confirm?: string;
  /** Ask for a reason first (sent as { reason }). */
  reason?: { title: string; message?: string; confirmLabel?: string; placeholder?: string; tone?: "primary" | "danger" | "success" };
  /** How to summarise the server's reply under the button (props must stay serialisable for server pages). */
  summary?: "reserve" | "indent";
  /** Go here after success instead of refreshing (":id" is replaced by the response id). */
  successHref?: string;
  testId?: string;
};

const qtyText = (v: unknown) => Number(v ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });

function summarise(kind: PostActionProps["summary"], d: Record<string, unknown>): string {
  if (kind === "reserve") {
    const short = Number(d.short ?? 0);
    return `Reserved ${qtyText(d.reserved)}${short > 0.0005 ? ` — still short ${qtyText(short)}` : " — nothing is short"}`;
  }
  if (kind === "indent") {
    if (d.created) return `Indent ${String(d.number)} raised for approval`;
    if (d.number) return `Indent ${String(d.number)} is already open`;
    return "Nothing to indent — free stock or open indents cover the shortage";
  }
  return "";
}

/** A document action button: optional confirm or reason dialog, POST, then refresh. */
export function PostActionButton({ label, endpoint, variant = "secondary", confirm, reason, summary, successHref, testId }: PostActionProps) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  async function post(body: Record<string, unknown>) {
    const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "Action failed");
    setNote(summarise(summary, data));
    if (successHref) router.push(successHref.replace(":id", String(data.id ?? "")));
    else router.refresh();
  }

  async function run() {
    setError("");
    setNote("");
    if (reason) {
      setOpen(true);
      return;
    }
    if (confirm && !window.confirm(confirm)) return;
    setBusy(true);
    try {
      await post({});
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-start gap-1">
      <span data-testid={testId}>
        <Button variant={variant} disabled={busy} onClick={run}>
          {busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : null}
          {label}
        </Button>
      </span>
      {error && <span role="alert" className="max-w-xs text-xs text-rose-600">{error}</span>}
      {note && <span className="max-w-xs text-xs text-emerald-700">{note}</span>}
      {reason && (
        <ReasonDialog
          open={open}
          title={reason.title}
          message={reason.message}
          confirmLabel={reason.confirmLabel ?? label}
          placeholder={reason.placeholder}
          tone={reason.tone ?? "danger"}
          onClose={() => setOpen(false)}
          onConfirm={async (text) => {
            await post({ reason: text });
          }}
        />
      )}
    </span>
  );
}
