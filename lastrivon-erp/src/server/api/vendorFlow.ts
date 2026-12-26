import type { Prisma, VendorDispositionType } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, isRecord, num, ok, optionalDate, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { postMovement } from "@/lib/stock";
import { jobcardAccessError } from "@/lib/scoping";
import { notifyRoles, notifyUsers } from "@/lib/notify";
import { requireWarehouse, r2, r3 } from "./helpers";
import { isJobworkLineComplete } from "@/lib/jobworkQuantities";
import { businessDay } from "@/lib/format";
import { drawJobworkLotsTx, returnJobworkLotsTx } from "./lots";

export const VWO_INCLUDE = {
  party: { select: { id: true, code: true, name: true } },
  jobcard: { select: { id: true, number: true, itemDescription: true, projectEngineerId: true } },
  department: { select: { id: true, name: true, code: true } },
  assignment: { select: { id: true, instructions: true, attachment: { select: { id: true, filename: true } } } },
  po: { select: { id: true, number: true, status: true } },
  parentWorkOrder: { select: { id: true, number: true } },
  lines: { include: { item: { select: { id: true, code: true, name: true } }, warehouse: { select: { id: true, code: true, name: true } }, poLine: { select: { id: true, qty: true, qtyReceived: true } } }, orderBy: { id: "asc" } },
  jobworkChallans: { select: { id: true, number: true, status: true, warehouseId: true, lines: { select: { vendorWorkOrderLineId: true, qtyUsed: true } } }, orderBy: { id: "desc" } },
  deliveries: { include: { lines: true, grn: { select: { id: true, number: true, status: true } } }, orderBy: { id: "desc" } },
  grns: { select: { id: true, number: true, status: true }, orderBy: { id: "desc" } },
} as const;

type VendorWorkOrderRow = Prisma.VendorWorkOrderGetPayload<{ include: typeof VWO_INCLUDE }>;

/** A shallow copy of a row without the named keys (the vendor-safe readers leave internal fields out). */
function withoutKeys<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Omit<T, K> {
  const skip = new Set<PropertyKey>(keys);
  return Object.fromEntries(Object.entries(value).filter(([key]) => !skip.has(key))) as Omit<T, K>;
}

/**
 * What a VENDOR login reads of a vendor work order: the order with its lines, quantities, deliveries,
 * jobwork balances, GRN numbers, its own instructions and the drawing file (attachment id + filename).
 * The internal routing is left out: department, the drawing assignment (its id and instructions) and
 * the jobcard's project engineer, and the stock warehouse of lines and jobwork challans. Internal roles
 * keep the full VWO_INCLUDE row.
 */
export function toVendorWorkOrder(row: VendorWorkOrderRow) {
  return {
    id: row.id,
    number: row.number,
    date: row.date,
    partyId: row.partyId,
    jobcardId: row.jobcardId,
    poId: row.poId,
    parentWorkOrderId: row.parentWorkOrderId,
    status: row.status,
    instructions: row.instructions,
    expectedReturnDate: row.expectedReturnDate,
    drawingRef: row.drawingRef,
    submittedAt: row.submittedAt,
    completedAt: row.completedAt,
    notes: row.notes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    party: row.party,
    jobcard: row.jobcard ? { id: row.jobcard.id, number: row.jobcard.number, itemDescription: row.jobcard.itemDescription } : null,
    assignment: row.assignment ? { attachment: row.assignment.attachment } : null,
    po: row.po,
    parentWorkOrder: row.parentWorkOrder,
    // The source warehouse is company stock routing: the vendor reads quantities, not where they came from.
    lines: row.lines.map((line) => withoutKeys(line, ["warehouse", "warehouseId"])),
    jobworkChallans: row.jobworkChallans.map((challan) => withoutKeys(challan, ["warehouseId"])),
    deliveries: row.deliveries,
    grns: row.grns,
  };
}

export async function requireVendorParty(user: SessionUser, db: DbClient = prisma): Promise<number> {
  if (user.role !== "VENDOR") throw new HttpError("This action is only for a vendor portal user", 403);
  // Never trust the JWT's partyId: re-read both user and party on every call.
  const row = await db.user.findUnique({
    where: { id: user.id },
    select: { role: true, isActive: true, partyId: true, party: { select: { id: true, type: true, isActive: true } } },
  });
  if (!row?.isActive || row.role !== "VENDOR" || !row.partyId || !row.party?.isActive || row.party.type === "CUSTOMER") {
    throw new HttpError("Vendor account is not linked to an active supplier party", 403);
  }
  return row.partyId;
}

export async function vendorWorkOrderWhereForUser(user: SessionUser): Promise<Prisma.VendorWorkOrderWhereInput> {
  if (user.role === "VENDOR") return { partyId: await requireVendorParty(user) };
  if (user.role === "DEPARTMENT_HEAD") return { departmentId: user.departmentId ?? -1 };
  if (user.role === "PROJECT_ENGINEER") {
    return { OR: [{ jobcard: { projectEngineerId: user.id } }, { assignment: { OR: [{ assignedById: user.id }, { assignedToId: user.id }] } }] };
  }
  return {};
}

export async function listVendorWorkOrders(user: SessionUser): Promise<Response> {
  const where = await vendorWorkOrderWhereForUser(user);
  const rows = await prisma.vendorWorkOrder.findMany({ where, include: VWO_INCLUDE, orderBy: { updatedAt: "desc" } });
  return ok(user.role === "VENDOR" ? rows.map(toVendorWorkOrder) : rows);
}

