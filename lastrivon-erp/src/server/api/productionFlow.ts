import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, isRecord, ok, optionalStr } from "@/lib/api";
import { postMovement } from "@/lib/stock";
import { explodeBom } from "@/lib/bom";
import { nextNumber } from "@/lib/numbering";
import { productionBatchAccessError } from "@/lib/scoping";
import { requireWarehouse } from "./helpers";

function recordField(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = body[key];
  return isRecord(value) ? value : {};
}

function quantity(value: unknown, label: string, allowZero = false): number {
  if (value === undefined || value === null || value === "") return 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (!allowZero && parsed === 0)) {
    throw new HttpError(`${label} must be ${allowZero ? "a non-negative" : "a positive"} number`, 422);
  }
  return Math.round(parsed * 1000) / 1000;
}

async function activeWarehouse(tx: DbClient, id: number | null, fallbackCode: string) {
  if (id) {
    const warehouse = await tx.warehouse.findFirst({ where: { id, isActive: true } });
    if (!warehouse) throw new HttpError("Select an active warehouse", 422);
    return warehouse;
  }
  return requireWarehouse(fallbackCode, tx);
}

export async function completeProductionBatch(
  id: number,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  const consumedMap = recordField(body, "consumed");
  const warehouseMap = recordField(body, "warehouses");
  const reasonMap = recordField(body, "consumptionReasons");

  await prisma.$transaction(async (tx) => {
    const batch = await tx.productionBatch.findUnique({
      where: { id },
      include: {
        materials: true,
        jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } },
      },
    });
    if (!batch) throw new HttpError("Production batch not found", 404);
    const denied = await productionBatchAccessError(user, batch, tx);
    if (denied) throw denied;
    if (!["PLANNED", "IN_PROGRESS"].includes(batch.status)) throw new HttpError(`Production batch is already ${batch.status}`, 409);
    if (!batch.materials.length) {
      throw new HttpError("Production completion requires at least one material line; an empty BOM cannot create finished output without consumption", 422);
    }

    const qtyProduced = body.qtyProduced === undefined || body.qtyProduced === ""
      ? Number(batch.qtyPlanned)
      : quantity(body.qtyProduced, "Good produced quantity");
    const qtyRejected = body.qtyRejected === undefined || body.qtyRejected === ""
      ? 0
      : quantity(body.qtyRejected, "Rejected quantity", true);
    if (qtyProduced <= 0) throw new HttpError("Good produced quantity must be greater than zero", 422);
    const outputReason = optionalStr(body.outputReason);
    if (Math.round((qtyProduced + qtyRejected - Number(batch.qtyPlanned)) * 1000) / 1000 > 0 && !outputReason) {
      throw new HttpError("Explain the output variance when good + rejected quantity exceeds planned quantity", 422);
    }

    const finishedWarehouse = await activeWarehouse(tx, Number(warehouseMap.finished) || batch.finishedWarehouseId, "WH-FG");
    const claim = await tx.productionBatch.updateMany({
      where: { id, status: { in: ["PLANNED", "IN_PROGRESS"] } },
      data: {
        status: "COMPLETED",
        qtyProduced,
        qtyRejected,
        finishedWarehouseId: finishedWarehouse.id,
        notes: outputReason ? `${batch.notes ? `${batch.notes}\n` : ""}Output variance: ${outputReason}` : batch.notes,
      },
    });
    if (claim.count !== 1) throw new HttpError("Production batch was already completed", 409);

    if (qtyProduced > 0) {
      await postMovement({
        itemId: batch.itemId,
        warehouseId: finishedWarehouse.id,
        date: dateOf(batch.date),
        refType: batch.reworkOfBatchId ? "PRODUCTION_REWORK_IN" : "PRODUCTION_IN",
        refId: batch.id,
        refNo: batch.number,
        qtyIn: qtyProduced,
        notes: batch.reworkOfBatchId ? `Good output from rework of batch #${batch.reworkOfBatchId}` : null,
      }, tx);
    }

    for (const material of batch.materials) {
      const raw = consumedMap[String(material.id)];
      if (raw === undefined || raw === null || raw === "") {
        throw new HttpError(`Enter actual consumed quantity for ${material.itemId}; planned quantity is not posted automatically`, 422);
      }
      const consumed = quantity(raw, "Actual consumed quantity", true);
      const planned = Number(material.qtyPlanned);
      const reason = optionalStr(reasonMap[String(material.id)]);
      if (Math.abs(consumed - planned) > 0.0005 && !reason) {
        throw new HttpError(`Reason is required when actual consumption differs from planned for material line #${material.id}`, 422);
      }
      const warehouseId = Number(warehouseMap[String(material.id)]) || material.warehouseId;
      const warehouse = await activeWarehouse(tx, warehouseId, "WH-RM");
      if (consumed > 0) {
        await postMovement({
          itemId: material.itemId,
          warehouseId: warehouse.id,
          date: dateOf(batch.date),
          refType: batch.reworkOfBatchId ? "PRODUCTION_REWORK_CONSUME" : "PRODUCTION_CONSUME",
          refId: batch.id,
          refNo: batch.number,
          qtyOut: consumed,
          notes: [material.bomPath, reason].filter(Boolean).join(" · ") || null,
        }, tx);
      }
      await tx.productionMaterial.update({
        where: { id: material.id },
        data: { qtyConsumed: consumed, warehouseId: warehouse.id, consumptionReason: reason },
      });
    }

    if (batch.jobcardId) {
      await tx.jobcard.update({
        where: { id: batch.jobcardId },
        data: { qtyProduced: { increment: qtyProduced }, qtyRejected: { increment: qtyRejected } },
      });
    }
    await audit(user.email, "COMPLETE_ACTUAL", "ProductionBatch", id, tx);
  });
  return ok({ id });
}

