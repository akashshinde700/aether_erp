import { notFound, redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { resolveDealLinkStep } from "@/components/party/prefill";
import { LinkQuotationToDeal } from "./LinkQuotationToDeal";

export const dynamic = "force-dynamic";

/**
 * Second step of "new quotation for a deal": /quotations/new?dealId= saves the quotation and lands
 * here with its id. The client step links it to the deal (PUT /api/deals/:id { quotationId }) and
 * opens the deal; when the link fails the quotation is kept and the error is shown.
 *
 * The link runs only straight after this user saved the quotation (its CREATE audit row), so an
 * old or shared URL of this step just opens the quotation and never re-links anything. The deal
 * rules are checked again here (see resolveDealLinkStep): a deal won or reassigned meanwhile, or a
 * quotation for another customer, is explained instead of sent to the API.
 */
export default async function LinkQuotationToDealPage({ params }: { params: Promise<{ dealId: string; quotationId: string }> }) {
  const user = await requirePageAccess("quotations", "write");
  const step = await resolveDealLinkStep(prisma, user, await params, {
    canReadCrm: can(user.role, "crm", "read"),
    canWriteCrm: can(user.role, "crm", "write"),
  });
  if (step.kind === "notFound") notFound();
  if (step.kind === "redirect") redirect(step.to);

  // Keyed by the outcome: a refresh that changes it starts the step again instead of mixing states.
  return <LinkQuotationToDeal key={step.reason ?? "link"} dealId={step.dealId} dealLabel={step.dealLabel} quotation={step.quotation} blocked={step.reason} />;
}
