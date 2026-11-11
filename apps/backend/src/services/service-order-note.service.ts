import { requireTenantId } from "../lib/tenant-scope.js";
import { prisma } from "../lib/prisma.js";
import { Prisma } from "../generated/prisma/client.js";
import type {
  CreateServiceOrderNoteInput,
  ListServiceOrderNotesQuery,
} from "../schemas/service-order-note.schema.js";
import {
  ServiceOrderDomainError,
  assertServiceOrderActor,
  type ServiceOrderActor,
} from "./service-order.service.js";

const serviceOrderNoteSelect = {
  id: true,
  content: true,
  createdAt: true,
  author: { select: { id: true, name: true } },
} satisfies Prisma.ServiceOrderNoteSelect;

function accessibleOrderWhere(
  serviceOrderId: string,
  actor: ServiceOrderActor,
): Prisma.ServiceOrderWhereInput {
  requireTenantId(actor.tenantId);
  return {
    id: serviceOrderId,
    tenantId: actor.tenantId,
    ...(actor.role === "TECHNICIAN" ? { technicianId: actor.userId } : {}),
  };
}

export async function createServiceOrderNote(
  serviceOrderId: string,
  input: CreateServiceOrderNoteInput,
  actor: ServiceOrderActor,
) {
  return prisma.$transaction(async (tx) => {
    await assertServiceOrderActor(tx, actor.userId, actor.tenantId);
    // Serialize authorization with assignment: READ COMMITTED rechecks the
    // predicate after a wait, and this lock lasts through the note commit.
    // Match the history guard's order→users lock order (actor check above is
    // a nonlocking read). Tenant validation alone cannot authorize a technician.
    requireTenantId(actor.tenantId);
    const [order] = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM "ServiceOrder"
      WHERE id = ${serviceOrderId} AND "tenantId" = ${actor.tenantId}
        ${actor.role === "TECHNICIAN" ? Prisma.sql`AND "technicianId" = ${actor.userId}` : Prisma.empty}
      FOR UPDATE
    `);
    if (!order) throw new ServiceOrderDomainError("SERVICE_ORDER_NOT_FOUND");

    return tx.serviceOrderNote.create({
      data: {
        serviceOrderId: order.id,
        authorId: actor.userId,
        content: input.content,
      },
      select: serviceOrderNoteSelect,
    });
  });
}

export async function listServiceOrderNotes(
  serviceOrderId: string,
  query: ListServiceOrderNotesQuery,
  actor: ServiceOrderActor,
) {
  return prisma.$transaction(async (tx) => {
    await assertServiceOrderActor(tx, actor.userId, actor.tenantId);
    const order = await tx.serviceOrder.findFirst({
      where: accessibleOrderWhere(serviceOrderId, actor),
      select: { id: true },
    });
    if (!order) throw new ServiceOrderDomainError("SERVICE_ORDER_NOT_FOUND");

    const where = { serviceOrderId: order.id, serviceOrder: { tenantId: actor.tenantId } };
    const items = await tx.serviceOrderNote.findMany({
      where,
      skip: (query.page - 1) * query.limit,
      take: query.limit,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: serviceOrderNoteSelect,
    });
    const total = await tx.serviceOrderNote.count({ where });
    const totalPages = Math.ceil(total / query.limit);

    return {
      items,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
        hasPreviousPage: query.page > 1,
        hasNextPage: query.page < totalPages,
      },
    };
  });
}
