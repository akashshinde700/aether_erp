import { redirect } from "next/navigation";
import { getFreshSessionUser } from "@/lib/auth";

export default async function PrintLayout({ children }: { children: React.ReactNode }) {
  const user = await getFreshSessionUser();
  if (!user) redirect("/login");
  return (
    <div className="min-h-screen bg-slate-100 py-6 print:bg-white print:py-0">
      <div className="mx-auto max-w-[820px] print:max-w-none">{children}</div>
    </div>
  );
}