export async function createVendorWorkOrder(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (user.role === "VENDOR") return bad("Vendor users cannot create their own work orders", 403);
  const partyId = posInt(body.partyId);
  if (!partyId) return bad("Select a supplier");
  const rawLines = Array.isArray(body.lines) ? body.lines.filter(isRecord) : [];
  const lines = rawLines.map((line) => ({
    itemId: posInt(line.itemId),
    description: optionalStr(line.description) ?? "",
    drawingNumber: optionalStr(line.drawingNumber),
    partNumber: optionalStr(line.partNumber),
    uom: optionalStr(line.uom) ?? "NOS",
    qtyOrdered: r3(num(line.qtyOrdered ?? line.qty)),
    rate: r2(num(line.rate)),
    gstRate: r2(num(line.gstRate)),
    notes: optionalStr(line.notes),
    poLineId: posInt(line.poLineId),
  }));
  if (!lines.length || lines.some((line) => line.qtyOrdered <= 0 || line.rate < 0 || line.gstRate < 0 || line.gstRate > 100 || (!line.itemId && !line.description))) {
    return bad("Each work-order line needs item or description, positive quantity, nonnegative rate and GST 0–100", 422);
  }

  const created = await prisma.$transaction(async (tx) => {
    const party = await tx.party.findFirst({ where: { id: partyId, isActive: true, type: { in: ["SUPPLIER", "BOTH"] } } });
    if (!party) throw new HttpError("Select an active SUPPLIER or BOTH party", 422);
    const itemIds = lines.map((line) => line.itemId).filter((id): id is number => Boolean(id));
    if (itemIds.length) {
      const items = await tx.item.findMany({ where: { id: { in: itemIds }, isActive: true }, select: { id: true } });
      if (items.length !== new Set(itemIds).size) throw new HttpError("Every selected catalog item must exist and be active", 422);
    }

    let jobcardId = posInt(body.jobcardId);
    if (jobcardId) {
      const jc = await tx.jobcard.findUnique({ where: { id: jobcardId } });
      if (!jc) throw new HttpError("Jobcard not found", 404);
      if (["COMPLETED", "CANCELLED"].includes(jc.status)) throw new HttpError("Reopen the jobcard before linking vendor work", 409);
      const denied = await jobcardAccessError(user, jc, tx);
      if (denied) throw denied;
    }
    const assignmentId = posInt(body.assignmentId);
    let assignmentDepartmentId: number | null = null;
    if (assignmentId) {
      const assignment = await tx.assignment.findUnique({ where: { id: assignmentId }, include: { attachment: true } });
      if (!assignment) throw new HttpError("Drawing assignment not found", 404);
      if (assignment.attachment.refType !== "JOBCARD") throw new HttpError("Vendor work can link only a jobcard drawing assignment", 422);
      if (jobcardId && assignment.attachment.refId !== jobcardId) {
        throw new HttpError("Drawing assignment does not belong to the selected jobcard", 422);
      }
      if (!jobcardId) {
        jobcardId = assignment.attachment.refId;
        const jc = await tx.jobcard.findUnique({ where: { id: jobcardId } });
        if (!jc) throw new HttpError("Jobcard not found", 404);
        if (["COMPLETED", "CANCELLED"].includes(jc.status)) throw new HttpError("Reopen the jobcard before linking vendor work", 409);
        const denied = await jobcardAccessError(user, jc, tx);
        if (denied) throw denied;
      }
      if (user.role === "PROJECT_ENGINEER" && assignment.assignedById !== user.id && assignment.assignedToId !== user.id) {
        throw new HttpError("You can link only your own drawing assignments", 403);
      }
      if (user.role === "DEPARTMENT_HEAD" && assignment.departmentId !== user.departmentId) {
        throw new HttpError("You can link only assignments from your own department", 403);
      }
      assignmentDepartmentId = assignment.departmentId;
    }
    let departmentId = posInt(body.departmentId) ?? assignmentDepartmentId;
    if (user.role === "DEPARTMENT_HEAD") {
      if (!user.departmentId) throw new HttpError("Your account is not linked to a department", 403);
      departmentId = user.departmentId;
    }
    if (!departmentId) throw new HttpError("Choose the responsible department", 422);
    const department = await tx.department.findFirst({ where: { id: departmentId, isActive: true }, select: { id: true } });
    if (!department) throw new HttpError("Choose an active department", 422);

    const poId = posInt(body.poId);
    if (poId) {
      const po = await tx.purchaseOrder.findUnique({ where: { id: poId }, select: { partyId: true, status: true } });
      if (!po || po.partyId !== partyId) throw new HttpError("Purchase order does not belong to this supplier", 422);
      if (["DRAFT", "REJECTED", "CANCELLED"].includes(po.status)) throw new HttpError("Link an approved or receiving purchase order", 409);
    }
    for (const line of lines) {
      if (!line.poLineId) continue;
      if (!poId) throw new HttpError("Select the purchase order before linking PO lines", 422);
      const poLine = await tx.purchaseOrderLine.findUnique({ where: { id: line.poLineId } });
      if (!poLine || poLine.poId !== poId || (line.itemId && poLine.itemId !== line.itemId)) {
        throw new HttpError("A linked PO line does not belong to the selected order/item", 422);
      }
    }

    const number = await nextNumber("VWO", tx);
    const vwo = await tx.vendorWorkOrder.create({
      data: {
        number,
        date: dateOf(body.date),
        partyId,
        jobcardId,
        assignmentId,
        departmentId,
        poId,
        status: "DRAFT",
        instructions: optionalStr(body.instructions),
        expectedReturnDate: optionalDate(body.expectedReturnDate),
        drawingRef: optionalStr(body.drawingRef),
        notes: optionalStr(body.notes),
        lines: { create: lines },
      },
    });
    await audit(user.email, "CREATE", "VendorWorkOrder", vwo.id, tx);
    return vwo;
  });
  await notifyUsers(await vendorUserIds(created.partyId), {
    type: "ASSIGNMENT",
    title: `Vendor work order ${created.number} created`,
    body: "It will appear in your portal when the company issues material/work.",
    link: "/vendor-portal",
  });
  return ok({ id: created.id, number: created.number }, 201);
}

