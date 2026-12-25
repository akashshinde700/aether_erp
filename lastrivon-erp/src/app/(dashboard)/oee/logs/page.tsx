import { requirePageAccess } from "@/lib/scoping";
import { ProductionLogsView } from "@/components/oee/ProductionLogsView";

export const dynamic = "force-dynamic";

/** The production log register seen from the OEE side; entries are made under /downtime/logs (shop floor). */
export default async function OeeLogsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("oee");
  return <ProductionLogsView user={user} basePath="/oee/logs" sp={await searchParams} />;
}
