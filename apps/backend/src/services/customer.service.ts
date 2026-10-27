import { requireTenantId } from "../lib/tenant-scope.js";
import { prisma } from "../lib/prisma.js";
import { normalizeDocument } from "../lib/document.js";
import type { CreateCustomerInput } from "../schemas/customer.schema.js";
import type { Prisma } from "../generated/prisma/client.js";

const customerAccountStatusSelect = {
  status: true,
} satisfies Prisma.CustomerAccountSelect;

function customerWithAccount(tenantId: string) {
  requireTenantId(tenantId);
  return {
    customerAccount: { where: { tenantId }, select: customerAccountStatusSelect },
  } satisfies Prisma.CustomerInclude;
}

interface LockedCustomer {
  id: string;
}

interface LockedCustomerAccount {
  id: string;
  status: "ACTIVE" | "SUSPENDED";
  tenantId: string | null;
}

export type CustomerLifecycleErrorCode =
  | "CUSTOMER_NOT_FOUND"
  | "ACCOUNT_NOT_FOUND"
  | "SERVICE_ORDER_HISTORY_EXISTS";

export class CustomerLifecycleError extends Error {
  constructor(public readonly code: CustomerLifecycleErrorCode) {
    super(code);
    this.name = "CustomerLifecycleError";
  }
}

async function lockCustomer(
  tx: Prisma.TransactionClient,
  customerId: string,
  tenantId: string,
): Promise<LockedCustomer> {
  requireTenantId(tenantId);
  const [customer] = await tx.$queryRaw<LockedCustomer[]>`
    SELECT "id"
    FROM "Customer"
    WHERE "id" = ${customerId} AND "tenantId" = ${tenantId}
      AND NOT EXISTS (
        SELECT 1 FROM "CustomerAccount" account
        WHERE account."customerId" = "Customer"."id"
          AND account."tenantId" IS DISTINCT FROM ${tenantId}
      )
    FOR UPDATE
  `;
  if (!customer) throw new CustomerLifecycleError("CUSTOMER_NOT_FOUND");
  return customer;
}

async function lockCustomerAccount(
  tx: Prisma.TransactionClient,
  customerId: string,
  tenantId: string,
): Promise<LockedCustomerAccount | null> {
  const [account] = await tx.$queryRaw<LockedCustomerAccount[]>`
    SELECT "id", "status", "tenantId"
    FROM "CustomerAccount"
    WHERE "customerId" = ${customerId}
      AND EXISTS (
        SELECT 1 FROM "Customer" customer
        WHERE customer."id" = ${customerId} AND customer."tenantId" = ${tenantId}
      )
    FOR UPDATE
  `;
  // Recheck after locking: a direct concurrent change to a legacy nullable
  // account must not turn a missing scoped result into an implicit CASCADE.
  if (account && account.tenantId !== tenantId) {
    throw new CustomerLifecycleError("CUSTOMER_NOT_FOUND");
  }
  return account ?? null;
}

async function invalidateCustomerAccountSecurity(
  tx: Prisma.TransactionClient,
  customerAccountId: string,
  now: Date,
  tenantId: string,
) {
  await tx.customerAccountPasswordResetToken.deleteMany({
    where: { customerAccountId, customerAccount: { tenantId } },
  });
  await tx.customerSessionRefreshToken.updateMany({
    where: {
      consumedAt: null,
      customerSession: { customerAccountId, customerAccount: { tenantId } },
    },
    data: { consumedAt: now },
  });
  await tx.customerSession.updateMany({
    where: { customerAccountId, customerAccount: { tenantId }, revokedAt: null },
    data: { revokedAt: now },
  });
}

export async function createCustomer(data: CreateCustomerInput, tenantId: string) {
  return prisma.customer.create({
    data: { ...data, ...(data.document ? { document: normalizeDocument(data.document) } : {}), tenantId },
    include: customerWithAccount(tenantId),
  });
}

export interface ListCustomersFilters {
  page: number;
  limit: number;
  search?: string;
}

function customerSearchWhere(search?: string): Prisma.CustomerWhereInput {
  return search
    ? {
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          { email: { contains: search, mode: "insensitive" } },
          { document: { contains: search, mode: "insensitive" } },
        ],
      }
    : {};
}

