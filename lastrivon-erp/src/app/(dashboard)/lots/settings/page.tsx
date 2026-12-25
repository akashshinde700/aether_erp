import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { PageHeader } from "@/components/ui";
import { LotsTabs } from "@/components/lots/LotsTabs";
import { Note } from "@/components/lots/LotBits";
import { TrackingSettingsTable } from "@/components/lots/TrackingSettingsTable";
import { trackingSettings } from "@/server/api/lots";

export const dynamic = "force-dynamic";

export default async function LotSettingsPage() {
  const user = await requirePageAccess("lots");
  const canWrite = can(user.role, "lots", "write") && can(user.role, "items", "write");
  const items = await trackingSettings();
  return (
    <div>
      <PageHeader title="Item tracking" subtitle="Choose which items carry lot / batch numbers, serial numbers and a shelf life" />
      <LotsTabs active="settings" />
      <div className="space-y-4">
        <Note>
          <ul className="list-disc space-y-0.5 pl-4">
            <li><strong>Lot / batch</strong>: receipts and production are split into lots; issues and dispatches pick lots (earliest expiry first).</li>
            <li><strong>Serial no</strong>: every unit gets its own number, followed to the customer, warranty and service calls.</li>
            <li><strong>Shelf life</strong>: expiry = mfg date + days; expired lots cannot be issued.</li>
            <li>Items marked <strong>QC release</strong> in the item master start each lot in quarantine until a passed quality check.</li>
            <li>Stock already on hand stays outside lots until you add opening lots on <Link href="/lots/reconciliation" className="underline">Reconciliation</Link>.</li>
          </ul>
        </Note>
        {!canWrite && <Note tone="warn">Your role can view these settings but not change them (it needs write access to Lots and Items).</Note>}
        <TrackingSettingsTable canWrite={canWrite} items={items} />
      </div>
    </div>
  );
}
