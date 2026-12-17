"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import { Search, Plus, Bell, Keyboard, X } from "lucide-react";

/* ─────────────── static navigation registry (command palette + shortcuts) ─────────────── */

export type NavEntry = { href: string; label: string; group: string; key?: string };

export const NAV_ENTRIES: NavEntry[] = [
  { href: "/home", label: "Dashboard", group: "Workspaces", key: "h" },
  { href: "/my-work", label: "My Work", group: "Workspaces" },
  { href: "/my-projects", label: "My Projects", group: "Workspaces" },
  { href: "/department", label: "Department", group: "Workspaces" },
  { href: "/approvals", label: "Approvals", group: "Workspaces" },
  { href: "/notifications", label: "Notifications", group: "Workspaces" },
  { href: "/parties", label: "Customers & Suppliers", group: "Selling", key: "p" },
  { href: "/quotations", label: "Quotations", group: "Selling", key: "q" },
  { href: "/sales-orders", label: "Sales Orders", group: "Selling" },
  { href: "/invoices", label: "Invoices", group: "Selling", key: "i" },
  { href: "/dispatch", label: "Dispatch Challans", group: "Selling" },
  { href: "/sales-returns", label: "Sales Returns", group: "Selling" },
  { href: "/back-orders", label: "Back Orders", group: "Selling" },
  { href: "/purchase-orders", label: "Purchase Orders", group: "Purchasing" },
  { href: "/grn", label: "Goods Receipts", group: "Purchasing" },
  { href: "/vendor-bills", label: "Vendor Bills", group: "Purchasing" },
  { href: "/purchase-returns", label: "Purchase Returns", group: "Purchasing" },
  { href: "/items", label: "Items", group: "Inventory", key: "i2" },
  { href: "/warehouses", label: "Warehouses", group: "Inventory" },
  { href: "/stock", label: "Stock Ledger", group: "Inventory" },
  { href: "/stock-entries", label: "Stock Entries", group: "Inventory" },
  { href: "/accounts", label: "Chart of Accounts", group: "Accounting" },
  { href: "/journals", label: "Journal Entries", group: "Accounting" },
  { href: "/payments", label: "Payments", group: "Accounting" },
  { href: "/expenses", label: "Expenses", group: "Accounting" },
  { href: "/reports/general-ledger", label: "General Ledger", group: "Reports" },
  { href: "/reports/trial-balance", label: "Trial Balance", group: "Reports" },
  { href: "/reports/pnl", label: "P&L Statement", group: "Reports" },
  { href: "/reports/party-ledger", label: "Party Ledger", group: "Reports" },
  { href: "/boms", label: "BOMs", group: "Manufacturing" },
  { href: "/machines", label: "Machines", group: "Manufacturing", key: "m" },
  { href: "/processes", label: "Processes", group: "Manufacturing" },
  { href: "/jobcards", label: "Jobcards", group: "Manufacturing", key: "j" },
  { href: "/production", label: "Production Batches", group: "Manufacturing" },
  { href: "/projects", label: "Projects", group: "Manufacturing" },
  { href: "/scheduling", label: "Scheduling", group: "Manufacturing" },
  { href: "/quality", label: "Quality Checks", group: "Manufacturing" },
  { href: "/jobwork", label: "Jobwork", group: "Manufacturing" },
  { href: "/customer-material", label: "Customer Material", group: "Manufacturing" },
  { href: "/analytics/sales", label: "Sales Analytics", group: "Analytics" },
  { href: "/analytics/inventory", label: "Inventory Analytics", group: "Analytics" },
  { href: "/analytics/production", label: "Production Analytics", group: "Analytics" },
  { href: "/employees", label: "Employees", group: "HR & CRM" },
  { href: "/departments", label: "Departments", group: "HR & CRM" },
  { href: "/leaves", label: "Leave Requests", group: "HR & CRM" },
  { href: "/leads", label: "Leads", group: "HR & CRM" },
  { href: "/users", label: "Users & Roles", group: "Admin" },
  { href: "/tools/metal-calculator", label: "Metal Calculator", group: "Tools" },
  { href: "/settings/numbering", label: "Number Series", group: "Tools" },
  { href: "/settings", label: "Settings", group: "Admin" },
];

const QUICK_ACTIONS = [
  { href: "/parties/new", label: "New Party", group: "Create" },
  { href: "/quotations/new", label: "New Quotation", group: "Create" },
  { href: "/sales-orders/new", label: "New Sales Order", group: "Create" },
  { href: "/invoices/new", label: "New Invoice", group: "Create" },
  { href: "/dispatch/new", label: "New Dispatch Challan", group: "Create" },
  { href: "/purchase-orders/new", label: "New Purchase Order", group: "Create" },
  { href: "/grn/new", label: "New GRN", group: "Create" },
  { href: "/vendor-bills/new", label: "New Vendor Bill", group: "Create" },
  { href: "/items/new", label: "New Item", group: "Create" },
  { href: "/stock-entries/new", label: "New Stock Entry", group: "Create" },
  { href: "/jobcards/new", label: "New Jobcard", group: "Create" },
  { href: "/production/new", label: "New Production Batch", group: "Create" },
  { href: "/payments/new", label: "New Payment", group: "Create" },
  { href: "/expenses/new", label: "New Expense", group: "Create" },
];

