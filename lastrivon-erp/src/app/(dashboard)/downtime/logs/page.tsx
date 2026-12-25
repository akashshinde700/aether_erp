import { requirePageAccess } from "@/lib/scoping";
import { ProductionLogsView } from "@/components/oee/ProductionLogsView";

export const dynamic = "force-dynamic";

export default async function ProductionLogsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("downtime");
  return <ProductionLogsView user={user} basePath="/downtime/logs" sp={await searchParams} />;
}
