"use client";

/**
 * Global command palette — Ctrl/⌘+K anywhere, "/" when not typing, or the TopBar search button.
 *
 * Sections: Recent (records opened here + recently visited pages), Pinned, Pages (the role's
 * navigation), Actions (create forms the role may write, pin this page, shortcuts) and Records
 * (GET /api/search: debounced 200 ms, stale requests aborted). ↑/↓ or Tab move, Enter opens,
 * Ctrl/⌘+Enter opens in a new tab, Esc closes.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { LucideIcon } from "lucide-react";
import { ArrowRight, Clock, CornerDownLeft, FileText, Keyboard, LoaderCircle, Pin, PinOff, Search, SearchX, Star } from "lucide-react";
import { clsx } from "../lib/cn";
import {
  highlightSegments, matchNav, matchRank, navPrefsFromCookieString, normalizeText,
  quickCreateForRole, searchNav, visibleNavLinks, withoutLiveDuplicates, type NavHit,
} from "../lib/nav";

/* ───────────── events shared with the Sidebar and the TopBar ───────────── */

export const OPEN_PALETTE_EVENT = "lrn:open-palette";
export const TOGGLE_PIN_EVENT = "lrn:toggle-pin";
export const SHOW_SHORTCUTS_EVENT = "lrn:show-shortcuts";

/** Open the palette, optionally with a query already typed. */
export function openCommandPalette(query?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT, { detail: { query: query ?? "" } }));
}

/* ───────────── records the user opened from the palette (this browser only) ───────────── */

const RECENT_KEY = "lrn_palette_recent";
const MAX_RECENT_RECORDS = 8;
type RecentRecord = { href: string; title: string; sub?: string; label: string };

/** Same-origin app paths only — never protocol-relative or script URLs. */
function safeHref(v: unknown): v is string {
  return typeof v === "string" && v.startsWith("/") && !v.startsWith("//") && !v.startsWith("/\\") && v.length < 500;
}

function readRecentRecords(): RecentRecord[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((r): r is RecentRecord => Boolean(r) && typeof r === "object" && safeHref((r as RecentRecord).href) && typeof (r as RecentRecord).title === "string")
      .map((r) => ({ href: r.href, title: String(r.title).slice(0, 160), sub: typeof r.sub === "string" ? r.sub.slice(0, 200) : undefined, label: typeof r.label === "string" ? r.label.slice(0, 40) : "Record" }))
      .slice(0, MAX_RECENT_RECORDS);
  } catch {
    return [];
  }
}

function rememberRecord(r: RecentRecord): void {
  try {
    const next = [r, ...readRecentRecords().filter((x) => x.href !== r.href)].slice(0, MAX_RECENT_RECORDS);
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch { /* private mode / quota: recents are a convenience */ }
}

/* ───────────── result model ───────────── */

type RemoteResult = { id: number | string; title: string; sub?: string; href: string; code?: string };
type RemoteGroup = { label: string; results: RemoteResult[] };

type Entry = {
  key: string;
  title: string;
  sub?: string;
  /** Small right-aligned tag: the nav group, "Create", the record type… */
  tag?: string;
  icon: LucideIcon;
  href?: string;
  run?: () => void;
  record?: RecentRecord;
};
type Section = { id: string; label: string; entries: Entry[]; note?: ReactNode };

function validGroups(data: unknown): RemoteGroup[] {
  const groups = (data as { groups?: unknown })?.groups;
  if (!Array.isArray(groups)) return [];
  const out: RemoteGroup[] = [];
  for (const g of groups) {
    if (!g || typeof g !== "object" || typeof (g as RemoteGroup).label !== "string" || !Array.isArray((g as RemoteGroup).results)) continue;
    const results = (g as RemoteGroup).results
      .filter((r) => r && typeof r.title === "string" && safeHref(r.href))
      .map((r) => ({ id: r.id, title: r.title, sub: typeof r.sub === "string" ? r.sub : undefined, href: r.href, code: typeof r.code === "string" ? r.code : undefined }));
    if (results.length) out.push({ label: (g as RemoteGroup).label, results });
  }
  return out;
}

function Hl({ text, query }: { text: string; query: string }): ReactNode {
  return highlightSegments(text, query).map((s, i) =>
    s.match ? <mark key={i} className="rounded-sm bg-amber-100 text-inherit">{s.text}</mark> : <span key={i}>{s.text}</span>,
  );
}

function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
}

/* ───────────── component ───────────── */

