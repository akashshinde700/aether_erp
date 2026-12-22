"use client";

import { useEffect } from "react";

/**
 * Route-level error boundary for unexpected render/runtime failures.
 * Shows a neutral recovery screen and never exposes stack traces or internals.
 */
export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[app/error]", error);
  }, [error]);

  return (
    <main className="mx-auto flex min-h-[70vh] max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
      <div className="rounded-full bg-rose-50 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-rose-700 ring-1 ring-rose-200">
        Something went wrong
      </div>
      <h1 className="text-xl font-bold text-slate-900">This screen could not be loaded</h1>
      <p className="text-sm text-slate-500">
        The request failed before the page finished rendering. Your data was not changed.
        Try again, or go back to the dashboard.
      </p>
      {error.digest ? (
        <p className="font-mono text-[11px] text-slate-400">Reference: {error.digest}</p>
      ) : null}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <button
          type="button"
          onClick={() => reset()}
          className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700"
        >
          Try again
        </button>
        <a
          href="/home"
          className="rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50"
        >
          Back to dashboard
        </a>
      </div>
    </main>
  );
}