async function vendorUserIds(partyId: number): Promise<number[]> {
  const users = await prisma.user.findMany({ where: { partyId, role: "VENDOR", isActive: true }, select: { id: true } });
  return users.map((user) => user.id);
}

type VendorJobworkQuantity = { vendorWorkOrderLineId: number | null; qtyUsed: Prisma.Decimal };

function usedByWorkOrderLine(challans: { lines: VendorJobworkQuantity[] }[]): Map<number, number> {
  const used = new Map<number, number>();
  for (const challan of challans) for (const line of challan.lines) {
    if (!line.vendorWorkOrderLineId) continue;
    used.set(line.vendorWorkOrderLineId, r3((used.get(line.vendorWorkOrderLineId) ?? 0) + Number(line.qtyUsed)));
  }
  return used;
}

export async function issueVendorWorkOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (user.role === "VENDOR") return bad("Vendor users cannot issue company stock", 403);
  const rawLines = Array.isArray(body.lines) ? body.lines.filter(isRecord) : [];
  const requested = rawLines.map((line) => ({
    lineId: posInt(line.workOrderLineId ?? line.lineId),
    qty: r3(num(line.qty)),
    // Serial-tracked items: the serial numbers leaving for the vendor (lots move only named units).
    serialIds: Array.isArray(line.serialIds) ? line.serialIds.map(posInt).filter((serialId): serialId is number => Boolean(serialId)) : [],
  }));
  if (!requested.length || requested.some((line) => !line.lineId || line.qty <= 0)) return bad("Add at least one valid issue line", 422);
  if (new Set(requested.map((line) => line.lineId)).size !== requested.length) return bad("Combine duplicate work-order lines before issuing", 422);

  const result = await prisma.$transaction(async (tx) => {
    const vwo = await tx.vendorWorkOrder.findUnique({ where: { id }, include: { lines: true } });
    if (!vwo) throw new HttpError("Vendor work order not found", 404);
    const where = await vendorWorkOrderWhereForUser(user);
    const allowed = await tx.vendorWorkOrder.count({ where: { id, ...where } });
    if (!allowed) throw new HttpError("This work order is outside your department/project scope", 403);
    if (!["DRAFT", "ISSUED", "IN_PROGRESS"].includes(vwo.status)) throw new HttpError(`Cannot issue a ${vwo.status} work order`, 409);
    const warehouseId = posInt(body.warehouseId);
    // No source picked: lines already fixed (by an earlier partial issue) to one warehouse issue from it;
    // otherwise WH-MAIN, as before.
    const fixedIds = [...new Set(requested.map((request) => vwo.lines.find((row) => row.id === request.lineId)?.warehouseId).filter((fixed): fixed is number => Boolean(fixed)))];
    const warehouse = warehouseId
      ? await tx.warehouse.findFirst({ where: { id: warehouseId, isActive: true } })
      : fixedIds.length === 1
        ? await tx.warehouse.findFirst({ where: { id: fixedIds[0], isActive: true } })
        : await requireWarehouse("WH-MAIN", tx);
    if (!warehouse) throw new HttpError("Select an active source warehouse", 422);

    for (const request of requested) {
      const line = vwo.lines.find((row) => row.id === request.lineId);
      if (!line) throw new HttpError("Issue line does not belong to this work order", 422);
      if (!line.itemId) throw new HttpError(`Line ${line.id} needs a catalog item before stock can be issued`, 422);
      if (line.warehouseId && line.warehouseId !== warehouse.id) {
        const fixed = await tx.warehouse.findUnique({ where: { id: line.warehouseId }, select: { code: true } });
        throw new HttpError(`Line ${line.id} is fixed to warehouse ${fixed?.code ?? `#${line.warehouseId}`}: pick it as the source warehouse`, 422);
      }
      const remaining = r3(Number(line.qtyOrdered) - Number(line.qtySent));
      if (request.qty > remaining + 0.0005) throw new HttpError(`Issue exceeds remaining quantity ${remaining} on line ${line.id}`, 422);
    }

    const jwNumber = await nextNumber("JW", tx);
    const jobwork = await tx.jobworkChallan.create({
      data: {
        number: jwNumber,
        date: dateOf(body.date),
        partyId: vwo.partyId,
        warehouseId: warehouse.id,
        vendorWorkOrderId: vwo.id,
        status: "ISSUED",
        expectedReturnDate: vwo.expectedReturnDate,
        drawingRef: vwo.drawingRef,
        notes: optionalStr(body.notes) ?? vwo.instructions,
        lines: {
          create: requested.map((request) => {
            const line = vwo.lines.find((row) => row.id === request.lineId)!;
            return { itemId: line.itemId!, qtySent: request.qty, rate: line.rate, vendorWorkOrderLineId: line.id };
          }),
        },
      },
    });
    for (const request of requested) {
      const line = vwo.lines.find((row) => row.id === request.lineId)!;
      // Optimistic quantity claim: a concurrent issue cannot reuse the same
      // remaining balance and post the same stock-out twice.
      const claim = await tx.vendorWorkOrderLine.updateMany({
        where: { id: line.id, qtySent: line.qtySent },
        data: { qtySent: { increment: request.qty }, warehouseId: warehouse.id },
      });
      if (claim.count !== 1) throw new HttpError(`Work-order line ${line.id} changed before issue; refresh and retry`, 409);
      // Lot-tracked items: the lots leave with the material (FEFO from released lots, the rest only
      // from stock outside lots), before the ledger row so the lots never run ahead of it.
      await drawJobworkLotsTx(tx, {
        itemId: line.itemId!, warehouseId: warehouse.id, date: dateOf(body.date), qty: request.qty,
        challanId: jobwork.id, challanNo: jwNumber, partyId: vwo.partyId, serialIds: request.serialIds,
        remarks: `Vendor work order ${vwo.number}`, tag: requested.length > 1 ? `Line ${line.id}: ` : "",
      }, user);
      await postMovement({ itemId: line.itemId!, warehouseId: warehouse.id, date: dateOf(body.date), refType: "JOBWORK_OUT", refId: jobwork.id, refNo: jwNumber, qtyOut: request.qty, notes: `Vendor work order ${vwo.number}` }, tx);
    }
    const deliveryNumber = await nextNumber("VDC", tx);
    const delivery = await tx.vendorDeliveryChallan.create({
      data: {
        number: deliveryNumber,
        date: dateOf(body.date),
        workOrderId: vwo.id,
        partyId: vwo.partyId,
        jobworkChallanId: jobwork.id,
        direction: "TO_VENDOR",
        status: "SENT",
        vehicleNo: optionalStr(body.vehicleNo),
        notes: optionalStr(body.notes),
        lines: {
          create: requested.map((request) => {
            const line = vwo.lines.find((row) => row.id === request.lineId)!;
            return { workOrderLineId: line.id, itemId: line.itemId, qty: request.qty, notes: optionalStr(body.notes) };
          }),
        },
      },
    });
    // Only the first issue moves a draft to ISSUED; a later issue keeps an order the vendor has
    // already started (IN_PROGRESS) where it is.
    await tx.vendorWorkOrder.updateMany({ where: { id: vwo.id, status: "DRAFT" }, data: { status: "ISSUED" } });
    await audit(user.email, "ISSUE", "VendorWorkOrder", vwo.id, tx);
    return { jobworkId: jobwork.id, deliveryId: delivery.id };
  });
  await notifyUsers(await vendorUserIds((await prisma.vendorWorkOrder.findUnique({ where: { id }, select: { partyId: true } }))?.partyId ?? -1), {
    type: "ASSIGNMENT", title: `Material/work issued for VWO #${id}`, body: "Open Vendor Portal to see the outgoing delivery challan.", link: "/vendor-portal",
  });
  return ok({ id, ...result });
}

