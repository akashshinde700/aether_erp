import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { bad, ok } from "@/lib/api";
import { can } from "@/lib/permissions";
import { salesOrderFulfilment } from "@/lib/fulfilment";
import { dispatchInvoiceDraft } from "./dispatchBilling";

/*
 * Round 3 follow-up (B9a / B9b): the session user reaches the loaders of
 * GET /sales-orders/:id/fulfilment and GET /dispatch/:id/billing, so a row scope applies to both
 * the day sales orders or dispatch challans get one.
 *
 * Neither module is row-scoped today (src/lib/scoping.ts scopes jobcards and the production records
 * that hang off them): every role that may read sales orders sees every order, and every invoices
 * reader sees the billing of every challan. The where-helpers below say exactly that, so both
 * answers are unchanged; a role without read access gets 403 here as well as at the route, which
 * keeps the loaders safe for any other caller. Row scoping, when it comes, is added in the two
 * where-helpers (or in lib/scoping.ts, which they would then call).
 */

/** Sales orders the user may see: all of them for a sales-orders reader, none otherwise. */
export function salesOrderWhereForUser(user: SessionUser): Prisma.SalesOrderWhereInput {
  return can(user.role, "sales-orders", "read") ? {} : { id: -1 };
}

/** Dispatch challans whose billing the user may see: all of them for an invoices reader, none otherwise. */
export function dispatchBillingWhereForUser(user: SessionUser): Prisma.DispatchChallanWhereInput {
  return can(user.role, "invoices", "read") ? {} : { id: -1 };
}

/** GET /sales-orders/:id/fulfilment for `user`: 403 without sales-orders read, 404 when missing or outside the user's rows. */
export async function getSalesOrderFulfilmentFor(id: number, user: SessionUser, db: DbClient = prisma): Promise<Response> {
  if (!can(user.role, "sales-orders", "read")) return bad(`Your role (${user.role}) cannot read sales orders`, 403);
  const visible = await db.salesOrder.findFirst({ where: { AND: [{ id }, salesOrderWhereForUser(user)] }, select: { id: true } });
  if (!visible) return bad("Sales order not found", 404);
  const fulfilment = await salesOrderFulfilment(id, db);
  if (!fulfilment) return bad("Sales order not found", 404);
  return ok(fulfilment);
}

/** GET /dispatch/:id/billing for `user`: 403 without invoices read, 404 when missing or outside the user's rows. */
export async function getDispatchBillingFor(id: number, user: SessionUser, db: DbClient = prisma): Promise<Response> {
  if (!can(user.role, "invoices", "read")) return bad(`Your role (${user.role}) cannot read invoices`, 403);
  const visible = await db.dispatchChallan.findFirst({ where: { AND: [{ id }, dispatchBillingWhereForUser(user)] }, select: { id: true } });
  if (!visible) return bad("Dispatch challan not found", 404);
  const draft = await dispatchInvoiceDraft(id, db);
  if (!draft) return bad("Dispatch challan not found", 404);
  return ok(draft);
}
