import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { DOWNTIME_CATEGORY_KEYS, istDateTimeInput, nowMs, type DowntimeCategoryKey } from "@/lib/oee";
import { jobcardOptions, machineOptions, peopleOptions, workCenterOptions } from "@/server/api/oee";
import { DowntimeForm } from "@/components/oee/DowntimeForm";

export const dynamic = "force-dynamic";

export default async function NewDowntimePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("downtime", "write");
  const sp = await searchParams;
  const [machines, workCenters, jobcards, people] = await Promise.all([
    machineOptions(),
    workCenterOptions(undefined, { activeOnly: true }),
    jobcardOptions(user),
    user.role === "OPERATOR" ? Promise.resolve(null) : peopleOptions(),
  ]);
  const askedMachine = Number(sp.machineId);
  const defaultMachineId = machines.some((m) => m.id === askedMachine) ? askedMachine : null;
  const askedCategory = typeof sp.category === "string" ? sp.category : "";
  const defaultCategory = (DOWNTIME_CATEGORY_KEYS as string[]).includes(askedCategory) ? (askedCategory as DowntimeCategoryKey) : undefined;

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="Report a stoppage"
        subtitle="Log it the moment the machine stops; close it with the action taken when it runs again" />
      <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:p-6">
        <DowntimeForm mode="create" machines={machines} workCenters={workCenters} jobcards={jobcards}
          reporters={people} currentUserId={user.id} nowInput={istDateTimeInput(nowMs())}
          defaultMachineId={defaultMachineId} defaultCategory={defaultCategory} />
      </div>
    </div>
  );
}
