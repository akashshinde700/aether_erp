/**
 * Class names for measurement-grid cells. The grid renders plain elements with exactly one background,
 * one text colour and one ring colour per state: Tailwind emits same-property utilities in a fixed
 * order, not in the order they are written, so layering a "red" class over a base "white" one (as
 * cn(base, tone) on the shared Input does) leaves the base colour showing.
 */

export type CellState = { ng: boolean; invalid: boolean; missing: boolean; ok: boolean };

/** Layout of a typed (numeric / text) cell; colours come from cellTone. */
export const CELL_INPUT_BASE =
  "block w-full min-w-0 rounded border-0 px-1.5 py-1.5 text-center text-xs tabular-nums ring-1 ring-inset placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-indigo-500";

/** Layout of a read-only typed cell. */
export const CELL_VIEW_BASE = "block rounded px-1.5 py-1.5 text-center tabular-nums ring-1 ring-inset";

/** Layout of an OK / NG toggle cell; colours come from checkTone. */
export const CELL_CHECK_BASE =
  "w-full rounded px-2 py-1.5 text-xs font-semibold ring-1 ring-inset focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:cursor-default";

export function cellTone(s: CellState): string {
  if (s.ng) return "bg-rose-50 text-rose-700 font-semibold ring-rose-400";
  if (s.invalid) return "bg-amber-50 text-amber-800 ring-amber-400";
  if (s.missing) return "bg-amber-50/40 text-slate-900 ring-amber-300";
  if (s.ok) return "bg-white text-slate-900 ring-emerald-200";
  return "bg-white text-slate-900 ring-slate-200";
}

export function checkTone(passFail: boolean | null, missing: boolean): string {
  if (passFail === true) return "bg-emerald-50 text-emerald-700 ring-emerald-200";
  if (passFail === false) return "bg-rose-50 text-rose-700 ring-rose-400";
  if (missing) return "bg-amber-50/40 text-slate-400 ring-amber-300";
  return "bg-white text-slate-400 ring-slate-200";
}
