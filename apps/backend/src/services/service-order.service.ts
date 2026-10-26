import { requireTenantId } from "../lib/tenant-scope.js";
import { prisma } from "../lib/prisma.js";
import type {
  CreateServiceOrderInput,
  UpdateServiceOrderInput,
} from "../schemas/service-order.schema.js";

import {
  Prisma,
  type ServiceOrderStatus,
  type ServiceOrderPriority,
  type UserRole,
} from "../generated/prisma/client.js";
import {
  classifyResolutionSla,
  resolutionSlaForPriority,
} from "../domain/service-order-sla.js";

const serviceOrderRecordSelect = {
  id: true,
  title: true,
  description: true,
  status: true,
  priority: true,
  resolutionSlaMinutes: true,
  resolutionDueAt: true,
  completedAt: true,
  customerId: true,
  technicianId: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  customer: {
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      address: true,
    },
  },
  technician: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
} satisfies Prisma.ServiceOrderSelect;

type ServiceOrderRecord = Prisma.ServiceOrderGetPayload<{
  select: typeof serviceOrderRecordSelect;
}>;

function withResolutionSla(record: ServiceOrderRecord) {
  return {
    ...record,
    resolutionSlaStatus: classifyResolutionSla({
      status: record.status,
      targetMinutes: record.resolutionSlaMinutes,
      dueAt: record.resolutionDueAt,
      completedAt: record.completedAt,
    }),
  };
}

export const SERVICE_ORDER_STATUS_TRANSITIONS = {
  OPEN: ["IN_PROGRESS", "CANCELLED"],
  IN_PROGRESS: ["WAITING", "COMPLETED", "CANCELLED"],
  WAITING: ["IN_PROGRESS", "CANCELLED"],
  COMPLETED: [],
  CANCELLED: [],
} as const satisfies Record<ServiceOrderStatus, readonly ServiceOrderStatus[]>;

const TECHNICIAN_STATUS_TRANSITIONS = {
  OPEN: ["IN_PROGRESS"],
  IN_PROGRESS: ["WAITING", "COMPLETED"],
  WAITING: ["IN_PROGRESS"],
  COMPLETED: [],
  CANCELLED: [],
} as const satisfies Record<ServiceOrderStatus, readonly ServiceOrderStatus[]>;

export interface ServiceOrderActor {
  userId: string;
  role: UserRole;
  tenantId: string;
}

export type ServiceOrderDomainErrorCode =
  | "CUSTOMER_NOT_FOUND"
  | "SERVICE_ORDER_NOT_FOUND"
  | "TECHNICIAN_INVALID"
  | "STATUS_FORBIDDEN"
  | "INVALID_STATUS_TRANSITION"
  | "STATUS_CONFLICT"
  | "OPERATIONAL_CONFLICT"
  | "ASSIGNMENT_CONFLICT";

const internalEventSelect = {
  id: true,
  type: true,
  changedFields: true,
  previousStatus: true,
  newStatus: true,
  previousPriority: true,
  newPriority: true,
  previousTechnicianId: true,
  newTechnicianId: true,
  createdAt: true,
  actor: { select: { id: true, name: true } },
} satisfies Prisma.ServiceOrderEventSelect;

export class ServiceOrderDomainError extends Error {
  constructor(public readonly code: ServiceOrderDomainErrorCode) {
    super(code);
    this.name = "ServiceOrderDomainError";
  }
}

function technicianScope(actor: ServiceOrderActor): Prisma.ServiceOrderWhereInput {
  requireTenantId(actor.tenantId);
  return {
    tenantId: actor.tenantId,
    ...(actor.role === "TECHNICIAN" ? { technicianId: actor.userId } : {}),
  };
}

export async function assertServiceOrderActor(
  tx: Prisma.TransactionClient,
  userId: string,
  tenantId: string,
) {
  requireTenantId(tenantId);
  if (!await tx.user.count({ where: { id: userId, tenantId } })) {
    throw new ServiceOrderDomainError("SERVICE_ORDER_NOT_FOUND");
  }
}

