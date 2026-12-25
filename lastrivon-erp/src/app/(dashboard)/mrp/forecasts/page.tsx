import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { todayISO } from "@/lib/format";
import { addDaysIso, MRP_MAX_HORIZON_DAYS } from "@/lib/mrp";
import { PageHeader, LinkButton } from "@/components/ui";
import { ForecastManager } from "@/components/mrp/ForecastManager";
import { listForecastRows, mrpFormOptions } from "@/server/api/mrp";

export const dynamic = "force-dynamic";

export default async function MrpForecastsPage() {
  const user = await requirePageAccess("mrp");
  const canWrite = can(user.role, "mrp", "write");
  const today = todayISO();
  const [rows, options] = await Promise.all([
    listForecastRows({ from: addDaysIso(today, -90) }),
    canWrite ? mrpFormOptions() : Promise.resolve({ items: [], warehouses: [] }),
  ]);
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title="Demand forecasts"
        subtitle="Expected demand per item and date. Runs with “Saved forecasts” use the lines inside their horizon; sales orders of the same item consume the forecast first."
        actions={
          <div className="flex flex-wrap gap-2">
            <LinkButton href="/mrp" label="MRP runs" variant="secondary" />
            {canWrite && <LinkButton href="/mrp/new" label="New MRP run" />}
          </div>
        }
      />
      <ForecastManager rows={rows} items={options.items} canWrite={canWrite} today={today} maxDate={addDaysIso(today, MRP_MAX_HORIZON_DAYS)} />
    </div>
  );
}
