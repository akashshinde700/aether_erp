import { getSessionUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import { can } from "@/lib/permissions";
import { PageHeader } from "@/components/ui";
import { GstReturnsClient } from "./GstReturnsClient";

export const dynamic = "force-dynamic";

export default async function GstReturnsPage() {
  const me = await getSessionUser();
  if (!me) redirect("/login");
  if (!can(me.role, "reports", "read")) {
    return (
      <div>
        <PageHeader title="GST Returns" />
        <p className="rounded-xl bg-white p-6 text-sm text-slate-500 ring-1 ring-slate-200">Your role ({me.role}) cannot read reports.</p>
      </div>
    );
  }
  return (
    <div>
      <PageHeader title="GST Returns & Exports" subtitle="GSTR-1 / GSTR-3B draft files, e-invoice JSON and Tally XML masters+vouchers — for review and manual upload; nothing here files a return" />
      <GstReturnsClient />
    </div>
  );
}
