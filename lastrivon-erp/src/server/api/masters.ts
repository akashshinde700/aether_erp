import type { ItemType, Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isAdmin } from "@/lib/auth";
import { audit, bad, HttpError, num, ok, optionalStr, posInt } from "@/lib/api";
import { notifyUsers } from "@/lib/notify";
import { customerMaterialWhereForUser, hsnApproverGate, hsnApproverIds, issueSlipWhereForUser, jobcardWhereForUser, productionBatchWhereForUser } from "@/lib/scoping";
import {
  createUserSchema,
  hsnCodeSchema,
  itemTypeSchema,
  parseBody,
  parseBool,
  updateUserSchema,
} from "@/lib/validation";
import { r2, r3, stringFields } from "./helpers";
import { OPERATION_TASK_INCLUDE } from "./operationTasks";
import { qualityWhereForUser } from "./qualitySource";
import { effectiveInvoiceStatus } from "@/lib/invoice";
import { updateCompanyAudited } from "./masterAudit";
import { parseCompanyProfile } from "./companyProfile";
import { createMachine, updateMachine } from "./machinesMaster";
import { createCategory, createUom, listCategories, listUoms, updateCategory, updateUom } from "./itemMasters";

export async function listResource(resource: string, user: SessionUser): Promise<Response | null> {
  switch (resource) {
    case "parties":
      return ok(await prisma.party.findMany({ orderBy: { name: "asc" } }));
    case "items":
      return ok(await prisma.item.findMany({ orderBy: { code: "asc" }, include: { uom: true, category: true } }));
    case "warehouses":
      return ok(await prisma.warehouse.findMany({ orderBy: { code: "asc" } }));
    case "accounts":
      return ok(await prisma.account.findMany({ orderBy: { code: "asc" } }));
    case "users":
      return ok(
        await prisma.user.findMany({
          where: user.role === "DEPARTMENT_HEAD" ? { departmentId: user.departmentId ?? -1 } : undefined,
          orderBy: { id: "asc" },
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
            isActive: true,
            canApproveHsn: true,
            departmentId: true,
            partyId: true,
            department: { select: { id: true, name: true } },
            party: { select: { id: true, name: true, code: true } },
          },
        }),
      );
    case "departments":
      return ok(
        await prisma.department.findMany({
          orderBy: { id: "asc" },
          include: { headUser: { select: { id: true, name: true, email: true } } },
        }),
      );
    case "company":
      return ok(await prisma.company.findFirst());
    case "numbering":
      return ok(await prisma.numberSequence.findMany({ orderBy: { key: "asc" } }));
    case "quotations":
      return ok(await prisma.quotation.findMany({ orderBy: { id: "desc" }, include: { party: true } }));
    case "sales-orders":
      return ok(await prisma.salesOrder.findMany({ orderBy: { id: "desc" }, include: { party: true } }));
    case "invoices": {
      const rows = await prisma.salesInvoice.findMany({ orderBy: { id: "desc" }, include: { party: true } });
      return ok(rows.map((row) => ({ ...row, status: effectiveInvoiceStatus(row) })));
    }
    case "dispatch":
      return ok(await prisma.dispatchChallan.findMany({ orderBy: { id: "desc" }, include: { party: true } }));
    case "sales-returns":
      return ok(await prisma.salesReturn.findMany({ orderBy: { id: "desc" }, include: { party: true, invoice: true } }));
    case "purchase-orders":
      return ok(await prisma.purchaseOrder.findMany({ orderBy: { id: "desc" }, include: { party: true } }));
    case "grn":
      return ok(await prisma.gRN.findMany({ orderBy: { id: "desc" }, include: { party: true, po: true } }));
    case "purchase-returns":
      return ok(await prisma.purchaseReturn.findMany({ orderBy: { id: "desc" }, include: { party: true, grn: true } }));
    case "journals":
      return ok(await prisma.journalEntry.findMany({ orderBy: { id: "desc" }, include: { lines: { include: { account: true } } } }));
    case "payments":
      return ok(await prisma.payment.findMany({ orderBy: { id: "desc" }, include: { party: true, invoice: true, vendorBill: true } }));
    case "stock-entries":
      return ok(await prisma.stockEntry.findMany({ orderBy: { id: "desc" }, include: { warehouse: true } }));
    case "boms":
      return ok(await prisma.bom.findMany({ orderBy: { id: "desc" }, include: { finishedItem: true } }));
    case "jobcards": {
      const where = await jobcardWhereForUser(user);
      return ok(
        await prisma.jobcard.findMany({
          where,
          orderBy: { id: "desc" },
          include: {
            party: true,
            item: true,
            operations: { orderBy: { sequence: "asc" } },
            assignedOperator: { select: { id: true, name: true } },
            projectEngineer: { select: { id: true, name: true } },
          },
        }),
      );
    }
    case "operation-tasks": {
      const where: Prisma.JobcardOperationAssigneeWhereInput =
        user.role === "ADMIN" || user.role === "MANAGER"
          ? {}
          : user.role === "DEPARTMENT_HEAD"
            ? { operation: { departmentId: user.departmentId ?? -1 } }
            : user.role === "PROJECT_ENGINEER"
              ? { OR: [{ userId: user.id }, { operation: { jobcard: { projectEngineerId: user.id } } }] }
              : { userId: user.id };
      return ok(await prisma.jobcardOperationAssignee.findMany({
        where,
        orderBy: { updatedAt: "desc" },
        include: OPERATION_TASK_INCLUDE,
      }));
    }
    case "production": {
      const where = await productionBatchWhereForUser(user);
      return ok(
        await prisma.productionBatch.findMany({
          where,
          orderBy: { id: "desc" },
          include: { item: true, jobcard: true, bom: true, materials: { include: { item: true } } },
        }),
      );
    }
    case "quality": {
      const where = await qualityWhereForUser(user);
      return ok(await prisma.qualityCheck.findMany({ where, orderBy: { id: "desc" }, include: { lines: true } }));
    }
    case "jobwork":
      return ok(await prisma.jobworkChallan.findMany({ orderBy: { id: "desc" }, include: { party: true, lines: { include: { item: true } } } }));
    case "expenses":
      return ok(await prisma.expense.findMany({ orderBy: { id: "desc" }, include: { party: { select: { id: true, name: true } } } }));
    case "machines":
      return ok(await prisma.machine.findMany({ orderBy: { code: "asc" }, include: { department: true } }));
    case "processes":
      return ok(await prisma.process.findMany({ orderBy: { code: "asc" } }));
    case "customer-material": {
      const where = await customerMaterialWhereForUser(user);
      return ok(await prisma.customerMaterialMovement.findMany({ where, orderBy: { date: "desc" }, include: { party: true, jobcard: true } }));
    }
    case "vendor-bills":
      return ok(await prisma.vendorBill.findMany({ orderBy: { id: "desc" }, include: { party: true, grn: true } }));
    case "back-orders":
      return ok(await prisma.backOrder.findMany({ orderBy: { id: "desc" }, include: { salesOrder: true, item: true } }));
    case "issue-slips": {
      const where = await issueSlipWhereForUser(user);
      return ok(
        await prisma.issueSlip.findMany({
          where,
          orderBy: { id: "desc" },
          include: { warehouse: true, jobcard: true, bom: true, lines: { include: { item: true } } },
        }),
      );
    }
    case "credit-notes":
      return ok(await prisma.creditDebitNote.findMany({ orderBy: { id: "desc" }, include: { party: true } }));
    case "hsn-approvals":
      return ok(await prisma.hsnTask.findMany({ orderBy: { dueAt: "asc" }, include: { item: true } }));
    case "rate-history":
      return ok(await prisma.itemRateHistory.findMany({ orderBy: { id: "desc" }, take: 300, include: { item: true } }));
    // Round 6 · masters: UOM and category tree (rules in itemMasters.ts, routes in ext/itemMasters.ts).
    case "uoms":
      return ok(await listUoms());
    case "item-categories":
      return ok(await listCategories());
    default:
      return null;
  }
}

