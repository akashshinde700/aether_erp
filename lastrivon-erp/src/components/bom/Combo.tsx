"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, X } from "lucide-react";
import { cn } from "../ui";

const noopSubscribe = () => () => {};

export type ComboOption = {
  value: string;
  /** Main text, e.g. "RB-20-SS304 · Round bar 20 mm SS304". */
  label: string;
  /** Second line in the list (stock, UOM, type …). */
  sub?: string;
  /** Extra searchable text that is not shown (part no., size, GSTIN …). */
  keywords?: string;
  /** Small right-aligned tag in the list, e.g. "Sub-BOM". */
  tag?: string;
  disabled?: boolean;
};

const MAX_SHOWN = 60;

/**
 * Searchable single-select ("combobox"). Type any part of the code / name / keywords —
 * several words narrow the list (all must match). ↑ ↓ move, Enter or Tab picks, Esc
 * restores. The list renders in a portal so it is never clipped by scrolling tables.
 */
export function Combo({
  id, options, value, onChange, placeholder = "Search…", ariaLabel, invalid, onEnter, clearable = true,
  disabled, className, inputClassName, autoFocus, emptyText = "No matches",
}: {
  id?: string;
  options: ComboOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  invalid?: boolean;
  /** Enter pressed while the list is closed (e.g. jump to the next field). */
  onEnter?: () => void;
  clearable?: boolean;
  disabled?: boolean;
  className?: string;
  inputClassName?: string;
  autoFocus?: boolean;
  emptyText?: string;
}) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState(false);
  const [active, setActive] = useState(0);
  const [rect, setRect] = useState<{ top: number; left: number; width: number; up: boolean } | null>(null);
  // The listbox is portalled to <body>, which exists only on the client.
  const mounted = useSyncExternalStore(noopSubscribe, () => true, () => false);

  const selected = useMemo(() => options.find((o) => o.value === value) ?? null, [options, value]);

  const filtered = useMemo(() => {
    const tokens = editing ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];
    if (!tokens.length) return options;
    const scored: { o: ComboOption; score: number }[] = [];
    for (const o of options) {
      const label = o.label.toLowerCase();
      const hay = `${label} ${(o.sub ?? "").toLowerCase()} ${(o.keywords ?? "").toLowerCase()}`;
      if (!tokens.every((t) => hay.includes(t))) continue;
      const first = tokens[0];
      const score = label.startsWith(first) ? 0 : label.includes(` ${first}`) || label.includes(`·${first}`) ? 1 : 2;
      scored.push({ o, score });
    }
    return scored.sort((x, y) => x.score - y.score).map((s) => s.o);
  }, [options, query, editing]);
  const shown = filtered.slice(0, MAX_SHOWN);

  function place() {
    const el = inputRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    const up = below < 260 && r.top > below;
    setRect({ top: up ? r.top : r.bottom, left: r.left, width: Math.max(r.width, 280), up });
  }

  useLayoutEffect(() => {
    if (!open) return;
    place();
    const onMove = () => place();
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  function openList() {
    if (disabled) return;
    const idx = selected ? Math.max(0, options.indexOf(selected)) : 0;
    setActive(editing ? 0 : Math.min(idx, MAX_SHOWN - 1));
    setOpen(true);
  }

  function pick(o: ComboOption | undefined) {
    if (!o || o.disabled) return;
    onChange(o.value);
    setEditing(false);
    setQuery("");
    setOpen(false);
  }

  function close() {
    setOpen(false);
    setEditing(false);
    setQuery("");
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) openList();
      else setActive((a) => Math.min(a + 1, Math.max(shown.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) openList();
      else setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (open && shown.length && (editing || shown[active]?.value !== value)) pick(shown[active]);
      else { close(); onEnter?.(); }
    } else if (e.key === "Tab") {
      if (open && editing && query.trim() && shown.length) pick(shown[active]);
      else close();
    } else if (e.key === "Escape") {
      if (open) { e.preventDefault(); close(); }
    }
  }

  const display = editing ? query : selected ? selected.label : "";
  const activeId = open && shown[active] ? `${listId}-o-${active}` : undefined;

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
        aria-activedescendant={activeId}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        spellCheck={false}
        autoFocus={autoFocus}
        disabled={disabled}
        placeholder={selected ? undefined : placeholder}
        value={display}
        title={selected ? `${selected.label}${selected.sub ? ` — ${selected.sub}` : ""}` : undefined}
        onFocus={(e) => { e.currentTarget.select(); openList(); }}
        onClick={() => { if (!open) openList(); }}
        onBlur={() => close()}
        onChange={(e) => { setQuery(e.target.value); setEditing(true); setActive(0); if (!open) setOpen(true); }}
        onKeyDown={onKeyDown}
        className={cn(
          "w-full rounded-md border-0 bg-white py-1.5 pl-2.5 pr-12 text-sm text-slate-900 ring-1 ring-inset placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500 disabled:bg-slate-50",
          invalid ? "ring-rose-400" : "ring-slate-300",
          inputClassName,
        )}
      />
      <div className="pointer-events-none absolute inset-y-0 right-1.5 flex items-center gap-0.5">
        {clearable && selected && !disabled && (
          <button
            type="button"
            tabIndex={-1}
            aria-label="Clear"
            className="pointer-events-auto rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            onMouseDown={(e) => { e.preventDefault(); onChange(""); setQuery(""); setEditing(false); inputRef.current?.focus(); }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <ChevronDown className="h-4 w-4 text-slate-400" />
      </div>
      {mounted && open && rect && createPortal(
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={ariaLabel}
          style={{
            position: "fixed",
            left: rect.left,
            width: rect.width,
            ...(rect.up ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.top + 4 }),
          }}
          className="z-[70] max-h-72 overflow-auto rounded-lg bg-white py-1 text-sm shadow-xl ring-1 ring-slate-200"
          onMouseDown={(e) => e.preventDefault()}
        >
          {shown.length === 0 && <li className="px-3 py-2 text-slate-400">{emptyText}</li>}
          {shown.map((o, i) => (
            <li
              key={o.value}
              id={`${listId}-o-${i}`}
              data-index={i}
              role="option"
              aria-selected={o.value === value}
              aria-disabled={o.disabled || undefined}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(o)}
              className={cn(
                "flex cursor-pointer items-start gap-2 px-3 py-1.5",
                i === active ? "bg-indigo-50" : "",
                o.value === value ? "font-semibold" : "",
                o.disabled ? "cursor-not-allowed opacity-50" : "",
              )}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-slate-800">{o.label}</span>
                {o.sub && <span className="block truncate text-[11px] font-normal text-slate-500">{o.sub}</span>}
              </span>
              {o.tag && <span className="mt-0.5 shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">{o.tag}</span>}
            </li>
          ))}
          {filtered.length > shown.length && (
            <li className="px-3 py-1.5 text-[11px] text-slate-400">{filtered.length - shown.length} more — keep typing to narrow</li>
          )}
        </ul>,
        document.body,
      )}
    </div>
  );
}
