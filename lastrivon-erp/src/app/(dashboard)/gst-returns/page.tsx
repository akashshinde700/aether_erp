import { requirePageAccess } from "@/lib/scoping";
import { isManager } from "@/lib/auth";
import { PageHeader } from "@/components/ui";
import { GstReturnsClient } from "./GstReturnsClient";

export const dynamic = "force-dynamic";

export default async function GstReturnsPage() {
  const user = await requirePageAccess("reports");
  return (
    <div>
      <PageHeader title="GST Returns & Exports" subtitle="GSTR-1 / GSTR-3B draft files, e-invoice JSON and Tally XML masters+vouchers — for review and manual upload; nothing here files a return" />
      <GstReturnsClient canPush={isManager(user)} />
    </div>
  );
}