export async function createVendorDelivery(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const partyId = await requireVendorParty(user);
  const workOrderId = posInt(body.workOrderId);
  if (!workOrderId) return bad("Select a vendor work order");
  const rawLines = Array.isArray(body.lines) ? body.lines.filter(isRecord) : [];
  const requested = rawLines.map((line) => ({ lineId: posInt(line.workOrderLineId ?? line.lineId), qty: r3(num(line.qty)), notes: optionalStr(line.notes) }));
  if (!requested.length || requested.some((line) => !line.lineId || line.qty <= 0)) return bad("Add at least one valid return-delivery line", 422);
  if (new Set(requested.map((line) => line.lineId)).size !== requested.length) return bad("Combine duplicate work-order lines before delivery", 422);

  const result = await prisma.$transaction(async (tx) => {
    const scopedParty = await requireVendorParty(user, tx);
    const vwo = await tx.vendorWorkOrder.findUnique({
      where: { id: workOrderId },
      include: {
        lines: true,
        deliveries: { where: { direction: "FROM_VENDOR", status: { not: "CANCELLED" } }, include: { lines: true } },
        jobworkChallans: { select: { lines: { select: { vendorWorkOrderLineId: true, qtyUsed: true } } } },
      },
    });
    if (!vwo || vwo.partyId !== scopedParty || vwo.partyId !== partyId) throw new HttpError("Vendor work order not found in your party scope", 404);
    if (!["ISSUED", "IN_PROGRESS"].includes(vwo.status)) throw new HttpError(`Cannot submit delivery for a ${vwo.status} work order`, 409);
    // Claim the order version before using its delivery balances. A concurrent
    // delivery/issue/submit changes this timestamp/status and cannot reuse the
    // same remaining quantity to create a second GRN.
    const claim = await tx.vendorWorkOrder.updateMany({
      where: { id: workOrderId, partyId: scopedParty, status: vwo.status, updatedAt: vwo.updatedAt },
      data: { status: "IN_PROGRESS", updatedAt: new Date(Math.max(Date.now(), vwo.updatedAt.getTime() + 1)) },
    });
    if (claim.count !== 1) throw new HttpError("Work order changed before delivery; refresh and retry", 409);
    const already = new Map<number, number>();
    for (const delivery of vwo.deliveries) for (const line of delivery.lines) {
      already.set(line.workOrderLineId, r3((already.get(line.workOrderLineId) ?? 0) + Number(line.qty)));
    }
    const used = usedByWorkOrderLine(vwo.jobworkChallans);
    for (const request of requested) {
      const line = vwo.lines.find((row) => row.id === request.lineId);
      if (!line) throw new HttpError("Delivery line does not belong to this work order", 422);
      if (!line.itemId) throw new HttpError(`Line ${line.id} needs a catalog item before GRN`, 422);
      const remaining = r3(Number(line.qtySent) - (used.get(line.id) ?? 0) - (already.get(line.id) ?? 0));
      if (request.qty > remaining + 0.0005) throw new HttpError(`Delivery exceeds returnable balance ${remaining} on line ${line.id} (sent − used − delivered)`, 422);
    }

    const deliveryNumber = await nextNumber("VDC", tx);
    // Only a VENDOR reaches this path. The supplier must not choose the delivery
    // challan / auto-GRN posting date (backdating into a closed or filed GST
    // period); the company's business day is used and body.date is ignored.
    const date = businessDay();
    const delivery = await tx.vendorDeliveryChallan.create({
      data: {
        number: deliveryNumber,
        date,
        workOrderId,
        partyId: scopedParty,
        direction: "FROM_VENDOR",
        status: "SUBMITTED",
        vehicleNo: optionalStr(body.vehicleNo),
        notes: optionalStr(body.notes),
        submittedAt: new Date(),
        lines: { create: requested.map((request) => {
          const line = vwo.lines.find((row) => row.id === request.lineId)!;
          return { workOrderLineId: line.id, itemId: line.itemId, qty: request.qty, notes: request.notes };
        }) },
      },
      include: { lines: true },
    });
    const grnNumber = await nextNumber("GRN", tx);
    const grn = await tx.gRN.create({
      data: {
        number: grnNumber,
        date,
        poId: vwo.poId,
        partyId: scopedParty,
        vendorWorkOrderId: vwo.id,
        vendorDeliveryChallanId: delivery.id,
        status: "PENDING",
        vehicleNo: optionalStr(body.vehicleNo),
        notes: `Auto-created from vendor delivery ${deliveryNumber}`,
        lines: { create: delivery.lines.map((deliveryLine) => {
          const line = vwo.lines.find((row) => row.id === deliveryLine.workOrderLineId)!;
          return {
            itemId: line.itemId!,
            qty: Number(deliveryLine.qty),
            rate: Number(line.rate),
            poLineId: line.poLineId,
            vendorWorkOrderLineId: line.id,
            vendorDeliveryLineId: deliveryLine.id,
            notes: deliveryLine.notes,
          };
        }) },
      },
    });
    await audit(user.email, "SUBMIT_DELIVERY", "VendorDeliveryChallan", delivery.id, tx);
    return { deliveryId: delivery.id, grnId: grn.id, grnNumber };
  });
  await notifyRoles(["ADMIN", "MANAGER", "STAFF"], {
    type: "APPROVAL",
    title: `Vendor delivery ${result.grnNumber} awaits GRN/QC`,
    body: "Accepted quantity alone will enter available stock; rejected quantity needs disposition.",
    link: `/grn/${result.grnId}`,
  });
  return ok({ workOrderId, ...result }, 201);
}

