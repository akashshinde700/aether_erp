"use client";

import { fmtDateTime } from "@/lib/format";
import { announceNotificationsChanged, NOTIFICATIONS_CHANGED_EVENT, useOnline } from "@/lib/useOnline";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Search, Plus, Bell, Keyboard, TriangleAlert, X, ChevronRight, ChevronDown } from "lucide-react";
import { can, moduleForPath } from "../lib/permissions";
import { canOpen } from "@/lib/actionCenter";
import { clsx } from "../lib/cn";
import { GO_SHORTCUTS, breadcrumbsFor, quickCreateForRole, searchNav, type QuickAction } from "../lib/nav";
import { openCommandPalette, SHOW_SHORTCUTS_EVENT } from "./CommandPalette";

type NotificationItem = { id: number; title: string; body?: string | null; link?: string | null; isRead: boolean; createdAt: string };

function isTyping(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return Boolean(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable));
}

/** "g then x" destinations this role may open (vendors have no internal dashboard). */
function goShortcutsFor(role: string): [string, { href: string; label: string }][] {
  return Object.entries(GO_SHORTCUTS).filter(([, d]) => {
    if (role === "VENDOR" && d.href === "/home") return false;
    const mod = moduleForPath(d.href);
    return mod ? can(role, mod, "read") : false;
  });
}

/* ─────────────────── notification bell ─────────────────── */

