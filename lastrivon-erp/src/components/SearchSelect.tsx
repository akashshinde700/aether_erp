"use client";

/**
 * Type-ahead select. Two modes:
 *
 *  • Static options (default): a real <select> stays the control — it holds the value, the
 *    `name`/`required` form semantics, native keyboard focus and works with automation that
 *    calls selectOption(). Pointer clicks, Enter/Space/arrows and typing open a searchable
 *    list instead of the native dropdown. Nothing extra is in the DOM while it is closed.
 *  • Async (`loadOptions`): a combobox button plus a hidden input; options come from the
 *    loader as the user types (debounced, stale requests aborted).
 *
 * The list is portalled to <body> so table wrappers (overflow-x-auto) and dialogs never clip it.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronsUpDown, LoaderCircle, Search, X } from "lucide-react";
import { clsx } from "../lib/cn";
import { highlightSegments, normalizeText, queryTokens } from "../lib/nav";

export type SearchSelectOption = {
  value: string | number;
  label: string;
  /** Secondary text shown on the right of the row (code, GSTIN, rate, stock…); searchable. */
  sub?: string;
  /** Extra searchable text that is not shown. */
  keywords?: string;
  disabled?: boolean;
};

export type SearchSelectProps = {
  value: string | number | null | undefined;
  onChange: (value: string, option: SearchSelectOption | null) => void;
  /** Static options. In async mode they are shown before the user types. */
  options?: SearchSelectOption[];
  /** Async search: makes the control a button + hidden input. */
  loadOptions?: (query: string, signal: AbortSignal) => Promise<SearchSelectOption[]>;
  /** Async mode: label of the current value before any options are loaded. */
  selectedLabel?: string;
  /** Async mode: characters needed before the loader runs (default 1). */
  minQueryLength?: number;
  /** Text of the empty choice (and the control text when nothing is chosen). */
  placeholder?: string;
  /** Offer an empty choice (default true). Not added when `options` already has value "". */
  allowEmpty?: boolean;
  /** Field name for assistive tech, e.g. "Party" → "Search Party". */
  label?: string;
  /** Show the × clear button when a value is chosen (default: allowEmpty). */
  clearable?: boolean;
  emptyText?: string;
  /** Rows rendered at most (default 100); the footer says how many more match. */
  limit?: number;
  name?: string;
  id?: string;
  required?: boolean;
  disabled?: boolean;
  /** Classes for the visible control (merged after the default input styles). */
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
};

const CONTROL =
  "w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-indigo-500 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500";

type Prepared = { opt: SearchSelectOption; value: string; label: string; hay: string; index: number };

function prepare(options: SearchSelectOption[]): Prepared[] {
  return options.map((opt, index) => {
    const label = normalizeText(opt.label);
    return {
      opt, index, label,
      value: String(opt.value),
      hay: [label, normalizeText(opt.sub ?? ""), normalizeText(opt.keywords ?? "")].join(" \u0001 "),
    };
  });
}

/** Every token must appear (label, sub or keywords); label prefix / word-start matches first. */
function rank(list: Prepared[], query: string): Prepared[] {
  const tokens = queryTokens(query);
  if (!tokens.length) return list;
  const full = normalizeText(query.trim());
  const scored: { p: Prepared; r: number }[] = [];
  for (const p of list) {
    if (p.value === "") continue; // the empty choice only shows while the query is empty
    let ok = true;
    for (const t of tokens) if (!p.hay.includes(t)) { ok = false; break; }
    if (!ok) continue;
    let r = 4;
    if (p.label === full) r = 0;
    else if (p.label.startsWith(full)) r = 1;
    else {
      const words = p.label.split(/[^a-z0-9]+/).filter(Boolean);
      if (tokens.every((t) => words.some((w) => w.startsWith(t)))) r = 2;
      else if (tokens.every((t) => p.label.includes(t))) r = 3;
    }
    scored.push({ p, r });
  }
  scored.sort((a, b) => a.r - b.r || a.p.index - b.p.index);
  return scored.map((s) => s.p);
}