export function CommandPalette({ role }: { role: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [remote, setRemote] = useState<{ q: string; groups: RemoteGroup[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [recentRecords, setRecentRecords] = useState<RecentRecord[]>([]);
  const [prefs, setPrefs] = useState<{ fav: string[]; recent: string[] }>({ fav: [], recent: [] });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const moved = useRef(false);
  const listId = useId();
  const titleId = useId();

  const visible = useMemo(() => visibleNavLinks(role), [role]);
  const actions = useMemo(() => quickCreateForRole(role), [role]);
  const current = useMemo(() => matchNav(pathname, searchParams, visible), [pathname, searchParams, visible]);

  const show = useCallback((initial = "") => {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement && !document.activeElement.closest("[data-command-palette]")) {
      restoreFocus.current = document.activeElement;
    }
    const cookiePrefs = navPrefsFromCookieString(document.cookie);
    setPrefs({ fav: cookiePrefs.fav, recent: cookiePrefs.recent });
    setRecentRecords(readRecentRecords());
    setQuery(initial);
    setActive(0);
    setError("");
    moved.current = false;
    setOpen(true);
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
    setRemote(null);
    setLoading(false);
    const el = restoreFocus.current;
    restoreFocus.current = null;
    if (el && el.isConnected) requestAnimationFrame(() => el.focus({ preventScroll: true }));
  }, []);

  // Global shortcuts and the open event.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (open) close(); else show("");
        return;
      }
      if (!open && e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target)) {
        e.preventDefault();
        show("");
      }
    };
    const onOpen = (e: Event) => {
      const q = (e as CustomEvent<{ query?: string }>).detail?.query ?? "";
      show(typeof q === "string" ? q.slice(0, 100) : "");
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_PALETTE_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_PALETTE_EVENT, onOpen);
    };
  }, [open, show, close]);

  // A navigation (link, back button) closes the palette.
  const lastPath = useRef(pathname);
  useEffect(() => {
    // Reacts to a navigation; close() also restores focus (a DOM side effect), so it runs here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (lastPath.current !== pathname) { lastPath.current = pathname; if (open) close(); }
  }, [pathname, open, close]);

  // Lock page scroll behind the dialog.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [open]);

  // Records: debounced, the previous request aborted on every keystroke.
  useEffect(() => {
    if (!open) return;
    const term = query.trim();
    // The effect owns the record search request: a query that is too short clears its results and status.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (term.length < 2) { setRemote(null); setLoading(false); setError(""); return; }
    const ctrl = new AbortController();
    setLoading(true);
    const t = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(term)}`, { signal: ctrl.signal, headers: { accept: "application/json" } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const groups = validGroups(await res.json());
        if (ctrl.signal.aborted) return;
        setRemote({ q: term, groups });
        setError("");
      } catch {
        if (ctrl.signal.aborted) return;
        setError(typeof navigator !== "undefined" && !navigator.onLine ? "You are offline — records can't be searched right now." : "Records could not be searched. Try again.");
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    }, 200);
    return () => { window.clearTimeout(t); ctrl.abort(); };
  }, [query, open]);

  /* ── sections ── */
  const term = query.trim();
  const sections = useMemo<Section[]>(() => {
    if (!open) return [];
    const byHref = new Map(visible.map((l) => [l.href, l]));
    const page = (l: NavHit, prefix: string): Entry => ({
      key: `${prefix}:${l.href}`, title: l.label, tag: l.groupLabel, icon: l.icon, href: l.href,
    });
    const pinAction = (): Entry[] => {
      if (!current) return [];
      const pinned = prefs.fav.includes(current.href);
      return [{
        key: "action:pin", icon: pinned ? PinOff : Pin, tag: "Sidebar",
        title: pinned ? `Unpin “${current.label}” from the sidebar` : `Pin “${current.label}” to the sidebar`,
        run: () => window.dispatchEvent(new CustomEvent(TOGGLE_PIN_EVENT, { detail: { href: current.href } })),
      }];
    };
    const shortcutsAction: Entry = {
      key: "action:shortcuts", icon: Keyboard, tag: "Help", title: "Keyboard shortcuts",
      run: () => window.dispatchEvent(new Event(SHOW_SHORTCUTS_EVENT)),
    };
    const createEntries = actions.map<Entry>((a) => ({ key: `create:${a.href}`, title: a.label, tag: a.groupLabel, icon: a.icon, href: a.href }));
    const recordEntry = (r: RecentRecord, prefix: string): Entry => ({
      key: `${prefix}:${r.href}`, title: r.title, sub: r.sub, tag: r.label, icon: Clock, href: r.href, record: r,
    });

    if (!term) {
      const out: Section[] = [];
      const recentPages = prefs.recent.filter((h) => h !== current?.href).map((h) => byHref.get(h)).filter((l): l is NavHit => Boolean(l)).slice(0, 5);
      const recent = [...recentRecords.slice(0, 5).map((r) => recordEntry(r, "recent-record")), ...recentPages.map((l) => ({ ...page(l, "recent-page"), icon: Clock }))];
      if (recent.length) out.push({ id: "recent", label: "Recent", entries: recent });
      const pinned = prefs.fav.map((h) => byHref.get(h)).filter((l): l is NavHit => Boolean(l));
      if (pinned.length) out.push({ id: "pinned", label: "Pinned", entries: pinned.map((l) => ({ ...page(l, "pinned"), icon: Star })) });
      const shown = new Set([...recentPages, ...pinned].map((l) => l.href));
      if (out.length === 0 || recent.length + pinned.length < 4) {
        out.push({ id: "pages", label: "Go to", entries: visible.filter((l) => !shown.has(l.href) && l.href !== current?.href).slice(0, 8).map((l) => page(l, "page")) });
      }
      const quick = [...pinAction(), ...createEntries.slice(0, 6), shortcutsAction];
      out.push({ id: "actions", label: "Actions", entries: quick });
      return out.filter((s) => s.entries.length);
    }

    const pages = searchNav(visible, term, 8).map((l) => page(l, "page"));
    const actionHits = searchNav(
      [
        ...actions.map((a) => ({ ...a, entry: createEntries.find((c) => c.href === a.href)! })),
        ...pinAction().map((e) => ({ label: e.title, keywords: ["pin", "unpin", "favourite", "favorite", "star", "sidebar"], groupLabel: "", entry: e })),
        { label: shortcutsAction.title, keywords: ["help", "keys", "hotkeys", "shortcut"], groupLabel: "", entry: shortcutsAction },
      ],
      term, 5,
    ).map((h) => h.entry);
    const live = remote && (remote.q === term || term.toLowerCase().startsWith(remote.q.toLowerCase())) ? remote.groups : [];
    const recordSections: Section[] = live.map((g) => ({
      id: `records:${g.label}`,
      label: g.label,
      entries: g.results.map((r) => {
        const rec: RecentRecord = { href: r.href, title: r.title, sub: r.sub, label: g.label };
        return { key: `rec:${g.label}:${r.id}:${r.href}`, title: r.title, sub: r.sub, tag: g.label, icon: FileText, href: r.href, record: rec };
      }),
    }));
    // A record the live search lists is shown there only, not again under Recent.
    const n = normalizeText(term);
    const recents = withoutLiveDuplicates(
      recentRecords.filter((r) => normalizeText(`${r.title} ${r.sub ?? ""} ${r.label}`).includes(n)),
      live.flatMap((g) => g.results.map((r) => r.href)),
    ).slice(0, 3).map((r) => recordEntry(r, "recent-record"));
    const recordsNote = loading && !live.length
      ? <span className="flex items-center gap-2"><LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Searching records…</span>
      : error ? <span className="text-amber-700">{error}</span>
        : term.length < 2 ? <span>Type at least 2 characters to search records.</span> : null;

    const pageSection: Section = { id: "pages", label: "Pages", entries: pages };
    const actionSection: Section = { id: "actions", label: "Actions", entries: actionHits };
    const strongPage = pages.length > 0 && matchRank(term, pages[0].title) >= 0 && matchRank(term, pages[0].title) <= 2;
    const out: Section[] = strongPage || !recordSections.length
      ? [pageSection, actionSection, ...recordSections]
      : [...recordSections, pageSection, actionSection];
    if (recents.length) out.push({ id: "recent", label: "Recent", entries: recents });
    const visibleSections = out.filter((s) => s.entries.length);
    if (recordsNote) visibleSections.push({ id: "records-note", label: "Records", entries: [], note: recordsNote });
    return visibleSections;
  }, [open, term, visible, actions, current, prefs, recentRecords, remote, loading, error]);

  const flat = useMemo(() => sections.flatMap((s) => s.entries), [sections]);

  // New query → first row; results arriving later keep the row the user moved to.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- resets the highlight together with the `moved` ref
  useEffect(() => { moved.current = false; setActive(0); }, [term]);
  useEffect(() => {
    if (!moved.current) setActive(0);
    else setActive((a) => Math.min(a, Math.max(0, flat.length - 1)));
  }, [flat.length]);

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  function activate(entry: Entry | undefined, newTab = false) {
    if (!entry) return;
    if (entry.record) rememberRecord(entry.record);
    if (entry.run) { close(); entry.run(); return; }
    if (!entry.href) return;
    if (newTab) { window.open(entry.href, "_blank", "noopener"); return; }
    close();
    router.push(entry.href);
  }

  function step(delta: number) {
    if (!flat.length) return;
    moved.current = true;
    setActive((a) => (a + delta + flat.length) % flat.length);
  }

  function onKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    switch (e.key) {
      case "ArrowDown": e.preventDefault(); step(1); break;
      case "ArrowUp": e.preventDefault(); step(-1); break;
      case "Tab": e.preventDefault(); step(e.shiftKey ? -1 : 1); break;
      case "PageDown": e.preventDefault(); step(5); break;
      case "PageUp": e.preventDefault(); step(-5); break;
      case "Enter": e.preventDefault(); activate(flat[active], e.ctrlKey || e.metaKey); break;
      case "Escape": e.preventDefault(); e.stopPropagation(); close(); break;
      default: break;
    }
  }

  if (!open) return null;

  const activeId = flat[active] ? `${listId}-o-${active}` : undefined;
  const nothing = term !== "" && flat.length === 0 && !loading && !error && term.length >= 2;
  let index = -1;

  return (
    <div data-command-palette="" role="dialog" aria-modal="true" aria-labelledby={titleId}
      className="fixed inset-0 z-[100] flex items-start justify-center bg-slate-900/40 px-3 pt-[max(4rem,10vh)] backdrop-blur-[1px]"
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="flex max-h-[min(36rem,calc(100dvh-6rem))] w-full max-w-2xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl ring-1 ring-slate-200">
        <h2 id={titleId} className="sr-only">Search pages, records and actions</h2>
        <div className="flex shrink-0 items-center gap-2 border-b border-slate-100 px-4">
          <Search className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
          <input
            ref={inputRef}
            autoFocus
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            aria-label="Search pages, records and actions"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search parties, items, invoices, jobcards, pages…"
            className="min-w-0 flex-1 bg-transparent py-3.5 text-sm text-slate-900 outline-none placeholder:text-slate-400"
          />
          {loading && <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-slate-400" aria-hidden="true" />}
          <kbd className="hidden rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 sm:inline">Esc</kbd>
        </div>

        <div ref={listRef} id={listId} role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5">
          {sections.map((s) => (
            <div key={s.id} role="group" aria-labelledby={`${listId}-${s.id}`} className="py-1">
              <div id={`${listId}-${s.id}`} role="presentation" className="px-4 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{s.label}</div>
              {s.entries.map((entry) => {
                index += 1;
                const i = index;
                const Icon = entry.icon;
                const isActive = i === active;
                return (
                  <div
                    key={entry.key}
                    id={`${listId}-o-${i}`}
                    data-index={i}
                    role="option"
                    aria-selected={isActive}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => { if (!isActive) { moved.current = true; setActive(i); } }}
                    onClick={(e) => activate(entry, e.ctrlKey || e.metaKey)}
                    onAuxClick={(e) => { if (e.button === 1 && entry.href) { e.preventDefault(); if (entry.record) rememberRecord(entry.record); window.open(entry.href, "_blank", "noopener"); } }}
                    className={clsx("mx-1.5 flex min-h-10 cursor-pointer items-center gap-3 rounded-md px-2.5 py-1.5 text-sm", isActive ? "bg-indigo-50 text-indigo-950" : "text-slate-700")}
                  >
                    <Icon className={clsx("h-4 w-4 shrink-0", isActive ? "text-indigo-600" : "text-slate-400")} aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium"><Hl text={entry.title} query={term} /></span>
                      {entry.sub && <span className="block truncate text-xs text-slate-500"><Hl text={entry.sub} query={term} /></span>}
                    </span>
                    {entry.tag && <span className="hidden shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 sm:inline">{entry.tag}</span>}
                    {isActive && <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-indigo-400" aria-hidden="true" />}
                  </div>
                );
              })}
              {s.note && <div role="presentation" className="px-4 py-2 text-xs text-slate-400">{s.note}</div>}
            </div>
          ))}
          {nothing && (
            <div role="presentation" className="flex flex-col items-center gap-1.5 px-4 py-8 text-center text-sm text-slate-500">
              <SearchX className="h-5 w-5 text-slate-300" aria-hidden="true" />
              <span>No results for “{term}”.</span>
              <span className="text-xs text-slate-400">Try a document number, party or item name, GSTIN, phone, or a page name.</span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-100 px-4 py-2 text-[10px] text-slate-400">
          <span><kbd className="font-sans">↑↓</kbd> move</span>
          <span><kbd className="font-sans">Enter</kbd> open</span>
          <span className="hidden sm:inline"><kbd className="font-sans">Ctrl/⌘ Enter</kbd> new tab</span>
          <span><kbd className="font-sans">Esc</kbd> close</span>
          <span className="ml-auto hidden items-center gap-1 sm:flex"><ArrowRight className="h-3 w-3" aria-hidden="true" /> records are searched as you type</span>
        </div>
        <div className="sr-only" aria-live="polite">{term ? `${flat.length} results` : ""}</div>
      </div>
    </div>
  );
}
