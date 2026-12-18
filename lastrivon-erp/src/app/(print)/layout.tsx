import { requirePageAccess } from "@/lib/scoping";

export default async function PrintLayout({ children }: { children: React.ReactNode }) {
  await requirePageAccess();
  return (
    <div className="min-h-screen bg-slate-100 py-6 print:bg-white print:py-0">
      <div className="mx-auto max-w-[820px] print:max-w-none">{children}</div>
    </div>
  );
}
