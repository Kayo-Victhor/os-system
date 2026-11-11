import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/lib/prisma.js", async () => {
  const { prismaMock } = await import("./helpers/prisma-mock.js");
  return { prisma: prismaMock };
});
import { prismaMock, resetPrismaMock } from "./helpers/prisma-mock.js";
import { listUsers } from "../src/services/user.service.js";
import { listCustomers } from "../src/services/customer.service.js";
import { listServiceOrders } from "../src/services/service-order.service.js";
import { getOperationalReport } from "../src/services/report.service.js";
import { listCustomerServiceOrders, listCustomerServiceOrderEvents } from "../src/services/customer-auth.service.js";

beforeEach(resetPrismaMock);
describe("serviços recusam contexto ausente em runtime, sem filtros undefined", () => {
  it.each([undefined, null, "", "empresa-inválida"])("falha fechada para tenant %s", async (invalid) => {
    const tenantId = invalid as unknown as string;
    const operations = [
      () => listUsers({}, tenantId),
      () => listCustomers({ page: 1, limit: 10 }, tenantId),
      () => listServiceOrders({ page: 1, limit: 10 }, { userId: "actor", role: "ADMIN", tenantId }),
      () => getOperationalReport({ startDate: "2026-10-01", endDate: "2026-10-26" }, tenantId),
      () => listCustomerServiceOrders("customer", tenantId),
      () => listCustomerServiceOrderEvents("customer", "order", tenantId),
    ];
    for (const operation of operations) await expect(operation()).rejects.toThrow("Contexto de empresa inválido");
    expect(prismaMock.user.findMany).not.toHaveBeenCalled();
    expect(prismaMock.customer.findMany).not.toHaveBeenCalled();
    expect(prismaMock.serviceOrder.findMany).not.toHaveBeenCalled();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});