/* ─────────────── command palette (Ctrl/Cmd+K) ─────────────── */

type Hit = { href: string; label: string; sub?: string };

function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const [remote, setRemote] = useState<{ label: string; results: { id: number; title: string; sub?: string; href: string }[] }[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQ("");
      setIdx(0);
      setRemote([]);
      setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open]);

  useEffect(() => {
    if (q.trim().length < 2) { setRemote([]); return; }
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(q.trim())}`);
        const data = await res.json();
        setRemote(Array.isArray(data.groups) ? data.groups.filter((g: any) => g.results?.length) : []);
      } catch { /* offline-safe */ }
    }, 180);
    return () => clearTimeout(t);
  }, [q]);

  const localHits: Hit[] = [];
  if (q.trim()) {
    const needle = q.trim().toLowerCase();
    for (const e of [...NAV_ENTRIES, ...QUICK_ACTIONS]) {
      if (e.label.toLowerCase().includes(needle) || e.group.toLowerCase().includes(needle)) {
        localHits.push({ href: e.href, label: e.label, sub: e.group });
      }
    }
  }
  const remoteHits: Hit[] = remote.flatMap((g) => g.results.map((r) => ({ href: r.href, label: `${g.label}: ${r.title}`, sub: r.sub })));
  const all = localHits.length || remoteHits.length ? [...localHits, ...remoteHits].slice(0, 24) :
    q.trim() ? [] : [...NAV_ENTRIES.slice(0, 10)].map((e) => ({ href: e.href, label: e.label, sub: e.group }));

  function go(hit?: Hit) {
    const target = hit ?? all[idx];
    if (!target) return;
    onClose();
    router.push(target.href);
  }

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-slate-900/40 pt-[12vh]" onClick={onClose}>
      <div className="w-full max-w-xl overflow-hidden rounded-xl bg-white shadow-2xl ring-1 ring-slate-200" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-slate-100 px-4">
          <Search className="h-4 w-4 text-slate-400" />
          <input ref={inputRef} value={q} onChange={(e) => { setQ(e.target.value); setIdx(0); }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => Math.min(i + 1, all.length - 1)); }
              if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => Math.max(i - 1, 0)); }
              if (e.key === "Enter") { e.preventDefault(); go(); }
              if (e.key === "Escape") onClose();
            }}
            placeholder="Search parties, items, invoices, jobcards, pages… (Ctrl+K)"
            className="w-full py-3.5 text-sm outline-none" />
          <kbd className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">esc</kbd>
        </div>
        <div className="max-h-[46vh] overflow-y-auto py-1.5">
          {all.length === 0 && <div className="px-4 py-6 text-center text-sm text-slate-400">No matches for “{q}”</div>}
          {all.map((hit, i) => (
            <button key={hit.href + i} onMouseEnter={() => setIdx(i)} onClick={() => go(hit)}
              className={`flex w-full items-center justify-between px-4 py-2 text-left text-sm ${i === idx ? "bg-indigo-50" : ""}`}>
              <span className="font-medium text-slate-800">{hit.label}</span>
              <span className="text-[11px] text-slate-400">{hit.sub ?? ""}</span>
            </button>
          ))}
        </div>
        <div className="border-t border-slate-100 px-4 py-2 text-[10px] text-slate-400">
          ↑↓ navigate · Enter open · search runs across records too
        </div>
      </div>
    </div>
  );
}

/* ─────────────── notification bell ─────────────── */

function BellMenu() {
  const [count, setCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<any[]>([]);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/notifications/unread-count");
      const d = await r.json();
      setCount(Number(d.count) || 0);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 30000);
    return () => clearInterval(t);
  }, [refresh]);

  async function openBell() {
    setOpen((v) => !v);
    if (!open) {
      try {
        const r = await fetch("/api/notifications");
        const d = await r.json();
        setItems(Array.isArray(d) ? d.slice(0, 10) : []);
      } catch { /* ignore */ }
    }
  }

  async function markAllRead() {
    await fetch("/api/notifications/read-all", { method: "POST" }).catch(() => {});
    setCount(0);
    setItems((xs) => xs.map((x) => ({ ...x, isRead: true })));
    refresh();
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
            <button onClick={markAllRead} className="text-[11px] text-indigo-600 hover:underline">Mark all read</button>
          </div>
          <div className="max-h-80 overflow-y-auto">
            {items.length === 0 && <div className="px-3 py-6 text-center text-xs text-slate-400">Nothing here yet.</div>}
            {items.map((n) => (
              <a key={n.id} href={n.link || "/notifications"}
                className={`block border-b border-slate-50 px-3 py-2 hover:bg-indigo-50/50 ${n.isRead ? "opacity-60" : ""}`}>
                <div className="text-xs font-medium text-slate-800">{n.title}</div>
                {n.body && <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-500">{n.body}</div>}
                <div className="mt-0.5 text-[10px] text-slate-400">{new Date(n.createdAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</div>
              </a>
            ))}
          </div>
          <a href="/notifications" className="block bg-slate-50 px-3 py-2 text-center text-[11px] text-indigo-600 hover:bg-slate-100">View all notifications</a>
        </div>
      )}
    </div>
  );
}

/* ─────────────── quick create ─────────────── */

function QuickCreate() {
  const [open, setOpen] = useState(false);
  const common = QUICK_ACTIONS.slice(0, 8);
  return (
    <div className="relative">
      <button onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 items-center gap-1 rounded-md bg-indigo-600 px-2.5 text-xs font-semibold text-white hover:bg-indigo-700">
        <Plus className="h-3.5 w-3.5" /> New
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-9 z-50 w-56 overflow-hidden rounded-lg bg-white py-1 shadow-xl ring-1 ring-slate-200">
            {common.map((a) => (
              <a key={a.href} href={a.href} className="flex min-h-11 items-center px-3 py-2 text-sm text-slate-700 hover:bg-indigo-50">{a.label}</a>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/* ─────────────── shortcuts help ─────────────── */

const SHORTCUTS: [string, string][] = [
  ["Ctrl/⌘ + K", "Open global search & command palette"],
  ["g then h", "Go to Dashboard"],
  ["g then p", "Go to Parties"],
  ["g then i", "Go to Items"],
  ["g then j", "Go to Jobcards"],
  ["g then m", "Go to Machines"],
  ["g then q", "Go to Quotations"],
  ["?", "Show this shortcut sheet"],
  ["Esc", "Close overlays"],
];

function ShortcutHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40" onClick={onClose}>
      <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl ring-1 ring-slate-200" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-800"><Keyboard className="h-4 w-4" /> Keyboard shortcuts</div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X className="h-4 w-4" /></button>
        </div>
        <div className="divide-y divide-slate-100">
          {SHORTCUTS.map(([k, d]) => (
            <div key={k} className="flex items-center justify-between py-1.5">
              <span className="text-xs text-slate-600">{d}</span>
              <kbd className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">{k}</kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ─────────────── top bar ─────────────── */

export function TopBar({ user }: { user: { name: string; role: string } }) {
  const router = useRouter();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const gPressed = useRef(false);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (typing) return;
      if (e.key === "Escape") { setPaletteOpen(false); setHelpOpen(false); }
      if (e.key === "?") { e.preventDefault(); setHelpOpen(true); }
      if (e.key.toLowerCase() === "g") { gPressed.current = true; setTimeout(() => (gPressed.current = false), 900); return; }
      if (gPressed.current) {
        const map: Record<string, string> = { h: "/home", p: "/parties", i: "/items", j: "/jobcards", m: "/machines", q: "/quotations" };
        const dest = map[e.key.toLowerCase()];
        if (dest) { e.preventDefault(); gPressed.current = false; router.push(dest); }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router]);

  return (
    <>
      <div className="sticky top-[calc(3.5rem+env(safe-area-inset-top))] z-30 flex min-h-14 items-center justify-between gap-2 border-b border-slate-200 bg-white/95 px-2 py-1.5 backdrop-blur md:top-0 md:px-4 md:py-2">
        <button onClick={() => setPaletteOpen(true)}
          className="flex w-full max-w-sm items-center gap-2 rounded-md bg-slate-100 px-3 py-1.5 text-left text-xs text-slate-500 hover:bg-slate-200">
          <Search className="h-3.5 w-3.5" />
          <span className="flex-1">Search everything…</span>
          <kbd className="hidden rounded bg-white px-1.5 py-0.5 text-[10px] text-slate-500 ring-1 ring-slate-200 sm:inline">Ctrl K</kbd>
        </button>
        <div className="flex items-center gap-2.5">
          <button onClick={() => setHelpOpen(true)} className="hidden min-h-11 min-w-11 place-items-center rounded-md text-slate-500 hover:bg-slate-100 sm:grid" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">
            <Keyboard className="h-4 w-4" />
          </button>
          <BellMenu />
          <QuickCreate />
          <div className="ml-1 hidden text-right sm:block">
            <div className="text-xs font-semibold leading-4 text-slate-800">{user.name}</div>
            <div className="text-[10px] leading-3 text-slate-400">{user.role.replace("_", " ")}</div>
          </div>
        </div>
      </div>
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
      <ShortcutHelp open={helpOpen} onClose={() => setHelpOpen(false)} />
    </>
  );
}