/** GST state code implied by a GSTIN: its first two digits (format 99XXXXXXXXXXXXX). */
export async function createMaster(
  resource: string,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response | null> {
  switch (resource) {
    case "items": {
      const name = optionalStr(body.name);
      if (!name) return bad("Item name is required");
      const typeParsed = itemTypeSchema.safeParse(body.type ?? "RAW_MATERIAL");
      if (!typeParsed.success) return bad("Invalid item type");
      const type: ItemType = typeParsed.data;
      const code = optionalStr(body.code) || `ITEM-${Date.now().toString().slice(-6)}`;
      const hsnRaw = optionalStr(body.hsnCode);
      if (hsnRaw && !hsnCodeSchema.safeParse(hsnRaw).success) {
        return bad("HSN code must be 4–8 digits", 422);
      }
      const gstRate = body.gstRate !== undefined && body.gstRate !== "" ? r2(num(body.gstRate)) : 18;
      const purchaseRate = body.purchaseRate !== undefined && body.purchaseRate !== "" ? r2(num(body.purchaseRate)) : null;
      const saleRate = body.saleRate !== undefined && body.saleRate !== "" ? r2(num(body.saleRate)) : null;
      const minStock = body.minStock !== undefined && body.minStock !== "" ? r3(num(body.minStock)) : 0;
      const weightKg = body.weightKg !== undefined && body.weightKg !== "" ? r3(num(body.weightKg)) : null;
      if (gstRate < 0 || gstRate > 100) return bad("GST rate must be between 0 and 100", 422);
      if (purchaseRate !== null && purchaseRate < 0) return bad("Purchase rate cannot be negative", 422);
      if (saleRate !== null && saleRate < 0) return bad("Sale rate cannot be negative", 422);
      if (minStock < 0) return bad("Minimum stock cannot be negative", 422);
      if (weightKg !== null && weightKg < 0) return bad("Weight cannot be negative", 422);

      const approver = await hsnApproverGate(user.id);
      const data: Prisma.ItemUncheckedCreateInput = {
        code,
        name,
        type,
        description: optionalStr(body.description),
        hsnCode: approver ? hsnRaw : null,
        metal: optionalStr(body.metal),
        shape: optionalStr(body.shape),
        size: optionalStr(body.size),
        gstRate,
        purchaseRate,
        saleRate,
        minStock,
        weightKg,
        categoryId: posInt(body.categoryId),
        uomId: posInt(body.uomId),
      };

      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.item.create({ data });
        await tx.itemRateHistory.create({
          data: {
            itemId: created.id,
            purchaseRate: created.purchaseRate ?? null,
            saleRate: created.saleRate ?? null,
            source: "CREATE",
            changedById: user.id,
          },
        });
        if (!approver && hsnRaw) {
          await tx.hsnTask.create({
            data: {
              itemId: created.id,
              status: "SUBMITTED",
              hsn: hsnRaw,
              urgency: body.hsnUrgency === "URGENT" ? "URGENT" : "OPTIONAL",
              requestedById: user.id,
              submittedAt: new Date(),
              dueAt: new Date(Date.now() + 7 * 86400000),
              notes: "Proposed on item creation",
            },
          });
        } else if (!created.hsnCode) {
          await tx.hsnTask.create({
            data: {
              itemId: created.id,
              urgency: body.hsnUrgency === "URGENT" ? "URGENT" : "OPTIONAL",
              requestedById: user.id,
              dueAt: new Date(Date.now() + 7 * 86400000),
            },
          });
        }
        await audit(user.email, "CREATE", "Item", created.id, tx);
        return created;
      });

      if (!approver && hsnRaw) {
        await notifyUsers(await hsnApproverIds(), {
          type: "APPROVAL",
          title: `HSN proposed for ${row.code} — approval needed`,
          body: `${user.name} proposed HSN ${hsnRaw} while creating ${row.name}.`,
          link: "/hsn-approvals",
        });
        return ok({ id: row.id, hsnPendingApproval: true });
      }
      return ok({ id: row.id });
    }

    case "warehouses": {
      const name = optionalStr(body.name);
      if (!name) return bad("Warehouse name is required");
      const code = optionalStr(body.code) || `WH-${Date.now().toString().slice(-5)}`;
      const row = await prisma.warehouse.create({ data: { code, name } });
      await audit(user.email, "CREATE", "Warehouse", row.id);
      return ok({ id: row.id });
    }

    case "departments": {
      if (!isAdmin(user)) return bad("Only Admin can create departments", 403);
      const name = optionalStr(body.name);
      if (!name) return bad("Department name is required");
      const code = optionalStr(body.code) || `DEP-${Date.now().toString().slice(-5)}`;
      const headUserId = posInt(body.headUserId);
      if (headUserId) {
        const head = await prisma.user.findUnique({ where: { id: headUserId }, select: { isActive: true, role: true } });
        if (!head?.isActive || !["DEPARTMENT_HEAD", "MANAGER", "ADMIN"].includes(head.role)) {
          return bad("Department head must be an active Department Head, Manager or Admin", 422);
        }
      }
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.department.create({
          data: {
            code,
            name,
            description: optionalStr(body.description),
            headUserId,
          },
        });
        // Link the head into the department too: department-head row scoping reads User.departmentId,
        // so a head without it would see no people/jobcards of the department they run.
        if (headUserId) await tx.user.update({ where: { id: headUserId }, data: { departmentId: created.id } });
        await audit(user.email, "CREATE", "Department", created.id, tx);
        return created;
      });
      return ok({ id: row.id });
    }

    case "machines":
      // Round 3 · C7: master fields, work centre and validation live in machinesMaster.ts.
      return createMachine(body, user);

    // Round 6 · masters: UOM and item category tree (itemMasters.ts).
    case "uoms":
      return createUom(body, user);
    case "item-categories":
      return createCategory(body, user);

    case "processes": {
      const name = optionalStr(body.name);
      if (!name) return bad("Process name is required");
      const code = optionalStr(body.code) || `PRC-${Date.now().toString().slice(-5)}`;
      const row = await prisma.process.create({
        data: { code, name, description: optionalStr(body.description) },
      });
      await audit(user.email, "CREATE", "Process", row.id);
      return ok({ id: row.id });
    }

    case "users": {
      if (!isAdmin(user)) return bad("Only Admin can create users", 403);
      const parsed = parseBody(createUserSchema, body);
      const departmentId = parsed.role === "VENDOR" ? null : parsed.departmentId ? posInt(parsed.departmentId) : null;
      const partyId = parsed.partyId ? posInt(parsed.partyId) : null;
      if (parsed.role === "VENDOR") {
        if (!partyId) return bad("Select the supplier party for this vendor login", 422);
        const party = await prisma.party.findFirst({ where: { id: partyId, isActive: true, type: { in: ["SUPPLIER", "BOTH"] } }, select: { id: true } });
        if (!party) return bad("Vendor login must link to an active SUPPLIER or BOTH party", 422);
      } else if (partyId) {
        return bad("Only a VENDOR role can be linked to a supplier party", 422);
      }
      const row = await prisma.user.create({
        data: {
          email: parsed.email.toLowerCase(),
          name: parsed.name,
          role: parsed.role,
          passwordHash: await bcrypt.hash(parsed.password, 10),
          departmentId,
          partyId: parsed.role === "VENDOR" ? partyId : null,
          canApproveHsn: parseBool(parsed.canApproveHsn),
        },
      });
      await audit(user.email, "CREATE", "User", row.id);
      return ok({ id: row.id });
    }

    default:
      return null;
  }
}

