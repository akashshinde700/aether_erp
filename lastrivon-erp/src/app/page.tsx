import Link from "next/link";
import { getFreshSessionUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import {
  Anvil, ReceiptText, Boxes, Calculator, BookOpen, Wrench, Users, ShieldCheck,
  ArrowRight, Factory, Truck, CreditCard, Target,
} from "lucide-react";

export const dynamic = "force-dynamic";

const MODULES = [
  { icon: ReceiptText, title: "Accounting", desc: "Chart of accounts, double-entry journals, GST invoices, general ledger" },
  { icon: Boxes, title: "Inventory", desc: "Items, warehouses, movement-based stock ledger with running balances" },
  { icon: Truck, title: "Sales & Purchase", desc: "Quotations → orders → dispatch → invoices → payments, GRN returns" },
  { icon: Wrench, title: "Manufacturing", desc: "BOMs, jobcards with task progress, production batches, jobwork" },
  { icon: Users, title: "CRM", desc: "Leads pipeline with status progression and value tracking" },
  { icon: Calculator, title: "Metal Calculator", desc: "Weight and price of raw-metal shapes for the shop floor" },
];

export default async function LandingPage() {
  const user = await getFreshSessionUser();
  if (user) redirect("/home");

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="mx-auto flex max-w-6xl items-center justify-between px-6 py-6">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600"><Anvil className="h-5 w-5 text-white" /></div>
          <div>
            <div className="text-sm font-bold">Lastrivon ERP</div>
            <div className="text-[10px] text-slate-400">Smart Manufacturing Suite</div>
          </div>
        </div>
        <Link href="/login" className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">
          Sign in
        </Link>
      </header>

      <section className="mx-auto max-w-6xl px-6 pb-10 pt-14">
        <div className="rounded-3xl bg-gradient-to-br from-indigo-600/20 via-slate-900 to-slate-950 p-10 ring-1 ring-indigo-500/20">
          <div className="flex items-center gap-2 text-xs font-medium text-indigo-300">
            <Factory className="h-3.5 w-3.5" /> For ShreeForge Industries — Pune
          </div>
          <h1 className="mt-4 max-w-2xl text-4xl font-bold leading-tight text-white sm:text-5xl">
            One ERP for the whole forge —<br />from steel bar to dispatch.
          </h1>
          <p className="mt-4 max-w-xl text-sm leading-6 text-slate-300">
            Accounting with a balanced general ledger, strict stock discipline, GST-ready invoices,
            shop-floor jobcards with task progress, production batches, quality checks and outsourced jobwork —
            in one clean suite.
          </p>
          <div className="mt-7 flex flex-wrap items-center gap-3">
            <Link href="/login" className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-indigo-700">
              Open the demo <ArrowRight className="h-4 w-4" />
            </Link>
            <span className="rounded-lg bg-white/5 px-4 py-2.5 text-xs text-slate-300 ring-1 ring-white/10">
              Use your organization-provided account
            </span>
          </div>
        </div>

        <div className="mt-10 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {MODULES.map((m) => (
            <div key={m.title} className="rounded-2xl bg-white/5 p-5 ring-1 ring-white/10">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-600/20">
                <m.icon className="h-5 w-5 text-indigo-300" />
              </div>
              <h3 className="mt-3 text-sm font-semibold text-white">{m.title}</h3>
              <p className="mt-1 text-xs leading-5 text-slate-400">{m.desc}</p>
            </div>
          ))}
        </div>

        <div className="mt-10 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            ["14", "Seeded invoices"], ["49", "Stock movements"], ["29", "GL journals"], ["9", "Live jobcards"],
          ].map(([v, l]) => (
            <div key={l} className="rounded-xl bg-white/5 p-4 text-center ring-1 ring-white/10">
              <div className="text-2xl font-bold text-white">{v}</div>
              <div className="mt-0.5 text-[11px] text-slate-400">{l}</div>
            </div>
          ))}
        </div>

        <div className="mt-10 flex flex-wrap gap-5 text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1.5"><ShieldCheck className="h-3.5 w-3.5" /> Balanced journals, no negative stock</span>
          <span className="inline-flex items-center gap-1.5"><BookOpen className="h-3.5 w-3.5" /> Clean-room design — UTech + ERPNext inspired</span>
          <span className="inline-flex items-center gap-1.5"><CreditCard className="h-3.5 w-3.5" /> CGST/SGST vs IGST by party state</span>
          <span className="inline-flex items-center gap-1.5"><Target className="h-3.5 w-3.5" /> Attention-required dashboard</span>
        </div>
      </section>
    </div>
  );
}
