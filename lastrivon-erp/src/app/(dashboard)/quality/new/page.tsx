import { DocForm } from "@/components/DocForm";
import { requirePageAccess } from "@/lib/scoping";
import { StartInspectionPanel } from "@/components/quality/StartInspectionPanel";

export const dynamic = "force-dynamic";

export default async function NewQualityCheckPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("quality", "write");
  return (
    <div>
    <StartInspectionPanel user={user} searchParams={await searchParams} />
    <DocForm title="New Quality Check" subtitle="Record measured parameters; finalise the result from the detail page"
      endpoint="/api/quality" successBase="/quality" back="/quality" taxMode="plain"
      headers={[
        { key: "date", label: "Date", type: "date", required: true },
        { key: "refType", label: "Against type", type: "select", defaultValue: "JOBCARD",
          opts: [{ value: "GRN", label: "GRN" }, { value: "JOBCARD", label: "Jobcard" }, { value: "PRODUCTION", label: "Production batch" }] },
        { key: "refNo", label: "Reference no", type: "text", placeholder: "JC-26-00003", required: true },
        { key: "inspector", label: "Inspector", type: "text", placeholder: "R. Patil" },
        { key: "remarks", label: "Remarks", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "parameter", label: "Parameter", kind: "text", placeholder: "OD tolerance" },
        { key: "expected", label: "Expected", kind: "text", placeholder: "50.0 ±0.1 mm" },
        { key: "actual", label: "Actual", kind: "text", placeholder: "50.05 mm" },
        { key: "result", label: "Result", kind: "select", opts: [{ value: "PASS", label: "PASS" }, { value: "FAIL", label: "FAIL" }] },
      ]}
      lineInit={{ parameter: "", expected: "", actual: "", result: "PASS" }}
    />
    </div>
  );
}
