"use client";

import { useEffect } from "react";
import Link from "next/link";
import { TriangleAlert } from "lucide-react";

/**
 * In-layout error boundary for dashboard pages: the sidebar and top bar stay usable,
 * only the page area shows the failure. `retry` re-fetches and re-renders the segment.
 * Never shows stack traces; server errors only expose their digest.
 */
export default function DashboardError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error("[dashboard/error]", error);
  }, [error]);

  const digest = error instanceof Error ? (error as Error & { digest?: string }).digest : undefined;

  return (
    <div role="alert" className="mx-auto mt-10 max-w-lg rounded-xl bg-white p-6 text-center shadow-sm ring-1 ring-slate-200">
      <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-rose-50 ring-1 ring-rose-200">
        <TriangleAlert className="h-5 w-5 text-rose-600" />
      </div>
      <h2 className="mt-3 text-base font-semibold text-slate-900">This page could not be loaded</h2>
      <p className="mt-1 text-sm text-slate-500">
        Something went wrong while loading this screen. Your data was not changed — try again,
        or pick another page from the menu.
      </p>
      {digest ? <p className="mt-2 font-mono text-[11px] text-slate-400">Reference: {digest}</p> : null}
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        <button type="button" onClick={() => retry()}
          className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">
          Try again
        </button>
        <Link href="/home" className="rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
          Back to dashboard
        </Link>
      </div>
    </div>
  );
}
