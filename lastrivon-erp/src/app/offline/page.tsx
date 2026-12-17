import Link from "next/link";
import { WifiOff } from "lucide-react";

export const metadata = {
  title: { absolute: "Offline | Lastrivon ERP" },
  description: "Reconnect to securely access your ERP workspace.",
};

export default function OfflinePage() {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-slate-950 px-5 py-10 text-white">
      <section className="w-full max-w-lg rounded-3xl border border-white/10 bg-white/[0.04] p-7 shadow-2xl sm:p-10">
        <div className="mb-6 grid h-14 w-14 place-items-center rounded-2xl bg-indigo-500/20 text-indigo-200">
          <WifiOff className="h-7 w-7" aria-hidden="true" />
        </div>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-200">Lastrivon ERP</p>
        <h1 className="mt-3 text-3xl font-bold tracking-tight">You’re offline</h1>
        <p className="mt-3 text-sm leading-6 text-slate-300">Reconnect to access dashboards, records and transactions. To protect business data, this app does not save private ERP pages or queue financial and inventory changes while offline.</p>
        <div className="mt-7 flex flex-col gap-3 sm:flex-row">
          <form action="/" method="get"><button type="submit" className="min-h-11 rounded-xl bg-indigo-500 px-5 text-sm font-semibold text-white hover:bg-indigo-400">Try again</button></form>
          <Link href="/login" className="inline-flex min-h-11 items-center justify-center rounded-xl border border-white/15 px-5 text-sm font-semibold text-slate-100 hover:bg-white/5">Go to sign in</Link>
        </div>
        <p className="mt-6 text-xs text-slate-500">No changes are marked as complete until the server confirms them.</p>
      </section>
    </main>
  );
}