export async function submitVendorWorkOrder(id: number, user: SessionUser): Promise<Response> {
  const partyId = await requireVendorParty(user);
  const claim = await prisma.vendorWorkOrder.updateMany({
    where: { id, partyId, status: { in: ["ISSUED", "IN_PROGRESS"] }, deliveries: { some: { direction: "FROM_VENDOR", status: { not: "CANCELLED" } } } },
    data: { status: "SUBMITTED", submittedAt: new Date() },
  });
  if (claim.count !== 1) return bad("Work order is not in your party scope or has no return delivery / is already submitted", 409);
  await audit(user.email, "SUBMIT", "VendorWorkOrder", id);
  return ok({ id, status: "SUBMITTED" });
}

export const VENDOR_REJECTION_INCLUDE = {
  item: { select: { id: true, code: true, name: true } },
  party: { select: { id: true, code: true, name: true } },
  warehouse: { select: { id: true, code: true, name: true } },
  grnLine: { include: { grn: { select: { id: true, number: true, status: true } } } },
  workOrderLine: { include: { workOrder: { select: { id: true, number: true, departmentId: true, jobcard: { select: { projectEngineerId: true } }, assignment: { select: { assignedById: true, assignedToId: true } } } } } },
  dispositions: { include: { deliveryChallan: { select: { id: true, number: true } }, reworkWorkOrder: { select: { id: true, number: true, status: true } } }, orderBy: { createdAt: "desc" } },
} as const;

type VendorRejectionRow = Prisma.VendorRejectionGetPayload<{ include: typeof VENDOR_REJECTION_INCLUDE }>;

/**
 * What a VENDOR login reads of a rejection on its delivery: the rejection, item, quantities, reason,
 * the company's dispositions, its work-order line and the GRN number. Left out: the GRN line's internal
 * receipt fields, the work order's routing (department, project engineer, assignment users), the
 * stock warehouse of the rejection and of its work-order line, and the user behind each disposition.
 */
export function toVendorRejection(row: VendorRejectionRow) {
  const { workOrder, ...workOrderLine } = row.workOrderLine;
  return {
    id: row.id,
    number: row.number,
    grnLineId: row.grnLineId,
    workOrderLineId: row.workOrderLineId,
    itemId: row.itemId,
    partyId: row.partyId,
    qty: row.qty,
    qtyResolved: row.qtyResolved,
    status: row.status,
    reason: row.reason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    item: row.item,
    party: row.party,
    grnLine: { grn: row.grnLine.grn },
    workOrderLine: { ...withoutKeys(workOrderLine, ["warehouseId"]), workOrder: { id: workOrder.id, number: workOrder.number } },
    // Who disposed the piece is an internal user id: the vendor sees what was decided, not by whom.
    dispositions: row.dispositions.map((d) => withoutKeys(d, ["createdById"])),
  };
}

/** A rejection row as the rejection pages render it (an internal row is one too, with more fields, e.g. the warehouse). */
export type VendorRejectionView = ReturnType<typeof toVendorRejection> & { warehouse?: { code: string } | null };

