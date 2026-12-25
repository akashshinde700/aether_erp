"use client";

import { Printer } from "lucide-react";

/** Prints the current report (the filter bar carries print:hidden; ReportPrintStyles hides the app shell). */
export function PrintButton({ label = "Print" }: { label?: string }) {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50"
    >
      <Printer className="h-4 w-4" />
      {label}
    </button>
  );
}
