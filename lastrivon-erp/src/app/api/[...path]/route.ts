import { NextRequest } from "next/server";
import { bad, checkSameOrigin, guard, isRecord, ok, posInt } from "@/lib/api";
import { explodeBom } from "@/lib/bom";
import { createVendorDelivery, createVendorWorkOrder, listVendorRejections, listVendorWorkOrders } from "@/server/api/vendorFlow";
import { authorizeRoute } from "@/server/api/rbac";
import { API_EXTENSIONS } from "@/server/api/ext";
import {
  eInvoiceJson,
  generalLedger,
  gstr1,
  gstr3b,
  purchaseSuggestions,
  pushToTally,
  receivablesAging,
  tallyMasters,
  tallyVouchers,
} from "@/server/api/reports";
import { deleteAttachment, downloadAttachment, listAttachments, uploadAttachments } from "@/server/api/attachments";
import { createAssignment, createDepartmentTasks, listAssignments } from "@/server/api/assignments";
import { createMaster, listResource, updateMaster } from "@/server/api/masters";
import { createParty, updateParty } from "@/server/api/parties";
import { createCrm, crmAction, listCrm, updateCrm } from "@/server/api/crm";
import { createDoc } from "@/server/api/documents";
import { createJobworkTransaction, getJobworkTransaction, listJobworkTransactions, runJobworkTransactionAction } from "@/server/api/jobworkTransactions";
import { runAction, runOperationStatus } from "@/server/api/actions";
import { assignOperationTasks } from "@/server/api/operationTasks";
import {
  createCreditDebitNote,
  createCustomerMaterial,
  createExpense,
  createIssueSlip,
  listNotifications,
  markNotificationsRead,
  searchAll,
  unreadCount,
} from "@/server/api/misc";

type RouteContext = { params: Promise<{ path: string[] }> };

async function readJsonBody(req: NextRequest): Promise<Record<string, unknown>> {
  const raw: unknown = await req.json().catch(() => ({}));
  return isRecord(raw) ? raw : {};
}

export async function GET(req: NextRequest, { params }: RouteContext): Promise<Response> {
  const { path } = await params;
  return guard(async (user) => {
    const denied = authorizeRoute("GET", path, user);
    if (denied) return denied;
    for (const ext of API_EXTENSIONS) {
      const res = await ext.get?.(req, path, user);
      if (res) return res;
    }
    const [a, b, c, d] = path;
    if (a === "reports") {
      if (b === "general-ledger") return generalLedger(req, user);
      if (b === "gstr-1") return gstr1(req, user);
      if (b === "gstr-3b") return gstr3b(req, user);
      if (b === "receivables-aging") return receivablesAging(req, user);
      if (b === "purchase-suggestions") return purchaseSuggestions(user);
      if (b === "tally-masters") return tallyMasters(req, user);
      if (b === "tally-vouchers") return tallyVouchers(req, user);
    }
    if (a === "invoices" && b && c === "e-invoice") {
      const id = posInt(b);
      if (!id) return bad("Invalid invoice id");
      return eInvoiceJson(id, user);
    }
    if (a === "search" && !b) return searchAll(req, user);
    if (a === "jobwork-transactions" && b && !c) {
      const id = posInt(b);
      if (!id) return bad("Invalid jobwork transaction id");
      return getJobworkTransaction(id, user);
    }
    if (a === "notifications") {
      if (b === "unread-count") return unreadCount(user);
      if (!b) return listNotifications(user);
    }
    if (a === "attachments" && b && c) {
      const id = posInt(c);
      if (!id) return bad("Invalid id");
      if (b === "file") return downloadAttachment(user, id, req);
      return listAttachments(user, b, id);
    }
    if (a === "assignments" && !b) return listAssignments(req, user);
    if ((a === "vendor-work-orders" || a === "vendor-portal") && !b) return listVendorWorkOrders(user);
    if (a === "vendor-rejections" && !b) return listVendorRejections(user);
    if (a === "boms" && b && c === "explosion" && !d) {
      const bomId = posInt(b);
      if (!bomId) return bad("Invalid BOM id");
      const qty = Number(req.nextUrl.searchParams.get("qty") ?? "1");
      return ok(await explodeBom(bomId, qty));
    }
    if (a === "jobwork-transactions" && !b) return listJobworkTransactions(user);
    if (a && !b) {
      const crm = await listCrm(a);
      if (crm) return crm;
      const res = await listResource(a, user);
      if (res) return res;
    }
    return bad(`Unknown resource: /${path.join("/")}`, 404);
  });
}

