"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { ChevronDown, X } from "lucide-react";
import { cn } from "../ui";

export type PickOption = { value: string; label: string; sub?: string; disabled?: boolean };

const MAX_SHOWN = 60;

/**
 * Type-ahead picker for long lists (parties, items, vendors): type any part of the code,
 * name, GSTIN or city — every word must match. Arrow keys + Enter pick, Esc closes.
 */
export function SearchableSelect({
  options, value, onChange, placeholder = "Type to search…", required, disabled, className,
  allowClear = true, emptyText = "No matches", ariaLabel, inputClassName,
}: {
  options: PickOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  className?: string;
  allowClear?: boolean;
  emptyText?: string;
  ariaLabel?: string;
  inputClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const selected = options.find((o) => o.value === value);
  const [pos, setPos] = useState<CSSProperties | null>(null);

  // The list is fixed-positioned against the input so tables with overflow (line grids, dialogs)
  // never clip it; it opens upwards when there is no room below.
  const place = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const width = Math.min(Math.max(r.width, 288), window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const below = window.innerHeight - r.bottom;
    setPos(below < 220 && r.top > below
      ? { position: "fixed", left, width, bottom: window.innerHeight - r.top + 4, maxHeight: Math.max(120, Math.min(288, r.top - 12)) }
      : { position: "fixed", left, width, top: r.bottom + 4, maxHeight: Math.max(120, Math.min(288, below - 12)) });
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, place]);

  const { shown, total } = useMemo(() => {
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = tokens.length
      ? options.filter((o) => {
          const hay = `${o.label} ${o.sub ?? ""}`.toLowerCase();
          return tokens.every((t) => hay.includes(t));
        })
      : options;
    return { shown: hits.slice(0, MAX_SHOWN), total: hits.length };
  }, [q, options]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQ("");
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  function pick(o: PickOption) {
    if (o.disabled) return;
    onChange(o.value);
    setOpen(false);
    setQ("");
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((a) => Math.min(a + 1, Math.max(shown.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      if (open && shown[active]) {
        e.preventDefault();
        pick(shown[active]);
      }
    } else if (e.key === "Escape") {
      setOpen(false);
      setQ("");
    } else if (e.key === "Tab") {
      setOpen(false);
      setQ("");
    }
  }

  return (
    <div ref={boxRef} className={cn("relative", className)}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        disabled={disabled}
        required={required && !value}
        value={open ? q : selected?.label ?? ""}
        placeholder={selected ? selected.label : placeholder}
        onFocus={() => { setOpen(true); setActive(0); }}
        onClick={() => setOpen(true)}
        onChange={(e) => { setQ(e.target.value); setOpen(true); setActive(0); }}
        onKeyDown={onKeyDown}
        className={cn(
          "w-full rounded-md border-0 bg-white py-2 pl-3 pr-8 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500 disabled:bg-slate-50 disabled:text-slate-500",
          open && selected ? "placeholder:text-slate-700" : "",
          inputClassName,
        )}
      />
      {selected && allowClear && !disabled ? (
        <button type="button" aria-label="Clear selection" tabIndex={-1}
          onClick={() => { onChange(""); setQ(""); inputRef.current?.focus(); }}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
          <X className="h-3.5 w-3.5" />
        </button>
      ) : (
        <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
      )}
      {open && !disabled && pos && (
        <ul id={listId} role="listbox" style={pos}
          className="z-[60] overflow-auto rounded-md bg-white py-1 text-sm shadow-lg ring-1 ring-slate-200">
          {shown.length === 0 && <li className="px-3 py-2 text-slate-400">{emptyText}</li>}
          {shown.map((o, i) => (
            <li key={o.value} role="option" aria-selected={o.value === value} aria-disabled={o.disabled || undefined}
              onMouseDown={(e) => { e.preventDefault(); pick(o); }}
              onMouseEnter={() => setActive(i)}
              className={cn(
                "cursor-pointer px-3 py-1.5",
                i === active && "bg-indigo-50",
                o.value === value && "font-medium text-indigo-700",
                o.disabled && "cursor-not-allowed opacity-50",
              )}>
              <div className="truncate">{o.label}</div>
              {o.sub && <div className="truncate text-[11px] text-slate-400">{o.sub}</div>}
            </li>
          ))}
          {total > shown.length && (
            <li className="border-t border-slate-100 px-3 py-1.5 text-[11px] text-slate-400">
              Showing {shown.length} of {total} — keep typing to narrow down
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