export async function vendorRejectionWhereForUser(user: SessionUser): Promise<Prisma.VendorRejectionWhereInput> {
  if (user.role === "VENDOR") return { partyId: await requireVendorParty(user) };
  if (user.role === "DEPARTMENT_HEAD") return { workOrderLine: { workOrder: { departmentId: user.departmentId ?? -1 } } };
  if (user.role === "PROJECT_ENGINEER") return { workOrderLine: { workOrder: { OR: [{ jobcard: { projectEngineerId: user.id } }, { assignment: { OR: [{ assignedById: user.id }, { assignedToId: user.id }] } }] } } };
  return {};
}

export async function listVendorRejections(user: SessionUser): Promise<Response> {
  const where = await vendorRejectionWhereForUser(user);
  const rows = await prisma.vendorRejection.findMany({ where, include: VENDOR_REJECTION_INCLUDE, orderBy: { createdAt: "desc" } });
  return ok(user.role === "VENDOR" ? rows.map(toVendorRejection) : rows);
}

/**
 * The work order and every order of its rework chain (the root reached through parentWorkOrderId,
 * then all its descendants): material issued on one of them may come back on another.
 */
export async function vendorWorkOrderFamilyIds(db: DbClient, workOrderId: number): Promise<number[]> {
  let root = workOrderId;
  const climbed = new Set<number>([root]);
  for (;;) {
    const row = await db.vendorWorkOrder.findUnique({ where: { id: root }, select: { parentWorkOrderId: true } });
    if (!row?.parentWorkOrderId || climbed.has(row.parentWorkOrderId)) break;
    root = row.parentWorkOrderId;
    climbed.add(root);
  }
  const family = new Set<number>([root]);
  let frontier = [root];
  while (frontier.length) {
    const children = await db.vendorWorkOrder.findMany({ where: { parentWorkOrderId: { in: frontier } }, select: { id: true } });
    frontier = children.map((c) => c.id).filter((id) => !family.has(id));
    for (const id of frontier) family.add(id);
  }
  return [...family];
}

export async function refreshVendorWorkOrderStatus(tx: DbClient, workOrderId: number): Promise<void> {
  const vwo = await tx.vendorWorkOrder.findUnique({
    where: { id: workOrderId },
    include: {
      lines: true,
      jobworkChallans: { select: { lines: { select: { vendorWorkOrderLineId: true, qtyUsed: true } } } },
    },
  });
  const openRejections = await tx.vendorRejection.count({ where: { workOrderLine: { workOrderId }, status: { not: "RESOLVED" } } });
  if (!vwo || vwo.status === "CANCELLED") return;
  const used = usedByWorkOrderLine(vwo.jobworkChallans);
  const complete = vwo.lines.length > 0 && openRejections === 0 && vwo.lines.every((line) =>
    Number(line.qtyReceived) + Number(line.qtyRejected) + (used.get(line.id) ?? 0) >= Number(line.qtyOrdered) - 0.0005,
  );
  if (complete) {
    await tx.vendorWorkOrder.update({ where: { id: workOrderId }, data: { status: "COMPLETED", completedAt: new Date() } });
  } else if (vwo.status === "COMPLETED") {
    await tx.vendorWorkOrder.update({ where: { id: workOrderId }, data: { status: "IN_PROGRESS", completedAt: null } });
  }
}

