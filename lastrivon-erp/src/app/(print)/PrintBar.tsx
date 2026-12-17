"use client";

import { Printer, ArrowLeft } from "lucide-react";

export function PrintBar({ backHref }: { backHref: string }) {
  return (
    <div className="mb-4 flex items-center justify-between print:hidden">
      <a href={backHref} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-1.5 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50">
        <ArrowLeft className="h-3.5 w-3.5" /> Back to document
      </a>
      <button onClick={() => window.print()}
        className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700">
        <Printer className="h-3.5 w-3.5" /> Print / Save as PDF
      </button>
    </div>
  );
}