/** The bell: unread count and the latest 10. A link the role can't open (a project notice to an operator) opens the list instead. */
function BellMenu({ role }: { role: string }) {
  const online = useOnline();
  const [count, setCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [warn, setWarn] = useState("");

  useEffect(() => {
    let cancelled = false;
    async function loadCount() {
      try {
        const r = await fetch("/api/notifications/unread-count");
        const d = (await r.json()) as { count?: number };
        if (!cancelled) setCount(Number(d.count) || 0);
      } catch { /* ignore */ }
    }
    void loadCount();
    const t = setInterval(() => { void loadCount(); }, 30000);
    // The notifications page (and this menu) announce successful read writes; refresh the badge then.
    const onChanged = () => { void loadCount(); };
    window.addEventListener(NOTIFICATIONS_CHANGED_EVENT, onChanged);
    return () => {
      cancelled = true;
      clearInterval(t);
      window.removeEventListener(NOTIFICATIONS_CHANGED_EVENT, onChanged);
    };
  }, []);

  async function openBell() {
    const next = !open;
    setOpen(next);
    setWarn("");
    if (next) {
      try {
        const r = await fetch("/api/notifications");
        const d = (await r.json()) as unknown;
        setItems(Array.isArray(d) ? (d as NotificationItem[]).slice(0, 10) : []);
      } catch { /* ignore */ }
    }
  }

  // Only clear the badge and the list once the server confirms the write, so
  // an offline/rejected request cannot claim "read" while the server
  // disagrees (fixes the optimistic UI/server mismatch).
  async function markAllRead() {
    if (!online) return;
    try {
      const r = await fetch("/api/notifications/read-all", { method: "POST" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setCount(0);
      setItems((xs) => xs.map((x) => ({ ...x, isRead: true })));
      announceNotificationsChanged();
    } catch {
      setWarn(
        typeof navigator !== "undefined" && !navigator.onLine
          ? "Offline — not marked read."
          : "Server rejected — not marked read.",
      );
    }
  }

  // Opening a notification from the bell marks it read (online only). keepalive lets the
  // request finish while the link navigates away; the badge updates once the server confirms.
  function openItem(n: NotificationItem) {
    setOpen(false);
    if (n.isRead || !online) return;
    void fetch(`/api/notifications/${n.id}/read`, { method: "POST", keepalive: true })
      .then((r) => {
        if (!r.ok) return;
        setItems((xs) => xs.map((x) => (x.id === n.id ? { ...x, isRead: true } : x)));
        setCount((c) => Math.max(0, c - 1));
        announceNotificationsChanged();
      })
      .catch(() => { /* stays unread; the next poll reconciles */ });
  }

  return (
    <div className="relative">
      <button onClick={openBell} className="relative grid min-h-11 min-w-11 place-items-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800" aria-label="Notifications">
        <Bell className="h-4.5 w-4.5" />
        {count > 0 && (
          <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-bold text-white">
            {count > 99 ? "99+" : count}
          </span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-12 z-50 w-80 max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-lg bg-white shadow-xl ring-1 ring-slate-200">
          <div className="flex items-center justify-between border-b border-slate-100 px-3 py-2">
            <span className="text-xs font-semibold text-slate-700">Notifications</span>
            <button onClick={markAllRead} disabled={!online}
              title={online ? undefined : "You are offline — reconnect to mark notifications read"}
              className="text-[11px] text-indigo-600 hover:underline disabled:cursor-not-allowed disabled:text-slate-400 disabled:no-underline">
              Mark all read
            </button>
          </div>
          {(warn || !online) && (
            <div className="flex items-center gap-1.5 bg-amber-50 px-3 py-1.5 text-[11px] font-medium text-amber-800" role="alert">
              <TriangleAlert className="h-3 w-3 shrink-0" /> {warn || "Offline — read status can't be changed."}
            </div>
          )}
          <div className="max-h-80 overflow-y-auto">
            {items.length === 0 && <div className="px-3 py-6 text-center text-xs text-slate-400">Nothing here yet.</div>}
            {items.map((n) => (
              <Link
                key={n.id}
                href={n.link && canOpen(role, n.link) ? n.link : "/notifications"}
                onClick={() => openItem(n)}
                className={`block border-b border-slate-50 px-3 py-2 hover:bg-indigo-50/50 ${n.isRead ? "opacity-60" : ""}`}
              >
                <div className="text-xs font-medium text-slate-800">{n.title}</div>
                {n.body && <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-500">{n.body}</div>}
                <div className="mt-0.5 text-[10px] text-slate-400">{fmtDateTime(n.createdAt)}</div>
              </Link>
            ))}
          </div>
          <Link href="/notifications" onClick={() => setOpen(false)} className="block bg-slate-50 px-3 py-2 text-center text-[11px] text-indigo-600 hover:bg-slate-100">View all notifications</Link>
        </div>
      )}
    </div>
  );
}

/* ─────────────────── quick create ─────────────────── */

function QuickCreate({ actions }: { actions: QuickAction[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchable = actions.length > 8;

  useEffect(() => {
    if (!open) return;
    if (!searchable) listRef.current?.querySelector<HTMLElement>("a[href]")?.focus();
    const onDown = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setOpen(false); buttonRef.current?.focus(); } };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown, true); document.removeEventListener("keydown", onKey); };
  }, [open, searchable]);

  const shown = useMemo(() => (filter.trim() ? searchNav(actions, filter, 60) : actions), [actions, filter]);
  const grouped = useMemo(() => {
    const m = new Map<string, QuickAction[]>();
    for (const a of shown) m.set(a.groupLabel, [...(m.get(a.groupLabel) ?? []), a]);
    return [...m.entries()];
  }, [shown]);

  if (actions.length === 0) return null;

  function onFilterKey(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && shown[0]) { e.preventDefault(); setOpen(false); setFilter(""); router.push(shown[0].href); }
    if (e.key === "ArrowDown") { e.preventDefault(); listRef.current?.querySelector<HTMLElement>("a[href]")?.focus(); }
  }

  function onListKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const links = Array.from(listRef.current?.querySelectorAll<HTMLElement>("a[href]") ?? []);
    const at = links.indexOf(document.activeElement as HTMLElement);
    if (at === -1) return;
    e.preventDefault();
    links[Math.min(links.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  }

  return (
    <div ref={wrapRef} className="relative">
      <button ref={buttonRef} type="button" onClick={() => { setOpen((v) => !v); setFilter(""); }}
        aria-expanded={open} aria-controls={open ? "quick-create-menu" : undefined} title="Create a new record"
        className="flex min-h-11 items-center gap-1 rounded-md bg-indigo-600 px-2.5 text-xs font-semibold text-white hover:bg-indigo-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2">
        <Plus className="h-3.5 w-3.5" aria-hidden="true" /> New <ChevronDown className={clsx("hidden h-3 w-3 transition-transform sm:block", open && "rotate-180")} aria-hidden="true" />
      </button>
      {open && (
        <div id="quick-create-menu" className="absolute right-0 top-12 z-50 flex max-h-[70vh] w-72 max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-lg bg-white shadow-xl ring-1 ring-slate-200">
          {searchable && (
            <div className="shrink-0 border-b border-slate-100 p-2">
              <input autoFocus type="text" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={onFilterKey}
                placeholder="What do you want to create?" aria-label="Filter create options" autoComplete="off"
                className="w-full rounded-md border-0 bg-slate-50 px-2.5 py-1.5 text-sm text-slate-900 ring-1 ring-inset ring-slate-200 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500" />
            </div>
          )}
          <div ref={listRef} onKeyDown={onListKey} className="min-h-0 flex-1 overflow-y-auto py-1">
            {grouped.map(([group, items]) => (
              <div key={group} className="py-0.5">
                <div className="px-3 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{group}</div>
                {items.map((a) => (
                  <Link key={a.href} href={a.href} onClick={() => setOpen(false)}
                    className="flex min-h-10 items-center gap-2.5 px-3 py-1.5 text-sm text-slate-700 hover:bg-indigo-50 focus:bg-indigo-50 focus:outline-none">
                    <a.icon className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                    <span className="truncate">{a.label}</span>
                  </Link>
                ))}
              </div>
            ))}
            {shown.length === 0 && <div className="px-3 py-6 text-center text-xs text-slate-400">Nothing matches “{filter.trim()}”.</div>}
          </div>
        </div>
      )}
    </div>
  );
}

/* ─────────────────── breadcrumbs ─────────────────── */

function Breadcrumbs({ role }: { role: string }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const crumbs = useMemo(() => breadcrumbsFor(pathname, params, role), [pathname, params, role]);
  if (!crumbs.length) return null;
  return (
    <nav aria-label="Breadcrumb" className="hidden min-w-0 shrink items-center lg:flex">
      <ol className="flex min-w-0 items-center gap-1 text-xs text-slate-500">
        {crumbs.map((c, i) => {
          const last = i === crumbs.length - 1;
          return (
            <li key={`${i}-${c.label}`} className="flex min-w-0 items-center gap-1">
              {i > 0 && <ChevronRight className="h-3 w-3 shrink-0 text-slate-300" aria-hidden="true" />}
              {c.href && !last
                ? <Link href={c.href} className="truncate rounded-sm hover:text-slate-800 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300">{c.label}</Link>
                : <span aria-current={last ? "page" : undefined} className={clsx("truncate", last && "font-medium text-slate-700")}>{c.label}</span>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/* ─────────────────── shortcuts help ─────────────────── */

function ShortcutHelp({ open, onClose, role }: { open: boolean; onClose: () => void; role: string }) {
  const rows = useMemo<[string, string][]>(() => [
    ["Ctrl/⌘ + K", "Search pages, records and actions"],
    ["/", "Open search (when not typing)"],
    ...goShortcutsFor(role).map(([k, d]): [string, string] => [`g then ${k}`, `Go to ${d.label}`]),
    ["[", "Collapse / expand the sidebar"],
    ["Type in a list field", "Search its options (party, item, account…)"],
    ["Esc", "Close overlays · clear a list search"],
    ["?", "Show this shortcut sheet"],
  ], [role]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-3" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="shortcut-help-title"
        className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl ring-1 ring-slate-200" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <div id="shortcut-help-title" className="flex items-center gap-2 text-sm font-bold text-slate-800"><Keyboard className="h-4 w-4" aria-hidden="true" /> Keyboard shortcuts</div>
          <button type="button" autoFocus onClick={onClose} aria-label="Close keyboard shortcuts" className="rounded text-slate-400 hover:text-slate-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"><X className="h-4 w-4" aria-hidden="true" /></button>
        </div>
        <div className="divide-y divide-slate-100">
          {rows.map(([k, d]) => (
            <div key={k} className="flex items-center justify-between gap-3 py-1.5">
              <span className="text-xs text-slate-600">{d}</span>
              <kbd className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">{k}</kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ─────────────────── top bar ─────────────────── */

export function TopBar({ user }: { user: { name: string; role: string } }) {
  const router = useRouter();
  const role = user.role;
  const [helpOpen, setHelpOpen] = useState(false);
  const gPressed = useRef(false);
  const gTimer = useRef<number | undefined>(undefined);

  const quickActions = useMemo(() => quickCreateForRole(role), [role]);
  const goTargets = useMemo(() => new Map(goShortcutsFor(role)), [role]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      if (e.key === "Escape") { setHelpOpen(false); gPressed.current = false; return; }
      if (e.key === "?") { e.preventDefault(); setHelpOpen(true); return; }
      const key = e.key.toLowerCase();
      if (gPressed.current) {
        gPressed.current = false;
        window.clearTimeout(gTimer.current);
        const dest = goTargets.get(key);
        if (dest) { e.preventDefault(); router.push(dest.href); }
        return;
      }
      if (key === "g") {
        gPressed.current = true;
        window.clearTimeout(gTimer.current);
        gTimer.current = window.setTimeout(() => { gPressed.current = false; }, 900);
      }
    }
    const onShowHelp = () => setHelpOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(SHOW_SHORTCUTS_EVENT, onShowHelp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(SHOW_SHORTCUTS_EVENT, onShowHelp);
      window.clearTimeout(gTimer.current);
    };
  }, [router, goTargets]);

  return (
    <>
      <div className="sticky top-[calc(3.5rem+env(safe-area-inset-top))] z-30 flex min-h-14 items-center justify-between gap-2 border-b border-slate-200 bg-white/95 px-2 py-1.5 backdrop-blur md:top-0 md:px-4 md:py-2">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Breadcrumbs role={role} />
          <button type="button" onClick={() => openCommandPalette()} aria-keyshortcuts="Control+K Meta+K"
            className="flex w-full max-w-sm items-center gap-2 rounded-md bg-slate-100 px-3 py-1.5 text-left text-xs text-slate-500 hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 lg:ml-auto">
            <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="flex-1 truncate">Search everything…</span>
            <kbd className="hidden rounded bg-white px-1.5 py-0.5 text-[10px] text-slate-500 ring-1 ring-slate-200 sm:inline">Ctrl K</kbd>
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          <button type="button" onClick={() => setHelpOpen(true)} className="hidden min-h-11 min-w-11 place-items-center rounded-md text-slate-500 hover:bg-slate-100 sm:grid" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">
            <Keyboard className="h-4 w-4" aria-hidden="true" />
          </button>
          <BellMenu role={role} />
          <QuickCreate actions={quickActions} />
          <div className="ml-1 hidden text-right sm:block">
            <div className="text-xs font-semibold leading-4 text-slate-800">{user.name}</div>
            <div className="text-[10px] leading-3 text-slate-400">{user.role.replace(/_/g, " ")}</div>
          </div>
        </div>
      </div>
      <ShortcutHelp open={helpOpen} onClose={() => setHelpOpen(false)} role={role} />
    </>
  );
}
