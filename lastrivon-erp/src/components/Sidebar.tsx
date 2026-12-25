"use client";

/**
 * App navigation. The menu itself lives in lib/nav.ts (shared with the command palette,
 * breadcrumbs and "+ New"); this file renders it:
 *  • desktop: collapsible groups, "Filter menu…" box, pinned pages, recent pages, collapse to icons
 *  • mobile: header + drawer (focus trapped, Esc closes) + bottom quick navigation
 * Preferences (collapsed, open groups, pins, recents) are kept in a cookie that the layout reads,
 * so the server renders the sidebar exactly as the user left it — no layout shift on hydrate.
 */
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import {
  Bell, ChevronDown, Clock, HardHat, LayoutDashboard, LogOut, Menu, PanelLeftClose, PanelLeftOpen,
  Search, Star, Wrench, X,
} from "lucide-react";
import { clsx } from "../lib/cn";
import {
  DEFAULT_NAV_PREFS, MAX_FAVOURITES, MAX_RECENTS, NAV_PREFS_COOKIE, canSeeNavLink, highlightSegments, matchNav,
  navForRole, searchNav, serializeNavPrefs, visibleNavLinks, type NavGroup, type NavHit, type NavLink, type NavPrefs,
} from "../lib/nav";
import { openCommandPalette, TOGGLE_PIN_EVENT } from "./CommandPalette";

type SidebarUser = { name: string; email: string; role: string };

function writePrefsCookie(p: NavPrefs) {
  const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; secure" : "";
  document.cookie = `${NAV_PREFS_COOKIE}=${serializeNavPrefs(p)}; path=/; max-age=31536000; samesite=lax${secure}`;
}

function isTyping(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return Boolean(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable));
}

function Hl({ text, query }: { text: string; query: string }): ReactNode {
  if (!query) return text;
  return highlightSegments(text, query).map((s, i) => (s.match ? <mark key={i} className="rounded-sm bg-amber-300/30 text-inherit">{s.text}</mark> : <span key={i}>{s.text}</span>));
}

type Mode = "desktop" | "drawer";

type ContentProps = {
  mode: Mode;
  user: SidebarUser;
  groups: NavGroup[];
  visible: NavHit[];
  prefs: NavPrefs;
  activeHref?: string;
  activeGroupId?: string;
  onToggleGroup: (g: NavGroup, open: boolean) => void;
  onTogglePin: (href: string) => void;
  onToggleCollapsed?: () => void;
  onNavigate?: () => void;
};

/* ───────────── one link row ───────────── */

