"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, LoaderCircle } from "lucide-react";
import { Button, PageHeader } from "@/components/ui";

const linkCls = "inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50";

/**
 * Links a just-saved quotation to its CRM deal — PUT /api/deals/:id { quotationId }, which also
 * moves an earlier-stage deal to "Proposal" — then opens the deal. On failure the quotation stays
 * saved and the error is shown with a retry and links to both records. With `blocked` (the page
 * found that the deal cannot take this quotation) nothing is sent: the reason is shown instead.
 */
export function LinkQuotationToDeal({ dealId, dealLabel, quotation, blocked = null }: {
  dealId: number;
  dealLabel: string;
  quotation: { id: number; number: string };
  blocked?: string | null;
}) {
  const router = useRouter();
  const started = useRef(false);
  const [busy, setBusy] = useState(!blocked);
  const [error, setError] = useState(blocked ?? "");

  const linkToDeal = useCallback(async () => {
    try {
      const res = await fetch(`/api/deals/${dealId}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ quotationId: quotation.id }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: unknown };
      if (!res.ok) throw new Error(typeof data.error === "string" && data.error ? data.error : `The deal could not be updated (HTTP ${res.status})`);
      router.replace(`/crm/deals/${dealId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The deal could not be updated");
      setBusy(false);
    }
  }, [dealId, quotation.id, router]);

  useEffect(() => {
    // Once per visit: development Strict Mode runs effects twice.
    if (blocked || started.current) return;
    started.current = true;
    void linkToDeal();
  }, [blocked, linkToDeal]);

  function retry() {
    setError("");
    setBusy(true);
    void linkToDeal();
  }

  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Link quotation to deal" subtitle={`Quotation ${quotation.number} is saved.`} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        {busy ? (
          <p role="status" className="flex items-center gap-2 text-sm text-slate-600">
            <LoaderCircle className="h-4 w-4 animate-spin text-indigo-600" aria-hidden="true" />
            Linking {quotation.number} to deal {dealLabel}…
          </p>
        ) : (
          <div className="space-y-4">
            <div role="alert" className="space-y-2">
              <p className="flex items-start gap-2 text-sm font-medium text-slate-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
                Quotation {quotation.number} was saved, but it {blocked ? "was not" : "could not be"} linked to deal {dealLabel}.
              </p>
              <p className={blocked
                ? "rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200"
                : "rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200"}>{error}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!blocked && <Button onClick={retry}>Try again</Button>}
              <Link href={`/quotations/${quotation.id}`} className={linkCls}>Open quotation {quotation.number}</Link>
              <Link href={`/crm/deals/${dealId}`} className={linkCls}>Open deal</Link>
            </div>
            {!blocked && <p className="text-xs text-slate-500">You can also link it later from the quotation panel on the deal page.</p>}
          </div>
        )}
      </div>
    </div>
  );
}