export function canTransitionServiceOrderStatus(
  role: UserRole,
  currentStatus: ServiceOrderStatus,
  nextStatus: ServiceOrderStatus,
) {
  const transitions = role === "TECHNICIAN"
    ? TECHNICIAN_STATUS_TRANSITIONS
    : role === "ADMIN"
      ? SERVICE_ORDER_STATUS_TRANSITIONS
      : null;

  if (!transitions) return false;
  return (transitions[currentStatus] as readonly ServiceOrderStatus[]).includes(nextStatus);
}

export async function createServiceOrder(
  data: CreateServiceOrderInput,
  createdById: string,
  tenantId: string,
) {
  return prisma.$transaction(async (tx) => {
    await assertServiceOrderActor(tx, createdById, tenantId);
    const customer = await tx.customer.findUnique({
      where: { id: data.customerId, tenantId },
      select: { id: true },
    });
    if (!customer) throw new ServiceOrderDomainError("CUSTOMER_NOT_FOUND");

    const createdAt = new Date();
    const resolutionSla = resolutionSlaForPriority(data.priority, createdAt);
    const order = await tx.serviceOrder.create({
      data: {
        title: data.title,
        description: data.description,
        priority: data.priority,
        customerId: customer.id,
        createdById,
        tenantId,
        status: "OPEN",
        createdAt,
        resolutionSlaMinutes: resolutionSla.targetMinutes,
        resolutionDueAt: resolutionSla.dueAt,
      },
      select: serviceOrderRecordSelect,
    });
    await tx.serviceOrderEvent.create({
      data: {
        serviceOrderId: order.id,
        actorId: createdById,
        type: "CREATED",
        newStatus: "OPEN",
        newPriority: data.priority,
      },
    });
    return withResolutionSla(order);
  });
}

export interface ListServiceOrdersFilters {
  page: number;
  limit: number;
  status?: ServiceOrderStatus;
  priority?: ServiceOrderPriority;
  customerId?: string;
  technicianId?: string;
  search?: string;
}

