import type { SeedCtx } from "./types";
import { seedMasters } from "./masters";
import { seedProcesses } from "./processes";
import { seedBoms } from "./boms";
import { seedCrm } from "./crm";
import { seedRequisitions } from "./requisitions";
import { seedDeliveryChallans } from "./deliveryChallans";
import { seedRouting } from "./routing";
import { seedOee } from "./oee";
import { seedQualityTemplates } from "./qualityTemplates";
import { seedLots } from "./lots";
import { seedRfqs } from "./rfqs";
import { seedMrp } from "./mrp";
import { seedProforma } from "./proforma";
import { seedAdvances } from "./advances";
import { seedTds } from "./tds";
import { seedEwayBills } from "./ewayBills";
import { seedServiceCalls } from "./serviceCalls";
import { seedPm } from "./pm";
// round 3
import { seedR3Controls } from "./round3/controls";
import { seedR3Boms } from "./round3/boms";
import { seedR3Reservations } from "./round3/reservations";
import { seedR3StockTransfers } from "./round3/stockTransfers";
import { seedR3Purchase } from "./round3/purchase";
import { seedR3InwardQc } from "./round3/inwardQc";
import { seedR3ApMatch } from "./round3/apMatch";
import { seedR3StockEntries } from "./round3/stockEntries";
import { seedR3Sales } from "./round3/sales";
import { seedR3WorkOrders } from "./round3/workOrders";
import { seedR3OpExecution } from "./round3/opExecution";
import { seedR3Production } from "./round3/production";
import { seedR3Dispatch } from "./round3/dispatch";
import { seedR3DispatchBilling } from "./round3/dispatchBilling";
import { seedR3Projects } from "./round3/projects";
import { seedR3FlowControls } from "./round3/flowControls";

/** Module seeds, run by prisma/seed.ts after the core dataset and number sequences exist. */
export async function seedModules(ctx: SeedCtx): Promise<Record<string, number>> {
  await seedMasters(ctx);
  await seedProcesses(ctx);
  await seedBoms(ctx);
  await seedCrm(ctx);
  await seedRequisitions(ctx);
  await seedDeliveryChallans(ctx);
  // round 2 (masters first, then documents that reference them)
  await seedRouting(ctx);
  await seedOee(ctx);
  await seedQualityTemplates(ctx);
  await seedLots(ctx);
  await seedRfqs(ctx);
  await seedMrp(ctx);
  await seedProforma(ctx);
  await seedAdvances(ctx);
  await seedTds(ctx);
  await seedEwayBills(ctx);
  await seedServiceCalls(ctx);
  await seedPm(ctx);
  // round 3 (controls and grants first; flowControls LAST so every earlier seed runs with the
  // gates off, exactly as before; it turns on only the e2e-safe flags)
  await seedR3Controls(ctx);
  await seedR3Boms(ctx);
  await seedR3Reservations(ctx);
  await seedR3StockTransfers(ctx);
  await seedR3Purchase(ctx);
  await seedR3InwardQc(ctx);
  await seedR3ApMatch(ctx);
  await seedR3StockEntries(ctx);
  await seedR3Sales(ctx);
  await seedR3WorkOrders(ctx);
  await seedR3OpExecution(ctx);
  await seedR3Production(ctx);
  await seedR3Dispatch(ctx);
  await seedR3DispatchBilling(ctx);
  await seedR3Projects(ctx);
  await seedR3FlowControls(ctx);
  const { prisma } = ctx;
  return {
    leads: await prisma.lead.count(),
    deals: await prisma.deal.count(),
    contacts: await prisma.contact.count(),
    crmTasks: await prisma.crmTask.count(),
    deliveryChallans: await prisma.deliveryChallan.count(),
    requisitions: await prisma.purchaseRequisition.count(),
    workCenters: await prisma.workCenter.count(),
    routingOperations: await prisma.routingOperation.count(),
    shifts: await prisma.shift.count(),
    qualityTemplates: await prisma.qualityTemplate.count(),
    inventoryLots: await prisma.inventoryLot.count(),
    serialNumbers: await prisma.serialNumber.count(),
    rfqs: await prisma.rfq.count(),
    supplierQuotes: await prisma.supplierQuote.count(),
    mrpRuns: await prisma.mrpRun.count(),
    proformaInvoices: await prisma.proformaInvoice.count(),
    partyAdvances: await prisma.partyAdvance.count(),
    tdsSections: await prisma.tdsSection.count(),
    tdsDeductions: await prisma.tdsDeduction.count(),
    ewayBills: await prisma.ewayBill.count(),
    serviceCalls: await prisma.serviceCall.count(),
    projects: await prisma.project.count(),
    timesheets: await prisma.timesheet.count(),
    // round 3
    userGrants: await prisma.userGrant.count(),
    materialRequirements: await prisma.materialRequirement.count(),
    stockReservations: await prisma.stockReservation.count(),
    stockTransfers: await prisma.stockTransfer.count(),
  };
}

export type { SeedCtx } from "./types";
