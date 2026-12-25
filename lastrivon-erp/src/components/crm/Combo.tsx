"use client";

import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, X } from "lucide-react";
import { cn } from "../ui";

export type ComboOption = { value: string; label: string; sub?: string; group?: string };

/**
 * Searchable select: type any part of the name / code / city to filter (every word must
 * match), arrow keys to move, Enter to pick, Esc to close. Long customer and lead lists
 * stay usable without scrolling a native dropdown.
 */
export function Combo({
  value, onChange, options, placeholder = "Type to search…", disabled, id, ariaLabel, allowClear = true,
  emptyText = "No matches", autoFocus, invalid, className,
}: {
  value: string; onChange: (value: string) => void; options: ComboOption[]; placeholder?: string; disabled?: boolean;
  id?: string; ariaLabel?: string; allowClear?: boolean; emptyText?: string; autoFocus?: boolean; invalid?: boolean; className?: string;
}) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const selected = options.find((o) => o.value === value) ?? null;

  const results = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hits = words.length
      ? options.filter((o) => {
        const hay = `${o.label} ${o.sub ?? ""}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      : options;
    return hits.slice(0, 80);
  }, [options, query]);

  function openList() {
    if (disabled) return;
    setQuery("");
    const idx = selected ? options.findIndex((o) => o.value === selected.value) : 0;
    setActive(idx >= 0 && idx < 80 ? idx : 0);
    setOpen(true);
  }

  function choose(o: ComboOption) {
    onChange(o.value);
    setQuery("");
    setOpen(false);
  }

  function scrollActive(next: number) {
    const el = listRef.current?.children.item(next) as HTMLElement | null;
    el?.scrollIntoView({ block: "nearest" });
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) { openList(); return; }
      const next = Math.min(results.length - 1, active + 1);
      setActive(next); scrollActive(next);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const next = Math.max(0, active - 1);
      setActive(next); scrollActive(next);
    } else if (e.key === "Enter") {
      if (open && results[active]) { e.preventDefault(); choose(results[active]); }
    } else if (e.key === "Escape") {
      if (open) { e.preventDefault(); setOpen(false); setQuery(""); }
    } else if (e.key === "Backspace" && !open && value && allowClear) {
      onChange("");
    }
  }

  return (
    <div className={cn("relative", className)}>
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && results[active] ? `${listId}-${active}` : undefined}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        autoFocus={autoFocus}
        disabled={disabled}
        placeholder={selected ? selected.label : placeholder}
        value={open ? query : selected?.label ?? ""}
        onFocus={openList}
        onClick={() => { if (!open) openList(); }}
        onChange={(e) => { setQuery(e.target.value); setActive(0); if (!open) setOpen(true); }}
        onBlur={() => window.setTimeout(() => { setOpen(false); setQuery(""); }, 120)}
        onKeyDown={onKeyDown}
        className={cn(
          "w-full rounded-md border-0 bg-white py-2 pl-3 pr-14 text-sm text-slate-900 ring-1 ring-inset placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500 disabled:bg-slate-50 disabled:text-slate-500",
          invalid ? "ring-rose-400" : "ring-slate-300",
        )}
      />
      <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center gap-1 pr-2">
        {allowClear && value && !disabled && (
          <button type="button" tabIndex={-1} aria-label="Clear selection"
            onMouseDown={(e) => { e.preventDefault(); onChange(""); inputRef.current?.focus(); }}
            className="pointer-events-auto rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <ChevronDown className="h-4 w-4 text-slate-400" aria-hidden="true" />
      </div>
      {selected?.sub && !open && <span className="sr-only">{selected.sub}</span>}
      {open && (
        <ul ref={listRef} id={listId} role="listbox"
          className="absolute z-40 mt-1 max-h-64 w-full min-w-[14rem] overflow-y-auto rounded-md bg-white py-1 text-sm shadow-lg ring-1 ring-slate-200">
          {results.length === 0 && <li className="px-3 py-2 text-xs text-slate-400">{emptyText}</li>}
          {results.map((o, i) => (
            <li key={o.value} id={`${listId}-${i}`} role="option" aria-selected={o.value === value}
              onMouseDown={(e) => { e.preventDefault(); choose(o); }}
              onMouseEnter={() => setActive(i)}
              className={cn("cursor-pointer px-3 py-1.5", i === active ? "bg-indigo-50 text-indigo-800" : "text-slate-700", o.value === value && "font-semibold")}>
              <span className="block truncate">{o.label}</span>
              {o.sub && <span className="block truncate text-[11px] text-slate-400">{o.sub}</span>}
            </li>
          ))}
          {results.length === 80 && <li className="px-3 py-1.5 text-[11px] text-slate-400">Keep typing to narrow the list…</li>}
        </ul>
      )}
    </div>
  );
}