export async function disposeVendorRejection(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (user.role === "VENDOR") return bad("Vendor users can view rejections but cannot choose internal disposition", 403);
  const type = String(body.type ?? "") as VendorDispositionType;
  if (!["REWORK", "RETURN", "SCRAP"].includes(type)) return bad("Disposition must be REWORK, RETURN or SCRAP", 422);
  const qty = r3(num(body.qty));
  const reason = optionalStr(body.reason);
  if (qty <= 0 || !reason) return bad("Positive disposition quantity and reason are required", 422);

  const result = await prisma.$transaction(async (tx) => {
    const rejection = await tx.vendorRejection.findUnique({
      where: { id },
      include: { workOrderLine: { include: { workOrder: true } }, grnLine: { include: { grn: true } } },
    });
    if (!rejection) throw new HttpError("Vendor rejection not found", 404);
    const where = await vendorWorkOrderWhereForUser(user);
    const allowed = await tx.vendorWorkOrder.count({ where: { id: rejection.workOrderLine.workOrderId, ...where } });
    if (!allowed) throw new HttpError("This rejection is outside your department/project scope", 403);
    const remaining = r3(Number(rejection.qty) - Number(rejection.qtyResolved));
    if (qty > remaining + 0.0005) throw new HttpError(`Disposition exceeds unresolved quantity ${remaining}`, 422);
    const line = rejection.workOrderLine;
    const vwo = line.workOrder;
    const resolved = r3(Number(rejection.qtyResolved) + qty);
    const reservation = await tx.vendorRejection.updateMany({
      where: { id, qtyResolved: rejection.qtyResolved, status: rejection.status },
      data: {
        qtyResolved: resolved,
        status: resolved >= Number(rejection.qty) - 0.0005 ? "RESOLVED" : "PARTIAL",
      },
    });
    if (reservation.count !== 1) throw new HttpError("Rejection changed before disposition; refresh and retry", 409);
    let deliveryId: number | null = null;
    let reworkWorkOrderId: number | null = null;
    let reworkWorkOrderNumber: string | null = null;

    if (type === "REWORK") {
      // The rejected pieces themselves go back to the vendor for rework. They never
      // entered available stock, so the rework order is born already "sent" for the
      // rejected quantity: a TO_VENDOR challan without any JOBWORK_OUT movement. It
      // cannot be issued again (remaining = ordered − sent = 0), which previously
      // forced a second stock-out of good material.
      if (!line.itemId) throw new HttpError("The rejected work-order line has no catalog item to rework", 422);
      const warehouseId = line.warehouseId ?? rejection.warehouseId;
      if (!warehouseId) throw new HttpError("The rejected work-order line has no return warehouse", 409);
      const date = dateOf(body.date);
      const number = await nextNumber("VWO", tx);
      const rework = await tx.vendorWorkOrder.create({
        data: {
          number,
          date,
          partyId: vwo.partyId,
          jobcardId: vwo.jobcardId,
          assignmentId: vwo.assignmentId,
          departmentId: vwo.departmentId,
          poId: vwo.poId,
          parentWorkOrderId: vwo.id,
          status: "ISSUED",
          instructions: `Rework rejection ${rejection.number}: ${reason}`,
          expectedReturnDate: vwo.expectedReturnDate,
          drawingRef: line.drawingNumber ?? vwo.drawingRef,
          lines: { create: { itemId: line.itemId, description: line.description, drawingNumber: line.drawingNumber, partNumber: line.partNumber, uom: line.uom, qtyOrdered: qty, qtySent: qty, warehouseId, rate: line.rate, gstRate: line.gstRate, poLineId: line.poLineId, notes: `Rework of ${rejection.number}` } },
        },
        include: { lines: true },
      });
      const reworkLine = rework.lines[0];
      // Jobwork tracking row so the vendor's return GRN can be reconciled against it.
      const jwNumber = await nextNumber("JW", tx);
      const jobwork = await tx.jobworkChallan.create({
        data: {
          number: jwNumber,
          date,
          partyId: vwo.partyId,
          warehouseId,
          vendorWorkOrderId: rework.id,
          status: "ISSUED",
          expectedReturnDate: vwo.expectedReturnDate,
          drawingRef: rework.drawingRef,
          notes: `Rejected pieces of ${rejection.number} sent back for rework (no stock issued)`,
          lines: { create: { itemId: line.itemId, qtySent: qty, rate: line.rate, vendorWorkOrderLineId: reworkLine.id } },
        },
      });
      const deliveryNumber = await nextNumber("VDC", tx);
      const delivery = await tx.vendorDeliveryChallan.create({
        data: {
          number: deliveryNumber,
          date,
          workOrderId: rework.id,
          partyId: vwo.partyId,
          jobworkChallanId: jobwork.id,
          direction: "TO_VENDOR",
          status: "SENT",
          notes: `Rejected material sent for rework ${rejection.number}: ${reason}`,
          lines: { create: { workOrderLineId: reworkLine.id, itemId: line.itemId, qty, notes: reason } },
        },
      });
      deliveryId = delivery.id;
      reworkWorkOrderId = rework.id;
      reworkWorkOrderNumber = rework.number;
    } else if (type === "RETURN") {
      const number = await nextNumber("VDC", tx);
      const delivery = await tx.vendorDeliveryChallan.create({
        data: {
          number,
          date: dateOf(body.date),
          workOrderId: vwo.id,
          partyId: vwo.partyId,
          direction: "TO_VENDOR",
          status: "SENT",
          notes: `Rejected material return ${rejection.number}: ${reason}`,
          lines: { create: { workOrderLineId: line.id, itemId: line.itemId, qty, notes: reason } },
        },
      });
      deliveryId = delivery.id;
      // No stock-out: rejected quantity never entered available stock.
      await tx.vendorWorkOrderLine.update({ where: { id: line.id }, data: { qtyReturned: { increment: qty } } });
      let returnedLeft = qty;
      const jobworkLines = await tx.jobworkLine.findMany({ where: { vendorWorkOrderLineId: line.id }, orderBy: { id: "asc" } });
      for (const jobworkLine of jobworkLines) {
        if (returnedLeft <= 0.0005) break;
        const capacity = Math.max(0, Number(jobworkLine.qtyRejected) - Number(jobworkLine.qtyReturned));
        const allocated = Math.min(returnedLeft, capacity);
        if (allocated <= 0) continue;
        await tx.jobworkLine.update({ where: { id: jobworkLine.id }, data: { qtyReturned: { increment: allocated }, rejectLocation: "VENDOR_QC_QUARANTINE" } });
        returnedLeft = r3(returnedLeft - allocated);
      }
      if (returnedLeft > 0.0005) throw new HttpError("Rejected return exceeds the linked jobwork rejected balance", 422);
    }

    const disposition = await tx.vendorRejectionDisposition.create({
      data: { rejectionId: id, type, qty, reason, deliveryChallanId: deliveryId, reworkWorkOrderId, createdById: user.id },
    });
    await refreshVendorWorkOrderStatus(tx, vwo.id);
    await audit(user.email, `DISPOSE_${type}`, "VendorRejection", id, tx);
    return { dispositionId: disposition.id, deliveryId, reworkWorkOrderId, reworkWorkOrderNumber };
  });
  return ok({ id, ...result });
}