async function findCustomers(
  where: Prisma.CustomerWhereInput,
  filters: ListCustomersFilters,
  tenantId: string,
) {
  const [items, total] = await prisma.$transaction([
    prisma.customer.findMany({
      where,
      include: customerWithAccount(tenantId),
      skip: (filters.page - 1) * filters.limit,
      take: filters.limit,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }),
    prisma.customer.count({ where }),
  ]);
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
}

export async function listCustomers(filters: ListCustomersFilters, tenantId: string) {
  return findCustomers({ ...customerSearchWhere(filters.search), tenantId }, filters, tenantId);
}

export async function listCustomersForTechnician(
  technicianId: string,
  filters: ListCustomersFilters,
  tenantId: string,
) {
  return findCustomers({
    ...customerSearchWhere(filters.search),
    tenantId,
    serviceOrders: { some: { technicianId, tenantId } },
  }, filters, tenantId);
}

export async function getCustomerById(id: string, tenantId: string) {
  return prisma.customer.findUnique({
    where: { id, tenantId },
    include: customerWithAccount(tenantId),
  });
}

export async function getCustomerByIdForTechnician(id: string, technicianId: string, tenantId: string) {
  return prisma.customer.findFirst({
    where: {
      id,
      tenantId,
      serviceOrders: { some: { technicianId, tenantId } },
    },
    include: customerWithAccount(tenantId),
  });
}

export async function updateCustomer(
  id: string,
  data: Partial<CreateCustomerInput>,
  tenantId: string,
) {
  return prisma.customer.update({
    where: { id, tenantId },
    data: { ...data, ...(data.document ? { document: normalizeDocument(data.document) } : {}) },
    include: customerWithAccount(tenantId),
  });
}

export async function deleteCustomer(id: string, tenantId: string) {
  return prisma.$transaction(async (tx) => {
    await lockCustomer(tx, id, tenantId);
    const serviceOrderCount = await tx.serviceOrder.count({
      where: { customerId: id, tenantId },
    });
    if (serviceOrderCount > 0) {
      throw new CustomerLifecycleError("SERVICE_ORDER_HISTORY_EXISTS");
    }

    const account = await lockCustomerAccount(tx, id, tenantId);
    if (account) {
      await invalidateCustomerAccountSecurity(tx, account.id, new Date(), tenantId);
    }

    return tx.customer.delete({ where: { id, tenantId } });
  });
}

export async function setCustomerAccountStatus(
  customerId: string,
  status: "ACTIVE" | "SUSPENDED",
  tenantId: string,
) {
  return prisma.$transaction(async (tx) => {
    await lockCustomer(tx, customerId, tenantId);
    const account = await lockCustomerAccount(tx, customerId, tenantId);
    if (!account) throw new CustomerLifecycleError("ACCOUNT_NOT_FOUND");

    if (status === "SUSPENDED") {
      await invalidateCustomerAccountSecurity(tx, account.id, new Date(), tenantId);
    }

    return tx.customerAccount.update({
      where: { id: account.id, tenantId },
      data: { status },
      select: customerAccountStatusSelect,
    });
  });
}

export async function deleteCustomerAccount(customerId: string, tenantId: string) {
  return prisma.$transaction(async (tx) => {
    await lockCustomer(tx, customerId, tenantId);
    const account = await lockCustomerAccount(tx, customerId, tenantId);
    if (!account) throw new CustomerLifecycleError("ACCOUNT_NOT_FOUND");

    await invalidateCustomerAccountSecurity(tx, account.id, new Date(), tenantId);
    await tx.customerAccount.delete({ where: { id: account.id, tenantId } });
  });
}

export async function anonymizeCustomer(customerId: string, tenantId: string) {
  return prisma.$transaction(async (tx) => {
    await lockCustomer(tx, customerId, tenantId);
    const account = await lockCustomerAccount(tx, customerId, tenantId);

    if (account) {
      await invalidateCustomerAccountSecurity(tx, account.id, new Date(), tenantId);
      await tx.customerAccount.delete({ where: { id: account.id, tenantId } });
    }

    return tx.customer.update({
      where: { id: customerId, tenantId },
      data: {
        name: `Cliente anonimizado (${customerId.slice(0, 8)})`,
        email: null,
        phone: null,
        document: null,
        address: null,
      },
      include: customerWithAccount(tenantId),
    });
  });
}