function Highlight({ text, query }: { text: string; query: string }): ReactNode {
  const parts = highlightSegments(text, query);
  return parts.map((s, i) => (s.match ? <mark key={i} className="rounded-sm bg-amber-100 px-0 text-inherit">{s.text}</mark> : <span key={i}>{s.text}</span>));
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Move focus to the next/previous tabbable element after `from` (Tab out of the popup). */
function focusNeighbour(from: HTMLElement | null, backwards: boolean): void {
  if (!from) return;
  const all = Array.from(document.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.tabIndex >= 0 && (el.offsetParent !== null || el === from) && !el.closest("[data-searchselect-popup]"),
  );
  const at = all.indexOf(from);
  const next = at === -1 ? null : all[at + (backwards ? -1 : 1)];
  (next ?? from).focus();
}

export function SearchSelect(props: SearchSelectProps) {
  const {
    value, onChange, options = [], loadOptions, selectedLabel, minQueryLength = 1,
    placeholder = "Select…", allowEmpty = true, label, clearable, emptyText, limit = 100,
    name, id, required, disabled, className,
  } = props;
  const isAsync = typeof loadOptions === "function";
  const strValue = value == null ? "" : String(value);
  const hasBlankOption = options.some((o) => String(o.value) === "");
  const addBlank = allowEmpty && !hasBlankOption;
  const showClear = (clearable ?? allowEmpty) && strValue !== "" && !disabled;

  const listId = useId();
  const controlRef = useRef<HTMLSelectElement | HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number } | null>(null);
  const [remote, setRemote] = useState<SearchSelectOption[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [labelCache, setLabelCache] = useState<Record<string, string>>({});

  const blank: SearchSelectOption = useMemo(() => ({ value: "", label: placeholder }), [placeholder]);
  const staticAll = useMemo(() => (addBlank ? [blank, ...options] : options), [addBlank, blank, options]);
  const preparedStatic = useMemo(() => prepare(staticAll), [staticAll]);
  const preparedRemote = useMemo(() => (remote ? prepare(remote) : null), [remote]);

  // Async mode shows the loader's results as-is (the server already matched them).
  const matches = useMemo(() => {
    if (isAsync && preparedRemote && query.trim().length >= minQueryLength) return preparedRemote;
    return rank(preparedStatic, query);
  }, [isAsync, preparedRemote, preparedStatic, query, minQueryLength]);
  const shown = matches.slice(0, limit);

  const findOption = useCallback(
    (v: string) => options.find((o) => String(o.value) === v) ?? remote?.find((o) => String(o.value) === v) ?? null,
    [options, remote],
  );

  const firstEnabled = useCallback((list: Prepared[], from = 0, step = 1) => {
    for (let i = from; i >= 0 && i < list.length; i += step) if (!list[i].opt.disabled) return i;
    return -1;
  }, []);

  /* ── open / close ── */
  const openList = useCallback((initialQuery = "") => {
    if (disabled) return;
    setQuery(initialQuery);
    setLoadError(false);
    setOpen(true);
  }, [disabled]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    setQuery("");
    setRemote(null);
    if (refocus) controlRef.current?.focus();
  }, []);

  const choose = useCallback((p: Prepared | undefined) => {
    if (!p || p.opt.disabled) return;
    if (p.value !== "") setLabelCache((c) => (c[p.value] === p.opt.label ? c : { ...c, [p.value]: p.opt.label }));
    if (p.value !== strValue) onChange(p.value, p.value === "" ? null : p.opt);
    close(true);
  }, [close, onChange, strValue]);

  // Active row: the current value when the list opens / the query is cleared, else the first match.
  useEffect(() => {
    if (!open) return;
    if (!query.trim()) {
      const at = shown.findIndex((p) => p.value === strValue);
      // Keyboard highlight follows the list as it opens or new results arrive (asynchronously in async mode).
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setActive(at >= 0 ? at : Math.max(0, firstEnabled(shown)));
    } else {
      setActive(Math.max(0, firstEnabled(shown)));
    }
    // shown changes with query/results only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, remote]);

  /* ── async loading ── */
  useEffect(() => {
    if (!isAsync || !open) return;
    const q = query.trim();
    // The effect owns the remote request: a query that is too short clears its results and spinner.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (q.length < minQueryLength) { setRemote(null); setLoading(false); return; }
    const ctrl = new AbortController();
    setLoading(true);
    const t = setTimeout(() => {
      loadOptions!(q, ctrl.signal)
        .then((rows) => { if (!ctrl.signal.aborted) { setRemote(rows); setLoadError(false); } })
        .catch(() => { if (!ctrl.signal.aborted) setLoadError(true); })
        .finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    }, 200);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [isAsync, open, query, minQueryLength, loadOptions]);

  /* ── positioning (fixed, portalled) ── */
  const place = useCallback(() => {
    const el = controlRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.visualViewport?.height ?? window.innerHeight;
    if (r.bottom < 0 || r.top > vh) { close(false); return; }
    const width = Math.min(Math.max(r.width, 288), vw - 16);
    const left = Math.min(Math.max(8, r.left), Math.max(8, vw - width - 8));
    const below = vh - r.bottom - 8;
    const above = r.top - 8;
    if (below < 240 && above > below) {
      setPos({ bottom: window.innerHeight - r.top + 4, left, width, maxHeight: Math.max(160, Math.min(380, above - 4)) });
    } else {
      setPos({ top: r.bottom + 4, left, width, maxHeight: Math.max(160, Math.min(380, below - 4)) });
    }
  }, [close]);

  useLayoutEffect(() => {
    // The popup position is measured from the DOM (layout effect); closing forgets it.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!open) { setPos(null); return; }
    place();
    let frame = 0;
    const onMove = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); };
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    window.visualViewport?.addEventListener("resize", onMove);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
      window.visualViewport?.removeEventListener("resize", onMove);
    };
  }, [open, place]);

  useEffect(() => {
    if (open && pos) inputRef.current?.focus({ preventScroll: true });
  }, [open, pos]);

  // Click outside closes without changing the value (focus stays where the user clicked).
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (popRef.current?.contains(t)) return;
      if (controlRef.current?.parentElement?.contains(t)) return;
      close(false);
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [open, close]);

  // Keep the active row in view.
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  /* ── keyboard ── */
  function onControlKeyDown(e: ReactKeyboardEvent<HTMLSelectElement | HTMLButtonElement>) {
    if (disabled || e.ctrlKey || e.metaKey) return;
    const k = e.key;
    if (k === "Enter" || k === " " || k === "ArrowDown" || k === "ArrowUp" || k === "F4") {
      e.preventDefault();
      openList("");
      return;
    }
    if (k === "Backspace" || k === "Delete") {
      if (showClear && isAsync) { e.preventDefault(); onChange("", null); }
      return;
    }
    if (k.length === 1 && !e.altKey) {
      e.preventDefault();
      openList(k);
    }
  }

  function move(step: number) {
    if (!shown.length) return;
    let i = active;
    for (let n = 0; n < shown.length; n++) {
      i = Math.min(shown.length - 1, Math.max(0, i + step));
      if (!shown[i].opt.disabled) break;
      if (i === 0 || i === shown.length - 1) break;
    }
    setActive(i);
  }

  function onInputKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    switch (e.key) {
      case "ArrowDown": e.preventDefault(); move(1); break;
      case "ArrowUp": e.preventDefault(); move(-1); break;
      case "PageDown": e.preventDefault(); move(10); break;
      case "PageUp": e.preventDefault(); move(-10); break;
      case "Enter": e.preventDefault(); choose(shown[active]); break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation();
        close(true);
        break;
      case "Tab": {
        e.preventDefault();
        const typed = query.trim() !== "";
        if (typed && shown[active]) {
          const p = shown[active];
          if (!p.opt.disabled && p.value !== strValue) {
            if (p.value !== "") setLabelCache((c) => ({ ...c, [p.value]: p.opt.label }));
            onChange(p.value, p.value === "" ? null : p.opt);
          }
        }
        const ctl = controlRef.current;
        close(false);
        requestAnimationFrame(() => focusNeighbour(ctl, e.shiftKey));
        break;
      }
      default: break;
    }
  }

  /* ── control ── */
  const displayLabel = strValue === ""
    ? ""
    : findOption(strValue)?.label ?? labelCache[strValue] ?? selectedLabel ?? strValue;
  const activeId = shown[active] ? `${listId}-opt-${active}` : undefined;
  const searchName = label ? `Search ${label}` : "Search options";

  const clearButton = showClear ? (
    <button
      type="button"
      aria-label={label ? `Clear ${label}` : "Clear selection"}
      title="Clear"
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => { e.preventDefault(); onChange("", null); controlRef.current?.focus(); }}
      className={clsx("z-[1] mr-7 grid h-5 w-5 place-items-center self-center justify-self-end rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400", "[grid-area:1/1]")}
    >
      <X className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  ) : null;

  const control = isAsync ? (
    <>
      <button
        ref={(el) => { controlRef.current = el; }}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        // Named even outside a <label>: the field's label plus the value shown on the button.
        aria-label={props["aria-label"] ?? (label ? (displayLabel ? `${label}: ${displayLabel}` : label) : undefined)}
        aria-describedby={props["aria-describedby"]}
        aria-required={required || undefined}
        disabled={disabled}
        onClick={() => (open ? close(true) : openList(""))}
        onKeyDown={onControlKeyDown}
        className={clsx(CONTROL, "flex items-center gap-2 text-left [grid-area:1/1]", showClear && "pr-14", className)}
      >
        <span className={clsx("min-w-0 flex-1 truncate", !displayLabel && "text-slate-400")}>{displayLabel || placeholder}</span>
        <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
      </button>
      {name && <input type="hidden" name={name} value={strValue} />}
    </>
  ) : (
    <>
      <select
        ref={(el) => { controlRef.current = el; }}
        id={id}
        name={name}
        required={required}
        disabled={disabled}
        value={strValue}
        aria-label={props["aria-label"] ?? label}
        aria-describedby={props["aria-describedby"]}
        aria-haspopup="listbox"
        aria-expanded={open}
        onChange={(e) => onChange(e.target.value, e.target.value === "" ? null : findOption(e.target.value))}
        onKeyDown={onControlKeyDown}
        className={clsx(CONTROL, "pointer-events-none [grid-area:1/1]", showClear && "pr-14", className)}
      >
        {addBlank && <option value="">{placeholder}</option>}
        {options.map((o, i) => (
          <option key={`${String(o.value)}-${i}`} value={o.value} disabled={o.disabled}>{o.label}</option>
        ))}
      </select>
      {!disabled && (
        // Pointer layer: opens the searchable list instead of the native dropdown. Hidden from
        // assistive tech — keyboard and screen-reader users operate the <select> itself.
        <span
          aria-hidden="true"
          data-searchselect-trigger=""
          className="cursor-pointer [grid-area:1/1]"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => { e.preventDefault(); if (open) close(true); else openList(""); }}
        />
      )}
    </>
  );

  const popup = open && pos && typeof document !== "undefined" ? createPortal(
    <div
      ref={popRef}
      data-searchselect-popup=""
      style={{ position: "fixed", top: pos.top, bottom: pos.bottom, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }}
      className="z-[90] flex flex-col overflow-hidden rounded-lg bg-white shadow-xl ring-1 ring-slate-200"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-slate-100 px-2.5">
        <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeId}
          aria-autocomplete="list"
          aria-label={searchName}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onInputKeyDown}
          onBlur={(e) => {
            // Focus moved to another field (keyboard or script): close. Pointer clicks outside
            // are handled by the mousedown listener; a null target (scrollbar, page) is ignored.
            const to = e.relatedTarget as Node | null;
            if (to && !popRef.current?.contains(to) && to !== controlRef.current) close(false);
          }}
          placeholder="Type to search…"
          className="min-w-0 flex-1 bg-transparent py-2 text-sm text-slate-900 outline-none placeholder:text-slate-400"
        />
        {loading && <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-slate-400" aria-hidden="true" />}
      </div>
      <ul ref={listRef} id={listId} role="listbox" aria-label={label ?? "Options"} className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
        {shown.map((p, i) => {
          const selected = p.value === strValue;
          return (
            <li
              key={`${p.value}-${p.index}`}
              id={`${listId}-opt-${i}`}
              data-index={i}
              role="option"
              aria-selected={selected}
              aria-disabled={p.opt.disabled || undefined}
              onMouseDown={(e) => { e.preventDefault(); choose(p); }}
              onMouseMove={() => { if (i !== active) setActive(i); }}
              className={clsx(
                "flex min-h-9 cursor-pointer items-center gap-2 px-3 py-1.5 text-sm",
                i === active ? "bg-indigo-50 text-indigo-900" : "text-slate-700",
                p.opt.disabled && "cursor-not-allowed opacity-50",
                p.value === "" && "italic text-slate-500",
              )}
            >
              <span className="min-w-0 flex-1 truncate"><Highlight text={p.opt.label} query={query} /></span>
              {p.opt.sub && <span className="max-w-[45%] shrink-0 truncate text-[11px] text-slate-400"><Highlight text={p.opt.sub} query={query} /></span>}
              {selected && <Check className="h-3.5 w-3.5 shrink-0 text-indigo-600" aria-hidden="true" />}
            </li>
          );
        })}
        {shown.length === 0 && (
          <li role="presentation" className="px-3 py-5 text-center text-xs text-slate-400">
            {loading ? "Searching…" : loadError ? "Could not load options — check your connection." : isAsync && query.trim().length < minQueryLength ? "Type to search…" : (emptyText ?? `No match for “${query.trim()}”`)}
          </li>
        )}
      </ul>
      {matches.length > shown.length && (
        <div className="shrink-0 border-t border-slate-100 px-3 py-1.5 text-[11px] text-slate-400" aria-live="polite">
          Showing {shown.length} of {matches.length} — keep typing to narrow
        </div>
      )}
    </div>,
    document.body,
  ) : null;

  return (
    <div className="grid">
      {control}
      {clearButton}
      {popup}
    </div>
  );
}

/** Convert DocForm/EntityForm style `{ value, label }` options. */
export function toSearchOptions(opts: { value: string | number; label: string }[] | undefined): SearchSelectOption[] {
  return (opts ?? []).map((o) => ({ value: o.value, label: o.label }));
}