export async function updateMaster(
  resource: string,
  rawKey: string | undefined,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  if (!rawKey) return bad("Missing record identifier");

  switch (resource) {
    case "company": {
      if (!isAdmin(user)) return bad("Only Admin can update company settings", 403);
      const cid = posInt(rawKey) ?? 1;
      const data: Prisma.CompanyUpdateInput = {
        ...stringFields(body, ["name", "gstin", "addressLine", "city", "pincode", "email", "phone"]),
      };
      if (body.stateCode !== undefined && body.stateCode !== "") {
        const sc = posInt(body.stateCode);
        if (!sc) return bad("Invalid GST state code");
        data.stateCode = sc;
      }
      // Round 6: PAN, website, default document terms and the invoice footer ("" clears them).
      Object.assign(data, parseCompanyProfile(body));
      await updateCompanyAudited(cid, data, user);
      return ok({ id: cid });
    }

    case "users": {
      if (!isAdmin(user)) return bad("Only Admin can edit users", 403);
      const id = posInt(rawKey);
      if (!id) return bad("Invalid user id");
      const cleaned: Record<string, unknown> = { ...body };
      if (cleaned.password === "") delete cleaned.password;
      const parsed = parseBody(updateUserSchema, cleaned);
      const existing = await prisma.user.findUnique({ where: { id }, select: { role: true, partyId: true } });
      if (!existing) return bad("User not found", 404);
      const nextRole = parsed.role ?? existing.role;
      const nextPartyId = parsed.partyId !== undefined
        ? parsed.partyId ? posInt(parsed.partyId) : null
        : existing.partyId;
      if (nextRole === "VENDOR") {
        if (!nextPartyId) return bad("Select the supplier party for this vendor login", 422);
        const party = await prisma.party.findFirst({ where: { id: nextPartyId, isActive: true, type: { in: ["SUPPLIER", "BOTH"] } }, select: { id: true } });
        if (!party) return bad("Vendor login must link to an active SUPPLIER or BOTH party", 422);
      } else if (nextPartyId) {
        return bad("Remove the supplier party link before changing this user to an internal role", 422);
      }
      const udata: Prisma.UserUncheckedUpdateInput = {};
      udata.partyId = nextRole === "VENDOR" ? nextPartyId : null;
      if (nextRole === "VENDOR") udata.departmentId = null;
      if (parsed.name !== undefined) udata.name = parsed.name;
      if (parsed.role !== undefined) {
        if (id === user.id && parsed.role !== "ADMIN") {
          return bad("You cannot demote your own administrator account", 409);
        }
        udata.role = parsed.role;
      }
      if (parsed.isActive !== undefined) {
        const nextActive = parseBool(parsed.isActive);
        if (id === user.id && !nextActive) {
          return bad("You cannot deactivate your own account", 409);
        }
        udata.isActive = nextActive;
      }
      if (parsed.departmentId !== undefined && nextRole !== "VENDOR") {
        udata.departmentId = parsed.departmentId ? posInt(parsed.departmentId) : null;
      }
      if (parsed.canApproveHsn !== undefined) udata.canApproveHsn = parseBool(parsed.canApproveHsn);
      if (parsed.password !== undefined) udata.passwordHash = await bcrypt.hash(parsed.password, 10);
      // Revoke every outstanding session on a password change/reset or deactivation.
      if (parsed.password !== undefined || udata.isActive === false) udata.sessionVersion = { increment: 1 };
      await prisma.user.update({ where: { id }, data: udata });
      await audit(user.email, "UPDATE", "User", id);
      return ok({ id });
    }

    case "items": {
      const id = posInt(rawKey);
      if (!id) return bad("Invalid item id");
      const before = await prisma.item.findUnique({ where: { id } });
      if (!before) return bad("Item not found", 404);

      const approver = await hsnApproverGate(user.id);
      const hsnProposed = body.hsnCode !== undefined ? String(body.hsnCode ?? "").trim() : undefined;
      const hsnChanged = hsnProposed !== undefined && hsnProposed !== String(before.hsnCode ?? "");
      if (hsnChanged && hsnProposed && !hsnCodeSchema.safeParse(hsnProposed).success) {
        return bad("HSN code must be 4–8 digits", 422);
      }

      const data: Prisma.ItemUpdateInput = {
        ...stringFields(body, ["name", "description", "metal", "shape", "size"]),
      };
      if (hsnChanged && approver) data.hsnCode = hsnProposed || null;
      if (body.isActive !== undefined) data.isActive = parseBool(body.isActive);
      if (body.gstRate !== undefined && body.gstRate !== "") {
        const gstRate = r2(num(body.gstRate));
        if (gstRate < 0 || gstRate > 100) return bad("GST rate must be between 0 and 100", 422);
        data.gstRate = gstRate;
      }
      if (body.purchaseRate !== undefined && body.purchaseRate !== "") {
        const purchaseRate = r2(num(body.purchaseRate));
        if (purchaseRate < 0) return bad("Purchase rate cannot be negative", 422);
        data.purchaseRate = purchaseRate;
      }
      if (body.saleRate !== undefined && body.saleRate !== "") {
        const saleRate = r2(num(body.saleRate));
        if (saleRate < 0) return bad("Sale rate cannot be negative", 422);
        data.saleRate = saleRate;
      }
      if (body.minStock !== undefined && body.minStock !== "") {
        const minStock = r3(num(body.minStock));
        if (minStock < 0) return bad("Minimum stock cannot be negative", 422);
        data.minStock = minStock;
      }
      if (body.weightKg !== undefined && body.weightKg !== "") {
        const weightKg = r3(num(body.weightKg));
        if (weightKg < 0) return bad("Weight cannot be negative", 422);
        data.weightKg = weightKg;
      }

      await prisma.$transaction(async (tx) => {
        const fresh = await tx.item.update({ where: { id }, data });
        const rateChanged =
          (body.purchaseRate !== undefined && body.purchaseRate !== "" && r2(num(body.purchaseRate)) !== Number(before.purchaseRate ?? 0)) ||
          (body.saleRate !== undefined && body.saleRate !== "" && r2(num(body.saleRate)) !== Number(before.saleRate ?? 0));
        if (rateChanged) {
          await tx.itemRateHistory.create({
            data: {
              itemId: id,
              purchaseRate: fresh.purchaseRate ?? null,
              saleRate: fresh.saleRate ?? null,
              source: "MANUAL",
              changedById: user.id,
            },
          });
        }
        if (hsnChanged && approver) {
          await tx.hsnTask.updateMany({
            where: { itemId: id, status: { in: ["PENDING", "SUBMITTED"] } },
            data: { status: "APPROVED", hsn: hsnProposed || null, approvedAt: new Date(), approvedById: user.id },
          });
        } else if (hsnChanged && !approver) {
          const open = await tx.hsnTask.findFirst({ where: { itemId: id, status: { in: ["PENDING", "SUBMITTED"] } } });
          if (open) {
            await tx.hsnTask.update({
              where: { id: open.id },
              data: { hsn: hsnProposed || null, status: "SUBMITTED", submittedAt: new Date(), requestedById: user.id, notes: "Proposed via item edit" },
            });
          } else {
            await tx.hsnTask.create({
              data: {
                itemId: id,
                status: "SUBMITTED",
                hsn: hsnProposed || null,
                requestedById: user.id,
                submittedAt: new Date(),
                dueAt: new Date(Date.now() + 7 * 86400000),
                notes: "Change proposed via item edit",
              },
            });
          }
        }
        await audit(user.email, "UPDATE", "Item", id, tx);
      });

      if (hsnChanged && !approver) {
        await notifyUsers(await hsnApproverIds(), {
          type: "APPROVAL",
          title: `HSN change proposed — ${before.code}`,
          body: `${user.name} proposed HSN ${hsnProposed || "(blank)"} for ${before.name}. The item keeps ${before.hsnCode ? "code " + before.hsnCode : "no code"} until an approver accepts it.`,
          link: "/hsn-approvals",
        });
        return ok({ id, hsnPendingApproval: true });
      }
      return ok({ id });
    }

    case "back-orders": {
      const id = posInt(rawKey);
      if (!id) return bad("Invalid back order id");
      const bo = await prisma.backOrder.findUnique({ where: { id } });
      if (!bo) return bad("Back order not found", 404);
      if (bo.status !== "OPEN") return bad("Only open back orders can be edited", 409);
      const controlledFields = ["qtyOrdered", "qtyShipped", "qtyShort", "status", "salesOrderId", "itemId", "dispatchId", "fulfilledAt"];
      if (controlledFields.some((field) => body[field] !== undefined)) {
        return bad("Back-order quantities, source links and status are derived/controlled; use dispatch and fulfill/cancel actions instead", 409);
      }
      await prisma.$transaction(async (tx) => {
        const source = await tx.salesOrder.findUnique({ where: { id: bo.salesOrderId }, include: { lines: true } });
        if (!source) throw new HttpError("Back-order sales order not found", 409);
        const sourceLines = bo.itemId ? source.lines.filter((line) => line.itemId === bo.itemId) : source.lines;
        const qtyOrdered = r3(sourceLines.reduce((sum, line) => sum + Number(line.qty), 0));
        const qtyShipped = r3(sourceLines.reduce((sum, line) => sum + Number(line.qtyDispatched), 0));
        const qtyShort = r3(Math.max(0, qtyOrdered - qtyShipped));
        await tx.backOrder.update({
          where: { id },
          data: {
            qtyOrdered, qtyShipped, qtyShort,
            notes: body.notes !== undefined ? optionalStr(body.notes) : bo.notes,
            ...(qtyShort <= 0.001 ? { status: "FULFILLED" as const, fulfilledAt: new Date() } : {}),
          },
        });
        await audit(user.email, "UPDATE", "BackOrder", id, tx);
      });
      return ok({ id });
    }

    case "numbering": {
      if (!isAdmin(user)) return bad("Only Admin can change number series", 403);
      const key = String(rawKey);
      const seq = await prisma.numberSequence.findUnique({ where: { key } });
      if (!seq) return bad("Number series not found", 404);
      const next = Math.trunc(num(body.current));
      if (!Number.isSafeInteger(next) || next < seq.current) {
        return bad(`Next number cannot rewind below the current position (${seq.current})`, 422);
      }
      await prisma.numberSequence.update({ where: { key }, data: { current: next } });
      await audit(user.email, "UPDATE", "NumberSequence");
      return ok({ key });
    }

    case "machines":
      // Round 3 · C7: PUT /machines/:id (route rule declared in ext/machinesMaster.ts).
      return updateMachine(rawKey, body, user);

    // Round 6 · masters: PUT /uoms/:id, /item-categories/:id (route rules in ext/itemMasters.ts).
    case "uoms":
      return updateUom(rawKey, body, user);
    case "item-categories":
      return updateCategory(rawKey, body, user);

    default:
      return bad(`Unknown update: /${resource}/${rawKey}`, 404);
  }
}
