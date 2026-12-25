"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Ban, RotateCcw, XCircle } from "lucide-react";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";

const ICONS = { ban: Ban, undo: RotateCcw, x: XCircle } as const;

/**
 * A button that asks for a reason in a ReasonDialog, then POSTs `{ reason, ...extraBody }` to
 * `endpoint` and refreshes the page. Shared by the purchase / production detail pages of module C5
 * (GRN reject / cancel, vendor bill cancel, production cancel). The server re-checks every rule; its
 * error message is shown in the dialog. `blockedReason` disables the button and shows why next to it
 * (as text: a disabled button takes no pointer events, so a tooltip alone would never be seen, and
 * touch screens have no hover).
 */
export function ReasonPostButton({
  endpoint, label, title, message, confirmLabel, inputLabel = "Reason", placeholder,
  minLength = 3, icon = "ban", variant = "danger", blockedReason, extraBody,
}: {
  endpoint: string;
  label: string;
  title: string;
  message?: string;
  confirmLabel: string;
  inputLabel?: string;
  placeholder?: string;
  minLength?: number;
  icon?: keyof typeof ICONS;
  variant?: "danger" | "secondary";
  blockedReason?: string | null;
  extraBody?: Record<string, unknown>;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const Icon = ICONS[icon];

  async function run(reason: string) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...(extraBody ?? {}), reason }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "The action failed");
    router.refresh();
  }

  return (
    <div className="inline-flex max-w-md flex-wrap items-center justify-end gap-x-2 gap-y-1">
      <Button size="sm" variant={variant} disabled={Boolean(blockedReason)} title={blockedReason || title} onClick={() => setOpen(true)}>
        <Icon className="h-3.5 w-3.5" aria-hidden="true" /> {label}
      </Button>
      {blockedReason && <span role="note" className="text-[11px] leading-snug text-slate-500">{blockedReason}</span>}
      <ReasonDialog
        open={open}
        title={title}
        label={inputLabel}
        message={message}
        placeholder={placeholder}
        minLength={minLength}
        confirmLabel={confirmLabel}
        tone="danger"
        onConfirm={run}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}