function serviceOrderQueueWhere(
  filters: ListServiceOrdersFilters,
  actor: ServiceOrderActor,
) {
  requireTenantId(actor.tenantId);
  const conditions: Prisma.Sql[] = [Prisma.sql`service_order."tenantId" = ${actor.tenantId}`];
  const technicianId = actor?.role === "TECHNICIAN"
    ? actor.userId
    : filters.technicianId;

  if (filters.status) {
    conditions.push(Prisma.sql`service_order."status" = CAST(${filters.status} AS "ServiceOrderStatus")`);
  }
  if (filters.priority) {
    conditions.push(Prisma.sql`service_order."priority" = CAST(${filters.priority} AS "ServiceOrderPriority")`);
  }
  if (filters.customerId) {
    conditions.push(Prisma.sql`service_order."customerId" = ${filters.customerId}`);
  }
  if (technicianId) {
    conditions.push(Prisma.sql`service_order."technicianId" = ${technicianId}`);
  }
  if (filters.search) {
    const pattern = `%${filters.search}%`;
    conditions.push(Prisma.sql`(
      service_order."title" ILIKE ${pattern}
      OR service_order."description" ILIKE ${pattern}
    )`);
  }

  return conditions.length > 0
    ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}`
    : Prisma.empty;
}

function serviceOrderQueueIdsQuery(
  filters: ListServiceOrdersFilters,
  actor: ServiceOrderActor,
) {
  const where = serviceOrderQueueWhere(filters, actor);
  const offset = (filters.page - 1) * filters.limit;

  return Prisma.sql`
    SELECT service_order."id"
    FROM "ServiceOrder" AS service_order
    ${where}
    ORDER BY
      CASE
        WHEN service_order."status" IN ('OPEN', 'IN_PROGRESS', 'WAITING')
          AND service_order."resolutionSlaMinutes" IS NOT NULL
          AND service_order."resolutionDueAt" IS NOT NULL
          AND service_order."resolutionDueAt" < CURRENT_TIMESTAMP
          THEN 0
        WHEN service_order."status" IN ('OPEN', 'IN_PROGRESS', 'WAITING')
          AND service_order."resolutionSlaMinutes" IS NOT NULL
          AND service_order."resolutionDueAt" IS NOT NULL
          THEN 1
        WHEN service_order."status" IN ('OPEN', 'IN_PROGRESS', 'WAITING')
          THEN 2
        ELSE 3
      END ASC,
      CASE
        WHEN service_order."status" IN ('OPEN', 'IN_PROGRESS', 'WAITING')
          AND service_order."resolutionDueAt" < CURRENT_TIMESTAMP
          THEN CASE service_order."priority"
            WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1
            WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 3
          END
      END ASC,
      CASE
        WHEN service_order."status" IN ('OPEN', 'IN_PROGRESS', 'WAITING')
          AND service_order."resolutionDueAt" < CURRENT_TIMESTAMP
          THEN service_order."resolutionDueAt"
      END ASC,
      CASE
        WHEN service_order."status" IN ('OPEN', 'IN_PROGRESS', 'WAITING')
          AND service_order."resolutionDueAt" >= CURRENT_TIMESTAMP
          THEN service_order."resolutionDueAt"
      END ASC,
      CASE
        WHEN service_order."status" IN ('OPEN', 'IN_PROGRESS', 'WAITING')
          AND service_order."resolutionDueAt" >= CURRENT_TIMESTAMP
          THEN CASE service_order."priority"
            WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1
            WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 3
          END
      END ASC,
      CASE
        WHEN service_order."status" IN ('OPEN', 'IN_PROGRESS', 'WAITING')
          AND service_order."resolutionDueAt" IS NULL
          THEN CASE service_order."priority"
            WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1
            WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 3
          END
      END ASC,
      CASE
        WHEN service_order."status" NOT IN ('OPEN', 'IN_PROGRESS', 'WAITING')
          THEN CASE service_order."status"
            WHEN 'COMPLETED' THEN 0 WHEN 'CANCELLED' THEN 1
          END
      END ASC,
      service_order."createdAt" DESC,
      service_order."id" DESC
    LIMIT ${filters.limit}
    OFFSET ${offset}
  `;
}

export async function listServiceOrders(
  filters: ListServiceOrdersFilters,
  actor: ServiceOrderActor,
) {
  requireTenantId(actor.tenantId);
  const where: Prisma.ServiceOrderWhereInput = {
    tenantId: actor.tenantId,
    status: filters.status,
    priority: filters.priority,
    customerId: filters.customerId,
    technicianId: actor?.role === "TECHNICIAN"
      ? actor.userId
      : filters.technicianId,
    ...(filters.search
      ? {
          OR: [
            { title: { contains: filters.search, mode: "insensitive" } },
            { description: { contains: filters.search, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  return prisma.$transaction(async (tx) => {
    const total = await tx.serviceOrder.count({ where });
    const orderedIds = await tx.$queryRaw<Array<{ id: string }>>(
      serviceOrderQueueIdsQuery(filters, actor),
    );
    const records = orderedIds.length > 0
      ? await tx.serviceOrder.findMany({
          where: { tenantId: actor.tenantId, id: { in: orderedIds.map(({ id }) => id) } },
          select: serviceOrderRecordSelect,
        })
      : [];
    const recordsById = new Map(records.map((record) => [record.id, record]));
    const items = orderedIds.flatMap(({ id }) => {
      const record = recordsById.get(id);
      return record ? [withResolutionSla(record)] : [];
    });
    const totalPages = Math.ceil(total / filters.limit);

    return {
      items,
      pagination: {
        page: filters.page,
        limit: filters.limit,
        total,
        totalPages,
        hasPreviousPage: filters.page > 1,
        hasNextPage: filters.page < totalPages,
      },
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function getServiceOrderById(
  id: string,
  actor: ServiceOrderActor,
) {
  const order = await prisma.serviceOrder.findFirst({
    where: { id, ...technicianScope(actor) },
    select: serviceOrderRecordSelect,
  });
  return order ? withResolutionSla(order) : null;
}

export async function updateServiceOrder(
  id: string,
  data: UpdateServiceOrderInput,
  actorId: string,
  tenantId: string,
) {
  return prisma.$transaction(async (tx) => {
    await assertServiceOrderActor(tx, actorId, tenantId);
    const current = await tx.serviceOrder.findUnique({
      where: { id, tenantId },
      select: {
        id: true,
        title: true,
        description: true,
        priority: true,
        status: true,
        createdAt: true,
        resolutionSlaMinutes: true,
        resolutionDueAt: true,
      },
    });
    if (!current) throw new ServiceOrderDomainError("SERVICE_ORDER_NOT_FOUND");

    const changedFields = (Object.keys(data) as Array<keyof UpdateServiceOrderInput>)
      .filter((field) => data[field] !== current[field]);
    if (changedFields.length === 0) {
      const unchanged = await tx.serviceOrder.findUniqueOrThrow({
        where: { id, tenantId },
        select: serviceOrderRecordSelect,
      });
      return withResolutionSla(unchanged);
    }

    const priorityChanged = changedFields.includes("priority");
    if (priorityChanged && (current.status === "COMPLETED" || current.status === "CANCELLED")) {
      throw new ServiceOrderDomainError("OPERATIONAL_CONFLICT");
    }
    const resolutionSla = priorityChanged
      && current.resolutionSlaMinutes !== null
      && current.resolutionDueAt !== null
      ? resolutionSlaForPriority(data.priority!, current.createdAt)
      : null;
    const updateResult = await tx.serviceOrder.updateMany({
      where: {
        id,
        tenantId,
        ...(priorityChanged
          ? {
              priority: current.priority,
              status: current.status,
              completedAt: null,
            }
          : {}),
      },
      data: {
        ...data,
        ...(resolutionSla
          ? {
              resolutionSlaMinutes: resolutionSla.targetMinutes,
              resolutionDueAt: resolutionSla.dueAt,
            }
          : {}),
      },
    });
    if (updateResult.count !== 1) {
      throw new ServiceOrderDomainError("OPERATIONAL_CONFLICT");
    }
    const updated = await tx.serviceOrder.findUniqueOrThrow({
      where: { id, tenantId },
      select: serviceOrderRecordSelect,
    });
    await tx.serviceOrderEvent.create({
      data: {
        serviceOrderId: id,
        actorId,
        type: "OPERATIONAL_UPDATED",
        changedFields,
        previousPriority: changedFields.includes("priority") ? current.priority : null,
        newPriority: changedFields.includes("priority") ? updated.priority : null,
      },
    });
    return withResolutionSla(updated);
  });
}

export async function deleteServiceOrder(id: string, tenantId: string) {
  requireTenantId(tenantId);
  return prisma.serviceOrder.delete({ where: { id, tenantId } });
}

export async function listAssignableTechnicians(tenantId: string) {
  requireTenantId(tenantId);
  return prisma.user.findMany({
    where: { role: "TECHNICIAN", tenantId },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
}

export async function assignTechnician(
  id: string,
  technicianId: string | null,
  actorId: string,
  tenantId: string,
) {
  return prisma.$transaction(async (tx) => {
    await assertServiceOrderActor(tx, actorId, tenantId);
    const order = await tx.serviceOrder.findUnique({
      where: { id, tenantId },
      select: { id: true, technicianId: true },
    });
    if (!order) throw new ServiceOrderDomainError("SERVICE_ORDER_NOT_FOUND");

    if (technicianId) {
      const technician = await tx.user.findUnique({
        where: { id: technicianId, tenantId },
        select: { id: true, role: true },
      });
      if (!technician || technician.role !== "TECHNICIAN") {
        throw new ServiceOrderDomainError("TECHNICIAN_INVALID");
      }
    }

    if (order.technicianId === technicianId) {
      const unchanged = await tx.serviceOrder.findUniqueOrThrow({
        where: { id, tenantId },
        select: serviceOrderRecordSelect,
      });
      return withResolutionSla(unchanged);
    }

    const updated = await tx.serviceOrder.updateMany({
      where: { id, tenantId, technicianId: order.technicianId },
      data: { technicianId },
    });
    if (updated.count !== 1) {
      throw new ServiceOrderDomainError("ASSIGNMENT_CONFLICT");
    }

    await tx.serviceOrderEvent.create({
      data: {
        serviceOrderId: id,
        actorId,
        type: order.technicianId === null
          ? "TECHNICIAN_ASSIGNED"
          : technicianId === null
            ? "TECHNICIAN_UNASSIGNED"
            : "TECHNICIAN_REASSIGNED",
        previousTechnicianId: order.technicianId,
        newTechnicianId: technicianId,
      },
    });
    const result = await tx.serviceOrder.findUniqueOrThrow({
      where: { id, tenantId },
      select: serviceOrderRecordSelect,
    });
    return withResolutionSla(result);
  });
}

export async function updateServiceOrderStatus(
  id: string,
  status: ServiceOrderStatus,
  actor: ServiceOrderActor,
) {
  return prisma.$transaction(async (tx) => {
    await assertServiceOrderActor(tx, actor.userId, actor.tenantId);
    const order = await tx.serviceOrder.findFirst({
      where: { id, ...technicianScope(actor) },
      select: { id: true, status: true },
    });
    if (!order) throw new ServiceOrderDomainError("SERVICE_ORDER_NOT_FOUND");

    if (actor.role !== "ADMIN" && actor.role !== "TECHNICIAN") {
      throw new ServiceOrderDomainError("STATUS_FORBIDDEN");
    }

    if (!canTransitionServiceOrderStatus(actor.role, order.status, status)) {
      const isValidForAdmin = (
        SERVICE_ORDER_STATUS_TRANSITIONS[order.status] as readonly ServiceOrderStatus[]
      ).includes(status);
      throw new ServiceOrderDomainError(
        actor.role === "TECHNICIAN" && isValidForAdmin
          ? "STATUS_FORBIDDEN"
          : "INVALID_STATUS_TRANSITION",
      );
    }

    let completedAt: Date | null = null;
    if (status === "COMPLETED") {
      const technicianCondition = actor.role === "TECHNICIAN"
        ? Prisma.sql`AND "technicianId" = ${actor.userId}`
        : Prisma.empty;
      const rows = await tx.$queryRaw<Array<{ completedAt: Date }>>(Prisma.sql`
        UPDATE "ServiceOrder"
        SET
          "status" = 'COMPLETED'::"ServiceOrderStatus",
          "updatedAt" = clock_timestamp()
        WHERE "id" = ${id} AND "tenantId" = ${actor.tenantId}
          AND "status" = CAST(${order.status} AS "ServiceOrderStatus")
          AND "completedAt" IS NULL
          ${technicianCondition}
        RETURNING "completedAt"
      `);
      completedAt = rows[0]?.completedAt ?? null;
      if (!completedAt) throw new ServiceOrderDomainError("STATUS_CONFLICT");
    } else {
      const updated = await tx.serviceOrder.updateMany({
        where: { id, status: order.status, ...technicianScope(actor) },
        data: { status, completedAt: null },
      });
      if (updated.count !== 1) throw new ServiceOrderDomainError("STATUS_CONFLICT");
    }

    await tx.serviceOrderEvent.create({
      data: {
        serviceOrderId: id,
        actorId: actor.userId,
        type: "STATUS_CHANGED",
        previousStatus: order.status,
        newStatus: status,
        ...(completedAt ? { createdAt: completedAt } : {}),
      },
    });
    const result = await tx.serviceOrder.findUniqueOrThrow({
      where: { id, tenantId: actor.tenantId },
      select: serviceOrderRecordSelect,
    });
    return withResolutionSla(result);
  });
}

function technicianIdsFromEvents(events: Array<{
  previousTechnicianId: string | null;
  newTechnicianId: string | null;
}>) {
  return [...new Set(events.flatMap((event) => [
    event.previousTechnicianId,
    event.newTechnicianId,
  ]).filter((id): id is string => Boolean(id)))];
}

export async function listServiceOrderEvents(id: string, actor: ServiceOrderActor) {
  const order = await prisma.serviceOrder.findFirst({
    where: { id, ...technicianScope(actor) },
    select: { id: true },
  });
  if (!order) throw new ServiceOrderDomainError("SERVICE_ORDER_NOT_FOUND");

  const events = await prisma.serviceOrderEvent.findMany({
    where: { serviceOrderId: id, serviceOrder: { tenantId: actor.tenantId } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: internalEventSelect,
  });
  const technicians = await prisma.user.findMany({
    where: { tenantId: actor.tenantId, id: { in: technicianIdsFromEvents(events) } },
    select: { id: true, name: true },
  });
  const technicianNames = new Map(technicians.map((technician) => [technician.id, technician.name]));

  return events.map((event) => ({
    ...event,
    previousTechnician: event.previousTechnicianId
      ? { id: event.previousTechnicianId, name: technicianNames.get(event.previousTechnicianId) ?? "Técnico removido" }
      : null,
    newTechnician: event.newTechnicianId
      ? { id: event.newTechnicianId, name: technicianNames.get(event.newTechnicianId) ?? "Técnico removido" }
      : null,
  }));
}