function NavRow({ link, active, mode, pinned, onTogglePin, onNavigate, query = "", tag, icon }: {
  link: NavLink; active: boolean; mode: Mode; pinned: boolean; onTogglePin: (href: string) => void;
  onNavigate?: () => void; query?: string; tag?: string; icon?: NavLink["icon"];
}) {
  const Icon = icon ?? link.icon;
  return (
    <div className="group/row relative">
      <Link href={link.href} onClick={onNavigate} aria-current={active ? "page" : undefined}
        className={clsx(
          "flex min-h-10 items-center gap-2.5 rounded-md py-1.5 pl-3 text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
          mode === "desktop" ? "pr-8" : "pr-3",
          active ? "bg-indigo-600/90 font-medium text-white" : "hover:bg-slate-800 hover:text-white",
        )}>
        <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate"><Hl text={link.label} query={query} /></span>
        {tag && <span className={clsx("shrink-0 text-[10px]", active ? "text-indigo-100" : "text-slate-500")}>{tag}</span>}
      </Link>
      {mode === "desktop" && (
        // Mouse shortcut; keyboard users pin from the command palette ("Pin this page").
        <button type="button" tabIndex={-1} aria-pressed={pinned}
          aria-label={pinned ? `Unpin ${link.label}` : `Pin ${link.label}`}
          title={pinned ? "Unpin from the top of the menu" : `Pin to the top of the menu (up to ${MAX_FAVOURITES})`}
          onClick={() => onTogglePin(link.href)}
          className={clsx(
            "absolute right-1 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded transition-opacity",
            pinned ? "text-amber-300 opacity-100" : "text-slate-400 opacity-0 hover:text-amber-200 group-hover/row:opacity-100",
          )}>
          <Star className={clsx("h-3.5 w-3.5", pinned && "fill-current")} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/* ───────────── full sidebar (desktop expanded + mobile drawer) ───────────── */

function ExpandedContent(props: ContentProps) {
  const { mode, user, groups, visible, prefs, activeHref, activeGroupId, onToggleGroup, onTogglePin, onToggleCollapsed, onNavigate } = props;
  const router = useRouter();
  const [filter, setFilter] = useState("");
  const navRef = useRef<HTMLElement>(null);
  const term = filter.trim();
  const matches = useMemo(() => (term ? searchNav(visible, term, 40) : []), [visible, term]);
  const byHref = useMemo(() => new Map(visible.map((l) => [l.href, l])), [visible]);
  const pinned = prefs.fav.map((h) => byHref.get(h)).filter((l): l is NavHit => Boolean(l));
  const recent = prefs.recent.filter((h) => h !== activeHref).map((h) => byHref.get(h)).filter((l): l is NavHit => Boolean(l)).slice(0, 5);

  // Bring the current page into view in a long menu.
  useEffect(() => {
    navRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
    // only on mount: later navigation happens from inside the menu, already in view
  }, []);

  function onFilterKey(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      if (filter) { e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); setFilter(""); }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (!term) return;
      const first = matches[0];
      setFilter("");
      if (first) { onNavigate?.(); router.push(first.href); }
      else openCommandPalette(term);
      return;
    }
    if (e.key === "ArrowDown") {
      const link = navRef.current?.querySelector<HTMLElement>("a[href]");
      if (link) { e.preventDefault(); link.focus(); }
    }
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-slate-900 text-slate-300">
      <div className="flex shrink-0 items-center gap-2 px-4 pb-3 pt-4">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-500 font-bold text-white">L</div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-bold text-white">Lastrivon ERP</div>
          <div className="truncate text-[10px] text-slate-400">{user.role.replace(/_/g, " ").toLowerCase()}</div>
        </div>
        {onToggleCollapsed && (
          <button type="button" onClick={onToggleCollapsed} aria-label="Collapse sidebar" title="Collapse sidebar ( [ )"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-slate-400 hover:bg-slate-800 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
            <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="shrink-0 px-3 pb-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" aria-hidden="true" />
          <input type="text" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={onFilterKey}
            placeholder="Filter menu…" aria-label="Filter menu" autoComplete="off" spellCheck={false}
            className="w-full rounded-md border-0 bg-slate-800/80 py-2 pl-8 pr-8 text-sm text-slate-100 ring-1 ring-inset ring-slate-700 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
          {filter && (
            <button type="button" onClick={() => setFilter("")} aria-label="Clear menu filter" title="Clear (Esc)"
              className="absolute right-1.5 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded text-slate-400 hover:bg-slate-700 hover:text-white">
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
        {term ? (
          <nav ref={navRef} aria-label="Main navigation">
            <div className="px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500" aria-live="polite">
              {matches.length ? `${matches.length} ${matches.length === 1 ? "match" : "matches"} — Enter opens the first` : "No menu items match"}
            </div>
            {matches.map((l) => (
              <NavRow key={l.href} link={l} active={l.href === activeHref} mode={mode} pinned={prefs.fav.includes(l.href)}
                onTogglePin={onTogglePin} onNavigate={() => { setFilter(""); onNavigate?.(); }} query={term} tag={l.groupLabel} />
            ))}
            <button type="button" onClick={() => { const q = term; setFilter(""); openCommandPalette(q); }}
              className="mt-2 flex min-h-10 w-full items-center gap-2 rounded-md px-3 py-1.5 text-left text-xs text-indigo-300 hover:bg-slate-800 hover:text-indigo-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
              <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">Search records for “{term}”</span>
            </button>
          </nav>
        ) : (
          <>
            {(pinned.length > 0 || recent.length > 0) && (
              <nav aria-label="Pinned and recent" className="mb-1">
                {pinned.length > 0 && (
                  <>
                    <div className="px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Pinned</div>
                    {pinned.map((l) => (
                      <NavRow key={`fav-${l.href}`} link={l} active={l.href === activeHref} mode={mode} pinned onTogglePin={onTogglePin} onNavigate={onNavigate} />
                    ))}
                  </>
                )}
                {recent.length > 0 && (
                  <>
                    <div className="px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Recent</div>
                    {recent.map((l) => (
                      <div key={`recent-${l.href}`}>
                        <Link href={l.href} onClick={onNavigate}
                          className="flex min-h-9 items-center gap-2.5 rounded-md px-3 py-1 text-[13px] text-slate-400 transition-colors hover:bg-slate-800 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
                          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{l.label}</span>
                        </Link>
                      </div>
                    ))}
                  </>
                )}
              </nav>
            )}
            <nav ref={navRef} aria-label="Main navigation">
              {groups.map((g) => {
                if (g.flat) {
                  return (
                    <div key={g.id} className="mb-1">
                      {g.items.map((it) => (
                        <NavRow key={it.href} link={it} active={it.href === activeHref} mode={mode} pinned={prefs.fav.includes(it.href)} onTogglePin={onTogglePin} onNavigate={onNavigate} />
                      ))}
                    </div>
                  );
                }
                const explicitOpen = prefs.open.includes(g.id);
                const explicitClosed = prefs.closed.includes(g.id);
                const expanded = explicitOpen || (!explicitClosed && (g.id === activeGroupId || Boolean(g.defaultOpen)));
                const panelId = `nav-${mode}-${g.id}`;
                let lastSection: string | undefined;
                return (
                  <div key={g.id} className="mb-0.5">
                    <button type="button" aria-expanded={expanded} aria-controls={panelId} onClick={() => onToggleGroup(g, expanded)}
                      className={clsx(
                        "mt-2 flex min-h-9 w-full items-center justify-between rounded px-2 text-left text-[10px] font-semibold uppercase tracking-wider hover:bg-slate-800 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
                        g.id === activeGroupId ? "text-slate-200" : "text-slate-400",
                      )}>
                      <span>{g.label}</span><ChevronDown aria-hidden="true" className={clsx("h-3.5 w-3.5 transition-transform", expanded && "rotate-180")} />
                    </button>
                    {expanded && (
                      <div id={panelId}>
                        {g.items.map((it) => {
                          const header = it.section && it.section !== lastSection ? it.section : null;
                          lastSection = it.section;
                          return (
                            <div key={it.href}>
                              {header && <div className="px-3 pb-0.5 pt-2 text-[10px] font-medium text-slate-500">{header}</div>}
                              <NavRow link={it} active={it.href === activeHref} mode={mode} pinned={prefs.fav.includes(it.href)} onTogglePin={onTogglePin} onNavigate={onNavigate} />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </nav>
          </>
        )}
      </div>

      <div className="shrink-0 border-t border-slate-800 px-4 py-3 text-[11px] leading-4">
        <div className="truncate font-medium text-slate-200">{user.name}</div>
        <div className="truncate text-slate-500">{user.email}</div>
        <form action="/api/auth/logout" method="post">
          <button className="mt-2 min-h-11 text-sm text-indigo-300 hover:text-indigo-200" type="submit">Sign out</button>
        </form>
      </div>
    </div>
  );
}

/* ───────────── desktop collapsed to icons ───────────── */

function CollapsedContent({ user, groups, visible, prefs, activeHref, activeGroupId, onToggleCollapsed }: ContentProps) {
  const [flyout, setFlyout] = useState<{ id: string; top: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const byHref = useMemo(() => new Map(visible.map((l) => [l.href, l])), [visible]);
  const pinned = prefs.fav.map((h) => byHref.get(h)).filter((l): l is NavHit => Boolean(l));
  const group = flyout ? groups.find((g) => g.id === flyout.id) : undefined;

  const closeFlyout = useCallback((refocus: boolean) => {
    setFlyout(null);
    if (refocus) openerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!flyout) return;
    panelRef.current?.querySelector<HTMLElement>("a[href]")?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); closeFlyout(true); } };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || openerRef.current?.contains(t)) return;
      closeFlyout(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown, true);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("mousedown", onDown, true); };
  }, [flyout, closeFlyout]);

  const iconLink = (l: NavLink, key: string) => (
    <Link key={key} href={l.href} aria-label={l.label} title={l.label} aria-current={l.href === activeHref ? "page" : undefined}
      className={clsx("grid h-10 w-10 place-items-center rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
        l.href === activeHref ? "bg-indigo-600/90 text-white" : "text-slate-400 hover:bg-slate-800 hover:text-white")}>
      <l.icon className="h-4 w-4" aria-hidden="true" />
    </Link>
  );

  return (
    <div className="flex h-full min-h-0 w-full flex-col items-center bg-slate-900 text-slate-300">
      <div className="flex shrink-0 flex-col items-center gap-2 pb-2 pt-4">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-500 font-bold text-white" title="Lastrivon ERP">L</div>
        <button type="button" onClick={onToggleCollapsed} aria-label="Expand sidebar" title="Expand sidebar ( [ )"
          className="grid h-9 w-9 place-items-center rounded-md text-slate-400 hover:bg-slate-800 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
          <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
        </button>
        <button type="button" onClick={() => openCommandPalette()} aria-label="Search pages and records" title="Search (Ctrl K)"
          className="grid h-9 w-9 place-items-center rounded-md text-slate-400 hover:bg-slate-800 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
          <Search className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto overscroll-contain px-3 pb-4">
        {pinned.length > 0 && (
          <nav aria-label="Pinned and recent" className="flex flex-col items-center gap-1 border-b border-slate-800 pb-2">
            {pinned.map((l) => iconLink(l, `fav-${l.href}`))}
          </nav>
        )}
        <nav aria-label="Main navigation" className="flex flex-col items-center gap-1 pt-1">
          {groups.map((g) => {
            if (g.flat) return <Fragment key={g.id}>{g.items.map((it) => iconLink(it, it.href))}</Fragment>;
            const active = g.id === activeGroupId;
            const isOpen = flyout?.id === g.id;
            return (
              <button key={g.id} type="button" aria-expanded={isOpen} aria-controls={isOpen ? "nav-flyout" : undefined} title={g.label}
                onClick={(e) => {
                  if (isOpen) { closeFlyout(false); return; }
                  openerRef.current = e.currentTarget;
                  const r = e.currentTarget.getBoundingClientRect();
                  setFlyout({ id: g.id, top: r.top });
                }}
                className={clsx("grid h-10 w-10 place-items-center rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
                  active ? "bg-slate-800 text-white ring-1 ring-inset ring-indigo-500/60" : "text-slate-400 hover:bg-slate-800 hover:text-white",
                  isOpen && "bg-slate-800 text-white")}>
                <g.icon className="h-4 w-4" aria-hidden="true" />
                <span className="sr-only">{g.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
      <div className="shrink-0 border-t border-slate-800 py-3">
        <form action="/api/auth/logout" method="post">
          <button type="submit" aria-label="Sign out" title={`Sign out (${user.name})`}
            className="grid h-10 w-10 place-items-center rounded-md text-indigo-300 hover:bg-slate-800 hover:text-indigo-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
            <LogOut className="h-4 w-4" aria-hidden="true" />
          </button>
        </form>
      </div>
      {group && flyout && (
        <div ref={panelRef} id="nav-flyout" role="group" aria-label={group.label}
          style={{ top: Math.max(8, Math.min(flyout.top, (typeof window !== "undefined" ? window.innerHeight : 800) - 360)), left: 68 }}
          className="fixed z-[60] max-h-[min(70vh,28rem)] w-60 overflow-y-auto rounded-lg bg-slate-900 p-1.5 text-slate-300 shadow-2xl ring-1 ring-slate-700">
          <div className="px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{group.label}</div>
          {(() => {
            let last: string | undefined;
            return group.items.map((it) => {
              const header = it.section && it.section !== last ? it.section : null;
              last = it.section;
              return (
                <div key={it.href}>
                  {header && <div className="px-3 pb-0.5 pt-2 text-[10px] font-medium text-slate-500">{header}</div>}
                  <Link href={it.href} onClick={() => closeFlyout(false)} aria-current={it.href === activeHref ? "page" : undefined}
                    className={clsx("flex min-h-9 items-center gap-2.5 rounded-md px-3 py-1.5 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
                      it.href === activeHref ? "bg-indigo-600/90 font-medium text-white" : "hover:bg-slate-800 hover:text-white")}>
                    <it.icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{it.label}</span>
                  </Link>
                </div>
              );
            });
          })()}
        </div>
      )}
    </div>
  );
}

/* ───────────── root ───────────── */

export function Sidebar({ user, prefs: initialPrefs }: { user: SidebarUser; prefs?: NavPrefs }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const role = user.role;
  const [prefs, setPrefs] = useState<NavPrefs>(() => initialPrefs ?? { ...DEFAULT_NAV_PREFS });
  const [open, setOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);

  const groups = useMemo(() => navForRole(role), [role]);
  const visible = useMemo(() => visibleNavLinks(role), [role]);
  const active = useMemo(() => matchNav(pathname, searchParams, visible), [pathname, searchParams, visible]);

  // Persist every change (not the initial render: the cookie already holds it).
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; return; }
    writePrefsCookie(prefs);
  }, [prefs]);

  // Recent pages, newest first.
  const activeHref = active?.href;
  useEffect(() => {
    if (!activeHref) return;
    // Recording a visit reacts to a navigation (a functional update that is a no-op when unchanged).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPrefs((p) => (p.recent[0] === activeHref ? p : { ...p, recent: [activeHref, ...p.recent.filter((h) => h !== activeHref)].slice(0, MAX_RECENTS) }));
  }, [activeHref]);

  const togglePin = useCallback((href: string) => {
    setPrefs((p) => {
      if (p.fav.includes(href)) return { ...p, fav: p.fav.filter((h) => h !== href) };
      if (p.fav.length >= MAX_FAVOURITES) return p;
      return { ...p, fav: [...p.fav, href] };
    });
  }, []);

  const toggleGroup = useCallback((g: NavGroup, isOpen: boolean) => {
    setPrefs((p) => ({
      ...p,
      open: isOpen ? p.open.filter((x) => x !== g.id) : [...p.open.filter((x) => x !== g.id), g.id],
      closed: isOpen ? [...p.closed.filter((x) => x !== g.id), g.id] : p.closed.filter((x) => x !== g.id),
    }));
  }, []);

  const toggleCollapsed = useCallback(() => setPrefs((p) => ({ ...p, collapsed: !p.collapsed })), []);

  // Pin / unpin from the command palette; "[" collapses / expands the desktop sidebar.
  useEffect(() => {
    const onPin = (e: Event) => {
      const href = (e as CustomEvent<{ href?: string }>).detail?.href;
      const link = typeof href === "string" ? visible.find((l) => l.href === href) : undefined;
      if (link && canSeeNavLink(role, link)) togglePin(link.href);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "[" || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      if (!window.matchMedia("(min-width: 768px)").matches) return;
      e.preventDefault();
      toggleCollapsed();
    };
    window.addEventListener(TOGGLE_PIN_EVENT, onPin);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener(TOGGLE_PIN_EVENT, onPin); window.removeEventListener("keydown", onKey); };
  }, [visible, role, togglePin, toggleCollapsed]);

  // Mobile drawer: scroll lock, focus trap, Esc closes.
  useEffect(() => {
    if (!open) return;
    const menuButton = menuButtonRef.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        menuButtonRef.current?.focus();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = dialogRef.current?.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])");
      if (!controls?.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      menuButton?.focus();
    };
  }, [open]);

  // Close the drawer when the route changes (back button, links outside the drawer).
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current !== pathname) { lastPath.current = pathname; setOpen(false); }
  }, [pathname]);

  const quickLinks = [
    { href: "/home", label: "Home", icon: LayoutDashboard, area: "dashboard" },
    { href: "/my-work", label: "My Work", icon: HardHat, area: "my-work" },
    { href: "/jobcards", label: "Jobs", icon: Wrench, area: "jobcards" },
    { href: "/notifications", label: "Alerts", icon: Bell, area: "notifications" },
  ].filter((item) => canSeeNavLink(role, item));

  const common = {
    user, groups, visible, prefs,
    activeHref: active?.href, activeGroupId: active?.groupId,
    onToggleGroup: toggleGroup, onTogglePin: togglePin,
  };

  return (
    <>
      <header className="fixed inset-x-0 top-0 z-40 flex h-[calc(3.5rem+env(safe-area-inset-top))] items-center justify-between border-b border-slate-800 bg-slate-950 px-3 pt-[env(safe-area-inset-top)] text-white md:hidden">
        <div className="flex items-center gap-2">
          <div className="grid h-8 w-8 place-items-center rounded-lg bg-indigo-500 text-sm font-bold">L</div>
          <div className="text-sm font-bold">Lastrivon ERP</div>
        </div>
        <button ref={menuButtonRef} type="button" onClick={() => setOpen(true)} aria-label="Open navigation" aria-expanded={open} aria-controls="mobile-navigation" className="grid h-11 w-11 place-items-center rounded-lg hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-indigo-300">
          <Menu className="h-5 w-5" aria-hidden="true" />
        </button>
      </header>

      {open && (
        <div ref={dialogRef} id="mobile-navigation" role="dialog" aria-modal="true" aria-label="Mobile navigation" className="fixed inset-0 z-[70] md:hidden">
          <button type="button" tabIndex={-1} aria-label="Close navigation" onClick={() => setOpen(false)} className="absolute inset-0 bg-slate-950/60" />
          <aside className="absolute inset-y-0 left-0 flex w-[min(86vw,20rem)] pt-[env(safe-area-inset-top)] shadow-2xl">
            <div className="absolute right-2 top-2 z-10">
              <button ref={closeButtonRef} type="button" onClick={() => setOpen(false)} aria-label="Close navigation" className="grid h-11 w-11 place-items-center rounded-lg text-slate-300 hover:bg-slate-800"><X className="h-5 w-5" aria-hidden="true" /></button>
            </div>
            <ExpandedContent mode="drawer" {...common} onNavigate={() => setOpen(false)} />
          </aside>
        </div>
      )}

      <aside className={clsx("hidden h-dvh shrink-0 transition-[width] duration-150 md:flex", prefs.collapsed ? "w-16" : "w-60")}>
        {prefs.collapsed
          ? <CollapsedContent mode="desktop" {...common} onToggleCollapsed={toggleCollapsed} />
          : <ExpandedContent mode="desktop" {...common} onToggleCollapsed={toggleCollapsed} />}
      </aside>

      <nav
        aria-label="Quick navigation"
        style={{ gridTemplateColumns: `repeat(${quickLinks.length + 1}, minmax(0, 1fr))` }}
        className="mobile-bottom-nav fixed inset-x-0 bottom-0 z-40 grid border-t border-slate-200 bg-white/95 px-1 pb-[env(safe-area-inset-bottom)] pt-1 shadow-[0_-6px_20px_rgba(15,23,42,.08)] backdrop-blur md:hidden"
      >
        {quickLinks.map(({ href, label, icon: Icon }) => {
          const isActive = pathname === href || pathname.startsWith(`${href}/`);
          return <Link key={href} href={href} aria-current={isActive ? "page" : undefined} className={clsx("flex min-h-14 flex-col items-center justify-center gap-1 rounded-lg px-1 text-[10px] font-medium", isActive ? "text-indigo-700" : "text-slate-500 hover:text-slate-800")}>
            <Icon className="h-5 w-5" aria-hidden="true" /><span>{label}</span>
          </Link>;
        })}
        <button type="button" onClick={() => openCommandPalette()} className="flex min-h-14 flex-col items-center justify-center gap-1 rounded-lg px-1 text-[10px] font-medium text-slate-500 hover:text-slate-800">
          <Search className="h-5 w-5" aria-hidden="true" /><span>Search</span>
        </button>
      </nav>
    </>
  );
}