/** Called inside the existing GRN acceptance transaction after stock posting. */
export async function applyVendorGrnLineAcceptance(
  tx: DbClient,
  grnId: number,
  line: { id: number; vendorWorkOrderLineId: number | null; vendorDeliveryLineId: number | null; itemId: number; qty: Prisma.Decimal },
  accepted: number,
  rejected: number,
  reason: string | null,
  userEmail: string,
  userId: number | null = null,
): Promise<void> {
  if (!line.vendorWorkOrderLineId) return;
  if (rejected > 0 && !reason) throw new HttpError("A rejection reason is required for every rejected vendor GRN line", 422);
  const grn = await tx.gRN.findUnique({ where: { id: grnId }, select: { number: true, date: true, partyId: true, vendorWorkOrderId: true } });
  if (!grn?.vendorWorkOrderId) throw new HttpError("Linked vendor work order is missing", 409);
  const vwoLine = await tx.vendorWorkOrderLine.findUnique({ where: { id: line.vendorWorkOrderLineId }, include: { workOrder: true } });
  if (!vwoLine || vwoLine.workOrderId !== grn.vendorWorkOrderId || vwoLine.workOrder.partyId !== grn.partyId || vwoLine.itemId !== line.itemId) {
    throw new HttpError("GRN line does not match its vendor work-order line/party", 409);
  }
  if (line.vendorDeliveryLineId) {
    const deliveryLine = await tx.vendorDeliveryLine.findUnique({ where: { id: line.vendorDeliveryLineId }, include: { delivery: true } });
    if (!deliveryLine || deliveryLine.workOrderLineId !== line.vendorWorkOrderLineId || deliveryLine.delivery.workOrderId !== grn.vendorWorkOrderId || Number(deliveryLine.qty) !== Number(line.qty)) {
      throw new HttpError("GRN line does not match its vendor delivery line", 409);
    }
    await tx.vendorDeliveryLine.update({ where: { id: deliveryLine.id }, data: { qtyAccepted: accepted, qtyRejected: rejected } });
  }
  await tx.vendorWorkOrderLine.update({
    where: { id: vwoLine.id },
    data: { qtyReceived: { increment: accepted }, qtyRejected: { increment: rejected } },
  });

  // Update existing jobwork quantities without posting stock a second time.
  const jobworkLines = await tx.jobworkLine.findMany({ where: { vendorWorkOrderLineId: vwoLine.id }, orderBy: { id: "asc" } });
  let goodLeft = accepted;
  let rejectedLeft = rejected;
  for (const jwLine of jobworkLines) {
    const capacity = Math.max(0, Number(jwLine.qtySent) - Number(jwLine.qtyUsed) - Number(jwLine.qtyReceived) - Number(jwLine.qtyRejected));
    const good = Math.min(goodLeft, capacity);
    const badQty = Math.min(rejectedLeft, Math.max(0, capacity - good));
    if (good > 0 || badQty > 0) {
      await tx.jobworkLine.update({ where: { id: jwLine.id }, data: { qtyReceived: { increment: good }, qtyRejected: { increment: badQty }, rejectLocation: badQty > 0 ? "VENDOR_QC_QUARANTINE" : jwLine.rejectLocation } });
      goodLeft = r3(goodLeft - good);
      rejectedLeft = r3(rejectedLeft - badQty);
    }
  }
  if (goodLeft > 0.0005 || rejectedLeft > 0.0005) throw new HttpError("GRN quantity exceeds the linked jobwork issue quantity", 422);

  // The accepted quantity (posted into vwoLine.warehouseId by the caller) goes back into the lots it
  // left from. Rejected pieces stay out of stock and out of lots; a rework order's return refills
  // the lots of the original issue, so the pool is the whole work-order family.
  if (accepted > 0 && vwoLine.warehouseId) {
    const family = await vendorWorkOrderFamilyIds(tx, vwoLine.workOrderId);
    const [challans, grns] = await Promise.all([
      tx.jobworkChallan.findMany({ where: { vendorWorkOrderId: { in: family } }, select: { id: true } }),
      tx.gRN.findMany({ where: { vendorWorkOrderId: { in: family } }, select: { id: true } }),
    ]);
    await returnJobworkLotsTx(tx, {
      itemId: line.itemId, warehouseId: vwoLine.warehouseId, date: dateOf(grn.date), qty: accepted,
      drawRefIds: challans.map((c) => c.id), returnRefType: "JOBWORK_RETURN",
      returnRefIds: [...new Set([...grns.map((g) => g.id), grnId])], refId: grnId, refNo: grn.number,
      remarks: `Back from vendor work order ${vwoLine.workOrder.number}`,
    }, { id: userId, email: userEmail });
  }

  if (rejected > 0) {
    const number = await nextNumber("VREJ", tx);
    await tx.vendorRejection.create({
      data: {
        number,
        grnLineId: line.id,
        workOrderLineId: vwoLine.id,
        itemId: line.itemId,
        partyId: grn.partyId,
        warehouseId: vwoLine.warehouseId,
        qty: rejected,
        reason: reason!,
      },
    });
  }
  if (line.vendorDeliveryLineId) {
    const deliveryLine = await tx.vendorDeliveryLine.findUniqueOrThrow({ where: { id: line.vendorDeliveryLineId }, select: { deliveryId: true } });
    await tx.vendorDeliveryChallan.update({ where: { id: deliveryLine.deliveryId }, data: { status: "RECEIVED", receivedAt: new Date() } });
  }
  const affectedJobworks = await tx.jobworkChallan.findMany({ where: { vendorWorkOrderId: grn.vendorWorkOrderId }, include: { lines: true } });
  for (const jw of affectedJobworks) {
    const complete = jw.lines.length > 0 && jw.lines.every((row) => isJobworkLineComplete(row));
    await tx.jobworkChallan.update({ where: { id: jw.id }, data: { status: complete ? "RECEIVED" : "PARTIAL_RECEIVED", returnNotifiedAt: complete ? null : new Date() } });
  }
  await refreshVendorWorkOrderStatus(tx, grn.vendorWorkOrderId);
  await audit(userEmail, "VENDOR_GRN_LINE", "GrnLine", line.id, tx);
}
