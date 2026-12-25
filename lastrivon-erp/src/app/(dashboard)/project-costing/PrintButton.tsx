"use client";

import { Printer } from "lucide-react";

/** Prints the cost sheet (CostSheetPrintStyles hides the app shell; toolbars carry print:hidden). */
export function PrintButton({ label = "Print" }: { label?: string }) {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50"
    >
      <Printer className="h-4 w-4" aria-hidden="true" />
      {label}
    </button>
  );
}

/**
 * Print layout for a page inside the dashboard shell: only the main column prints, on white, without
 * the sidebar, top bar or scroll containers cutting the sheet off.
 */
const PRINT_CSS = `@media print {
  @page { size: A4 landscape; margin: 10mm; }
  html, body { background: #fff !important; }
  div:has(> div > main.dashboard-main) { display: block !important; height: auto !important; min-height: 0 !important; overflow: visible !important; background: #fff !important; }
  div:has(> div > main.dashboard-main) > :not(:has(> main.dashboard-main)) { display: none !important; }
  div:has(> main.dashboard-main) { display: block !important; height: auto !important; padding: 0 !important; overflow: visible !important; }
  div:has(> main.dashboard-main) > :not(main) { display: none !important; }
  main.dashboard-main { display: block !important; height: auto !important; min-height: 0 !important; overflow: visible !important; padding: 0 !important; }
  main.dashboard-main > div { max-width: none !important; padding: 0 !important; }
  main.dashboard-main .overflow-x-auto { overflow: visible !important; }
  .cost-sheet-keep { break-inside: avoid; }
  .cost-sheet table { font-size: 10px; }
}`;

export function CostSheetPrintStyles() {
  return <style>{PRINT_CSS}</style>;
}
