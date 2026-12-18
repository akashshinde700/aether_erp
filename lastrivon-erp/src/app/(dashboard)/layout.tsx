import { redirect } from "next/navigation";
import { getFreshSessionUser } from "@/lib/auth";
import { Sidebar } from "@/components/Sidebar";
import { TopBar } from "@/components/TopBar";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await getFreshSessionUser();
  if (!user) redirect("/login");
  return (
    <div className="flex min-h-dvh flex-col overflow-x-hidden bg-slate-50 md:h-dvh md:flex-row md:overflow-hidden">
      <Sidebar user={user} />
      <div className="flex min-w-0 flex-1 flex-col pt-[calc(3.5rem+env(safe-area-inset-top))] md:pt-0">
        <TopBar user={{ name: user.name, role: user.role }} />
        <main className="dashboard-main min-h-[calc(100dvh-3.5rem)] min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain pb-[calc(6rem+env(safe-area-inset-bottom))] md:min-h-0 md:pb-0">
          <div className="mx-auto w-full max-w-7xl px-3 py-4 sm:px-5 sm:py-5 lg:px-6 lg:py-6">{children}</div>
        </main>
      </div>
    </div>
  );
}
