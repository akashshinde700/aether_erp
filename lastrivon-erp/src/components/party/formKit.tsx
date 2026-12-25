"use client";

/**
 * Building blocks shared by the master forms (party, item): labelled field with inline
 * error / hint, card section with an error counter, checkbox toggle and the sticky section nav.
 * Labels render as <label><span>Label</span>…</label> so browser automation can find
 * controls by their visible label text.
 */
import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, type LucideIcon } from "lucide-react";
import { cn } from "@/components/ui";

/** Error ring for inputs (important: wins over the kit's default ring colour). */
export const ERR_RING = "!ring-rose-400";

export function F({ label, k, error, hint, children, className, required }: {
  label: string; k: string; error?: string | null; hint?: ReactNode; children: ReactNode; className?: string; required?: boolean;
}) {
  return (
    <label className={cn("block", className)} id={`pf-wrap-${k}`}>
      <span className="mb-1 block text-xs font-medium text-slate-600">{label}{required ? " *" : ""}</span>
      {children}
      {error ? (
        <span className="mt-1 flex items-start gap-1 text-[11px] font-medium text-rose-600" role="alert">
          <AlertTriangle className="mt-px h-3 w-3 shrink-0" />{error}
        </span>
      ) : hint ? <span className="mt-1 block text-[11px] text-slate-400">{hint}</span> : null}
    </label>
  );
}

export function FormSection({ id, title, icon: Icon, subtitle, errorCount, children, actions, grid = true }: {
  id: string; title: string; icon: LucideIcon; subtitle?: string; errorCount: number; children: ReactNode; actions?: ReactNode; grid?: boolean;
}) {
  return (
    <section id={`sec-${id}`} data-section={id} className="scroll-mt-4 rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-5 py-3">
        <Icon className="h-4 w-4 text-indigo-500" />
        <h2 className="text-sm font-semibold text-slate-800">{title}</h2>
        {errorCount > 0 && <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-semibold text-rose-700">{errorCount} to fix</span>}
        {subtitle && <span className="text-xs text-slate-400">{subtitle}</span>}
        {actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}
      </div>
      {grid ? <div className="grid grid-cols-1 gap-x-5 gap-y-4 p-5 sm:grid-cols-2 lg:grid-cols-3">{children}</div> : children}
    </section>
  );
}

export function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-1 py-1.5">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
      <span>
        <span className="block text-sm font-medium text-slate-700">{label}</span>
        {hint && <span className="block text-[11px] text-slate-400">{hint}</span>}
      </span>
    </label>
  );
}

/** Sticky list of section links; highlights the section in view and shows its error count. */
export function SectionNav({ sections, errorsFor, footer }: {
  sections: { id: string; label: string; icon: LucideIcon }[];
  errorsFor: (id: string) => number;
  footer?: ReactNode;
}) {
  const [active, setActive] = useState(sections[0]?.id ?? "");
  useEffect(() => {
    const els = sections.map((s) => document.getElementById(`sec-${s.id}`)).filter(Boolean) as HTMLElement[];
    const obs = new IntersectionObserver((entries) => {
      const visible = entries.filter((en) => en.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (visible[0]) setActive((visible[0].target as HTMLElement).dataset.section ?? "");
    }, { rootMargin: "-10% 0px -60% 0px" });
    els.forEach((el) => obs.observe(el));
    return () => obs.disconnect();
  }, [sections]);
  return (
    <nav className="lg:sticky lg:top-4 lg:self-start" aria-label="Form sections">
      <div className="flex gap-1 overflow-x-auto rounded-xl bg-white p-2 shadow-sm ring-1 ring-slate-200 lg:flex-col">
        {sections.map((s) => {
          const n = errorsFor(s.id);
          const Icon = s.icon;
          return (
            <a key={s.id} href={`#sec-${s.id}`}
              onClick={(e) => { e.preventDefault(); document.getElementById(`sec-${s.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }); setActive(s.id); }}
              className={cn("flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors",
                active === s.id ? "bg-indigo-50 text-indigo-700" : "text-slate-600 hover:bg-slate-50")}>
              <Icon className="h-3.5 w-3.5" />
              <span className="whitespace-nowrap">{s.label}</span>
              {n > 0 && <span className="ml-auto rounded-full bg-rose-500 px-1.5 text-[10px] font-bold text-white">{n}</span>}
            </a>
          );
        })}
      </div>
      {footer}
    </nav>
  );
}

/** Focus a field by its key (wrapper id pf-wrap-<key>), falling back to its section. */
export function focusField(k: string, sectionOf?: string) {
  const wrap = document.getElementById(`pf-wrap-${k}`) ?? (sectionOf ? document.getElementById(`sec-${sectionOf}`) : null);
  wrap?.scrollIntoView({ behavior: "smooth", block: "center" });
  const input = wrap?.querySelector<HTMLElement>("input, select, textarea, button");
  setTimeout(() => input?.focus({ preventScroll: true }), 250);
}

/** Ctrl/Cmd+S runs `submit` from anywhere on the page. */
export function useCtrlS(submit: () => void) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        submit();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [submit]);
}
