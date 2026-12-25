import Link from "next/link";
import type { ReactNode } from "react";
import { Mail, MessageCircle, Phone } from "lucide-react";
import { cn } from "../ui";

/** Server-safe building blocks for CRM record pages. */

export function CrmCard({ title, icon, count, actions, children, className, bodyClassName }: {
  title: string; icon?: ReactNode; count?: number; actions?: ReactNode; children: ReactNode; className?: string; bodyClassName?: string;
}) {
  return (
    <section className={cn("rounded-xl bg-white shadow-sm ring-1 ring-slate-200", className)} aria-label={title}>
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold text-slate-800">
          {icon && <span className="text-slate-400" aria-hidden="true">{icon}</span>}
          {title}
          {count !== undefined && <span className="rounded-full bg-slate-100 px-1.5 text-[11px] font-semibold tabular-nums text-slate-500">{count}</span>}
        </h2>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </div>
      <div className={cn("p-4", bodyClassName)}>{children}</div>
    </section>
  );
}

export type InfoItem = { label: string; value: ReactNode; wide?: boolean };

/** Label / value pairs; empty values are dropped so the card stays short. */
export function InfoList({ items, cols = 2 }: { items: InfoItem[]; cols?: 1 | 2 }) {
  const shown = items.filter((i) => i.value !== null && i.value !== undefined && i.value !== "" && i.value !== false);
  if (!shown.length) return <p className="text-sm text-slate-400">No details yet.</p>;
  return (
    <dl className={cn("grid gap-x-4 gap-y-3", cols === 2 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1")}>
      {shown.map((i) => (
        <div key={i.label} className={cn("min-w-0", i.wide && cols === 2 ? "sm:col-span-2" : "")}>
          <dt className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{i.label}</dt>
          <dd className="mt-0.5 break-words text-sm text-slate-800">{i.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Call / WhatsApp / email buttons for a person (only the ones that apply). */
export function ContactActions({ phone, email, whatsapp }: { phone?: string | null; email?: string | null; whatsapp?: string | null }) {
  const btn = "inline-flex items-center gap-1.5 rounded-md bg-white px-2.5 py-1.5 text-xs font-medium ring-1 ring-inset transition";
  if (!phone && !email && !whatsapp) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {phone && (
        <a href={`tel:${phone.replace(/[^\d+]/g, "")}`} className={cn(btn, "text-sky-700 ring-sky-200 hover:bg-sky-50")}>
          <Phone className="h-3.5 w-3.5" aria-hidden="true" /> Call {phone}
        </a>
      )}
      {whatsapp && (
        <a href={whatsapp} target="_blank" rel="noopener noreferrer" className={cn(btn, "text-emerald-700 ring-emerald-200 hover:bg-emerald-50")}>
          <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" /> WhatsApp
        </a>
      )}
      {email && (
        <a href={`mailto:${email}`} className={cn(btn, "text-indigo-700 ring-indigo-200 hover:bg-indigo-50")}>
          <Mail className="h-3.5 w-3.5" aria-hidden="true" /> {email}
        </a>
      )}
    </div>
  );
}

/** Small inline link used inside info lists and tables. */
export function RecordLink({ href, children }: { href: string; children: ReactNode }) {
  return <Link href={href} className="font-medium text-indigo-700 hover:underline">{children}</Link>;
}

/** Friendly placeholder with an optional call to action. */
export function EmptyHint({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-slate-200 px-4 py-5 text-center text-sm text-slate-500">
      <p>{children}</p>
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