export async function POST(req: NextRequest, { params }: RouteContext): Promise<Response> {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  const { path } = await params;
  const [a, b, c, d, e] = path;
  return guard(async (user) => {
    const denied = authorizeRoute("POST", path, user);
    if (denied) return denied;
    for (const ext of API_EXTENSIONS) {
      const res = await ext.postRaw?.(req, path, user);
      if (res) return res;
    }

    // Multipart attachment upload must not be parsed as JSON
    if (a === "attachments" && b && b !== "file" && c && !d) {
      const refId = posInt(c);
      if (!refId) return bad("Invalid record id");
      return uploadAttachments(req, user, b, refId);
    }
    if (a === "notifications") {
      if (b === "read-all" && !c) return markNotificationsRead(user, null);
      if (b && c === "read") {
        const id = posInt(b);
        if (!id) return bad("Invalid notification id");
        return markNotificationsRead(user, id);
      }
      return bad("Use POST /notifications/read-all or /notifications/:id/read", 400);
    }

    const body = await readJsonBody(req);
    for (const ext of API_EXTENSIONS) {
      const res = await ext.post?.(req, path, body, user);
      if (res) return res;
    }
    if (a === "reports" && b === "tally-sync") return pushToTally(req, body, user);

    // 5-segment operation status/assignment: /jobcards/:id/operations/:opId/:action
    if (a === "jobcards" && b && c === "operations" && d && (e === "status" || e === "assignees")) {
      const jcId = posInt(b);
      const opId = posInt(d);
      if (!jcId || !opId) return bad("Invalid jobcard or operation id");
      return e === "status"
        ? runOperationStatus(jcId, opId, body, user)
        : assignOperationTasks(jcId, opId, body, user);
    }
    if (a === "assignments" && b === "delegate" && !c) return createDepartmentTasks(body, user);
    if (a === "vendor-portal" && b === "deliveries" && !c) return createVendorDelivery(body, user);

    if (a && !b) {
      if (a === "jobwork-transactions") return createJobworkTransaction(body, user);
      if (a === "vendor-work-orders") return createVendorWorkOrder(body, user);
      if (a === "assignments") return createAssignment(body, user);
      if (a === "expenses") return createExpense(body, user);
      if (a === "customer-material") return createCustomerMaterial(body, user);
      if (a === "issue-slips") return createIssueSlip(body, user);
      if (a === "credit-notes") return createCreditDebitNote(body, user);
      if (a === "parties") return createParty(body, user);
      const crmRes = await createCrm(a, body, user);
      if (crmRes) return crmRes;
      const masterRes = await createMaster(a, body, user);
      if (masterRes) return masterRes;
      return createDoc(a, body, user);
    }

    if (a && b && c) {
      const id = posInt(b);
      if (!id) return bad("Invalid record id");
      if (a === "jobwork-transactions" && !d) return runJobworkTransactionAction(id, c, body, user);
      if (!d) {
        const crmRes = await crmAction(a, id, c, body, user);
        if (crmRes) return crmRes;
      }
      return runAction(a, id, c, d, body, user);
    }
    return bad(`Unknown action: /${path.join("/")}`, 404);
  });
}

export async function PUT(req: NextRequest, { params }: RouteContext): Promise<Response> {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  const { path } = await params;
  return guard(async (user) => {
    const denied = authorizeRoute("PUT", path, user);
    if (denied) return denied;
    const body = await readJsonBody(req);
    for (const ext of API_EXTENSIONS) {
      const res = await ext.put?.(req, path, body, user);
      if (res) return res;
    }
    const [a, b] = path;
    if (!a || !b) return bad(`Unknown update: /${path.join("/")}`, 404);
    if (a === "parties") return updateParty(b, body, user);
    const crmRes = await updateCrm(a, b, body, user);
    if (crmRes) return crmRes;
    return updateMaster(a, b, body, user);
  });
}

export async function DELETE(req: NextRequest, { params }: RouteContext): Promise<Response> {
  const originDenied = checkSameOrigin(req);
  if (originDenied) return originDenied;
  const { path } = await params;
  return guard(async (user) => {
    const denied = authorizeRoute("DELETE", path, user);
    if (denied) return denied;
    for (const ext of API_EXTENSIONS) {
      const res = await ext.del?.(req, path, user);
      if (res) return res;
    }
    const [a, b, c] = path;
    if (a === "attachments" && b === "file" && c) {
      const id = posInt(c);
      if (!id) return bad("Invalid attachment id");
      return deleteAttachment(user, id);
    }
    return bad(`Unknown delete: /${path.join("/")}`, 404);
  });
}
