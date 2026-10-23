import { vi } from "vitest";
import { INITIAL_TENANT } from "../../src/domain/tenant.js";

/**
 * A minimal hand-rolled Prisma mock covering only the methods this project
 * actually calls. Each test file resets/configures the relevant methods'
 * return values via mockResolvedValueOnce / mockImplementation as needed.
 *
 * We intentionally avoid a heavier "auto-mock the whole client" library
 * here — the project doesn't already depend on one, and the surface area
 * we call is small enough that hand-writing it is simpler and more
 * transparent than adding a new dependency for it.
 */
export const prismaMock = {
  tenant: { findUnique: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
  user: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  },
  customer: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  customerAccount: {
    count: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  customerAccountPasswordResetToken: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
  },
  customerSession: {
    updateMany: vi.fn(),
  },
  customerSessionRefreshToken: {
    updateMany: vi.fn(),
  },
  serviceOrder: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  },
  serviceOrderEvent: {
    findMany: vi.fn(),
    create: vi.fn(),
  },
  serviceOrderNote: {
    findMany: vi.fn(),
    create: vi.fn(),
    count: vi.fn(),
  },
  passwordResetToken: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    updateMany: vi.fn(),
  },
  refreshToken: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
};

export function resetPrismaMock() {
  for (const model of Object.values(prismaMock)) {
    if (typeof model === "function") {
      model.mockReset();
      continue;
    }
    for (const fn of Object.values(model)) {
      fn.mockReset();
    }
  }

  prismaMock.$transaction.mockImplementation(
    async (callback: (tx: typeof prismaMock) => unknown) => callback(prismaMock),
  );
  prismaMock.serviceOrderEvent.create.mockResolvedValue({});
  prismaMock.tenant.findUnique.mockResolvedValue({ ...INITIAL_TENANT, status: "ACTIVE" });
  prismaMock.user.count.mockResolvedValue(1);
  prismaMock.customerAccount.count.mockResolvedValue(1);
}