export async function reworkProductionBatch(
  id: number,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  const reason = optionalStr(body.reason ?? body.reworkReason);
  if (!reason) return bad("A production rework reason is required", 422);

  const created = await prisma.$transaction(async (tx) => {
    const source = await tx.productionBatch.findUnique({
      where: { id },
      include: {
        materials: true,
        jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } },
      },
    });
    if (!source) throw new HttpError("Production batch not found", 404);
    const denied = await productionBatchAccessError(user, source, tx);
    if (denied) throw denied;
    if (source.status !== "COMPLETED") throw new HttpError("Only a completed batch can have linked rework", 409);
    if (Number(source.qtyRejected) <= 0) throw new HttpError("This batch has no rejected quantity to rework", 422);

    const reserved = await tx.productionBatch.findMany({
      where: { reworkOfBatchId: id, status: { not: "CANCELLED" } },
      select: { qtyPlanned: true },
    });
    const alreadyPlanned = reserved.reduce((sum, row) => sum + Number(row.qtyPlanned), 0);
    const remaining = Math.round((Number(source.qtyRejected) - alreadyPlanned) * 1000) / 1000;
    const qtyPlanned = body.qtyPlanned === undefined || body.qtyPlanned === ""
      ? remaining
      : quantity(body.qtyPlanned, "Rework quantity");
    if (qtyPlanned <= 0 || qtyPlanned > remaining + 0.0005) {
      throw new HttpError(`Rework quantity must be between 0 and ${remaining}`, 422);
    }

    let materials: Prisma.ProductionMaterialUncheckedCreateWithoutBatchInput[] = [];
    if (source.bomId) {
      const explosion = await explodeBom(source.bomId, qtyPlanned, tx);
      materials = explosion.leaves.map((leaf) => ({
        itemId: leaf.itemId,
        qtyPlanned: leaf.qtyPlanned,
        qtyConsumed: 0,
        bomItemId: leaf.bomItemId,
        bomPath: leaf.bomPath,
      }));
    } else {
      const sourcePlanned = Number(source.qtyPlanned);
      materials = source.materials.map((material) => ({
        itemId: material.itemId,
        qtyPlanned: Math.round((Number(material.qtyPlanned) / sourcePlanned) * qtyPlanned * 1000) / 1000,
        qtyConsumed: 0,
        bomItemId: material.bomItemId,
        bomPath: material.bomPath,
      })).filter((material) => Number(material.qtyPlanned) > 0);
    }
    if (!materials.length) throw new HttpError("No materials available for this rework batch", 422);

    const number = await nextNumber("PB", tx);
    const rework = await tx.productionBatch.create({
      data: {
        number,
        date: dateOf(body.date),
        jobcardId: source.jobcardId,
        itemId: source.itemId,
        bomId: source.bomId,
        status: "PLANNED",
        qtyPlanned,
        machineName: source.machineName,
        notes: optionalStr(body.notes),
        finishedWarehouseId: source.finishedWarehouseId,
        reworkOfBatchId: source.id,
        reworkReason: reason,
        materials: { create: materials },
      },
    });
    await audit(user.email, "CREATE_REWORK", "ProductionBatch", rework.id, tx);
    return rework;
  });
  return ok({ id: created.id, reworkOfBatchId: id }, 201);
}
