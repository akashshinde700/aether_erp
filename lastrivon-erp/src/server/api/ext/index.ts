import type { ApiExtension } from "./types";
import { mastersExt } from "./masters";
import { crmExt } from "./crm";
import { deliveryChallansExt } from "./deliveryChallans";
import { requisitionsExt } from "./requisitions";
import { bomsExt } from "./boms";
import { jobcardsExt } from "./jobcards";
import { searchExt } from "./search";
import { mrpExt } from "./mrp";
import { rfqsExt } from "./rfqs";
import { lotsExt } from "./lots";
import { qualityTemplatesExt } from "./qualityTemplates";
import { routingExt } from "./routing";
import { oeeExt } from "./oee";
import { proformaExt } from "./proforma";
import { ewayBillsExt } from "./ewayBills";
import { advancesExt } from "./advances";
import { tdsExt } from "./tds";
import { serviceCallsExt } from "./serviceCalls";
import { pmExt } from "./pm";
// round 3
import { qcGateExt } from "./qcGate";
import { plannerGuardExt } from "./plannerGuard";
import { controlsExt } from "./controls";
import { auditLogExt } from "./auditLog";
import { reservationsExt } from "./reservations";
import { materialRequirementsExt } from "./materialRequirements";
import { stockTransfersExt } from "./stockTransfers";
import { stockReportsExt } from "./stockReports";
import { plannerExt } from "./planner";
import { financeReportsExt } from "./financeReports";
import { booksExt } from "./books";
import { purchaseFlowExt } from "./purchaseFlow";
import { inwardQcExt } from "./inwardQc";
import { apMatchExt } from "./apMatch";
import { stockEntriesExt } from "./stockEntries";
import { salesFlowExt } from "./salesFlow";
import { workOrdersExt } from "./workOrders";
import { operationEntriesExt } from "./operationEntries";
import { productionExt } from "./production";
import { fulfilmentExt } from "./fulfilment";
import { dispatchBillingExt } from "./dispatchBilling";
import { projectCostExt } from "./projectCost";
import { approvalQueueExt } from "./approvalQueue";
import { machinesMasterExt } from "./machinesMaster";
import { actionCenterExt } from "./actionCenter";
// round 6
import { numberSeriesExt } from "./numberSeries";
import { itemMastersExt } from "./itemMasters";
import { bankingExt } from "./banking";

/** Order matters only when two extensions claim the same route; the first one wins. */
export const API_EXTENSIONS: readonly ApiExtension[] = [
  mastersExt,
  crmExt,
  deliveryChallansExt,
  requisitionsExt,
  bomsExt,
  jobcardsExt,
  searchExt,
  // round 2
  mrpExt,
  rfqsExt,
  lotsExt,
  // round 3: the QC gate rules run before the round-2 quality-templates handlers
  qcGateExt,
  qualityTemplatesExt,
  // round 3: the committed-schedule guard runs before the round-2 routing handlers
  plannerGuardExt,
  routingExt,
  oeeExt,
  proformaExt,
  ewayBillsExt,
  advancesExt,
  tdsExt,
  // round 6: chart of accounts writes, bank / cash ledgers, payment vouchers, day book (kept out of the pinned round-3 tail)
  bankingExt,
  serviceCallsExt,
  pmExt,
  // round 3
  controlsExt,
  auditLogExt,
  reservationsExt,
  materialRequirementsExt,
  stockTransfersExt,
  stockReportsExt,
  plannerExt,
  financeReportsExt,
  booksExt,
  purchaseFlowExt,
  inwardQcExt,
  apMatchExt,
  stockEntriesExt,
  salesFlowExt,
  workOrdersExt,
  operationEntriesExt,
  productionExt,
  fulfilmentExt,
  dispatchBillingExt,
  projectCostExt,
  approvalQueueExt,
  machinesMasterExt,
  actionCenterExt,
  // round 6
  numberSeriesExt,
  itemMastersExt,
];

export type { ApiExtension } from "./types";
