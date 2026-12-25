"use client";

import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, Search, X } from "lucide-react";

export type PartyOption = { id: number; name: string; code: string; city: string | null; gstin: string | null };

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Keyboard-friendly searchable party select (name, code, city or GSTIN). */
export function PartyPicker({
  options, value, onChange, placeholder = "Search by name, code, city or GSTIN", invalid = false, inputId,
}: {
  options: PartyOption[];
  value: number | null;
  onChange: (id: number | null) => void;
  placeholder?: string;
  invalid?: boolean;
  inputId?: string;
}) {
  const listId = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const selected = options.find((o) => o.id === value) ?? null;

  const matches = useMemo(() => {
    const q = norm(query);
    const list = q
      ? options.filter((o) => norm(`${o.name} ${o.code} ${o.city ?? ""} ${o.gstin ?? ""}`).includes(q))
      : options;
    return list.slice(0, 50);
  }, [options, query]);

  function pick(o: PartyOption) {
    onChange(o.id);
    setQuery("");
    setOpen(false);
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(i + 1, Math.max(0, matches.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      if (open && matches[active]) {
        e.preventDefault();
        pick(matches[active]);
      }
    } else if (e.key === "Escape") {
      if (open) {
        e.stopPropagation();
        setOpen(false);
      }
    }
  }

  const shown = open ? query : selected ? `${selected.name} (${selected.code})` : query;
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" aria-hidden="true" />
      <input
        ref={input}
        id={inputId}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-invalid={invalid || undefined}
        aria-activedescendant={open && matches[active] ? `${listId}-${matches[active].id}` : undefined}
        value={shown}
        placeholder={placeholder}
        autoComplete="off"
        onFocus={() => { setOpen(true); setActive(0); }}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); setActive(0); }}
        onKeyDown={onKey}
        className={`w-full rounded-md border-0 bg-white py-2 pl-8 pr-14 text-sm text-slate-900 ring-1 ring-inset placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500 ${invalid ? "ring-rose-400" : "ring-slate-300"}`}
      />
      <div className="absolute right-1.5 top-1.5 flex items-center gap-0.5">
        {selected && (
          <button type="button" aria-label="Clear party" onClick={() => { onChange(null); setQuery(""); input.current?.focus(); }}
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <ChevronDown className="h-4 w-4 text-slate-400" aria-hidden="true" />
      </div>
      {open && (
        <ul id={listId} role="listbox" className="absolute z-30 mt-1 max-h-64 w-full overflow-y-auto rounded-md bg-white py-1 text-sm shadow-lg ring-1 ring-slate-200">
          {matches.length === 0 && <li className="px-3 py-2 text-slate-400">No matching party</li>}
          {matches.map((o, i) => (
            <li
              key={o.id}
              id={`${listId}-${o.id}`}
              role="option"
              aria-selected={o.id === value}
              onMouseDown={(e) => { e.preventDefault(); pick(o); }}
              onMouseEnter={() => setActive(i)}
              className={`cursor-pointer px-3 py-1.5 ${i === active ? "bg-indigo-50" : ""}`}
            >
              <div className="font-medium text-slate-800">{o.name}</div>
              <div className="text-[11px] text-slate-500">{[o.code, o.city, o.gstin].filter(Boolean).join(" · ")}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
