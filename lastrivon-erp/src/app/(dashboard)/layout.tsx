import { cookies } from "next/headers";
import { requirePageAccess } from "@/lib/scoping";
import { NAV_PREFS_COOKIE, parseNavPrefs } from "@/lib/nav";
import { Sidebar } from "@/components/Sidebar";
import { TopBar } from "@/components/TopBar";
import { CommandPalette } from "@/components/CommandPalette";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await requirePageAccess();
  // Sidebar preferences (collapsed, open groups, pins, recents) render on the server, so the
  // menu appears exactly as the user left it. Unknown or tampered values are dropped by the parser.
  const navPrefs = parseNavPrefs((await cookies()).get(NAV_PREFS_COOKIE)?.value);
  return (
    <div className="flex min-h-dvh flex-col overflow-x-hidden bg-slate-50 md:h-dvh md:flex-row md:overflow-hidden">
      <Sidebar user={{ name: user.name, email: user.email, role: user.role }} prefs={navPrefs} />
      <div className="flex min-w-0 flex-1 flex-col pt-[calc(3.5rem+env(safe-area-inset-top))] md:pt-0">
        <TopBar user={{ name: user.name, role: user.role }} />
        <main className="dashboard-main min-h-[calc(100dvh-3.5rem)] min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain pb-[calc(6rem+env(safe-area-inset-bottom))] md:min-h-0 md:pb-24">
          <div className="mx-auto w-full max-w-7xl px-3 py-4 sm:px-5 sm:py-5 lg:px-6 lg:py-6">{children}</div>
        </main>
      </div>
      <CommandPalette role={user.role} />
    </div>
  );
}
