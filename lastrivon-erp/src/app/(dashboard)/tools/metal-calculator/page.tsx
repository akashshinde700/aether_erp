import { requirePageAccess } from "@/lib/scoping";
import { MetalCalculatorClient } from "./MetalCalculatorClient";

export const dynamic = "force-dynamic";

export default async function MetalCalculatorPage() {
  await requirePageAccess("tools");
  return <MetalCalculatorClient />;
}
