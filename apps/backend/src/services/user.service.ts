import { requireTenantId } from "../lib/tenant-scope.js";
import { prisma } from "../lib/prisma.js";
import { hashPassword } from "../lib/password.js";
import { lockIdentityEmail } from "../lib/identity-email.js";
import { identityEmailFilter } from "../lib/email.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { CreateUserInput, UpdateUserInput } from "../schemas/user.schema.js";

export const INTERNAL_USER_ROLES = ["ADMIN", "ATTENDANT", "TECHNICIAN"] as const;
export type InternalUserRole = (typeof INTERNAL_USER_ROLES)[number];

export class IdentityEmailConflictError extends Error {
  constructor() {
    super("IDENTITY_EMAIL_CONFLICT");
    this.name = "IdentityEmailConflictError";
  }
}

async function assertIdentityEmailAvailable(
  tx: Prisma.TransactionClient,
  email: string,
  tenantId: string,
  excludingUserId?: string,
) {
  const [user, customerAccount] = await Promise.all([
    tx.user.findFirst({
      where: {
        tenantId,
        email: identityEmailFilter(email),
        ...(excludingUserId ? { id: { not: excludingUserId } } : {}),
      },
      select: { id: true },
    }),
    tx.customerAccount.findFirst({
      where: { tenantId, email: identityEmailFilter(email) },
      select: { id: true },
    }),
  ]);

  if (user || customerAccount) throw new IdentityEmailConflictError();
}

export async function createUser(data: CreateUserInput, tenantId: string) {
  requireTenantId(tenantId);
  const passwordHash = await hashPassword(data.password);
  return prisma.$transaction(async (tx) => {
    const email = await lockIdentityEmail(tx, data.email, tenantId);
    await assertIdentityEmailAvailable(tx, email, tenantId);

    return tx.user.create({
      data: {
        name: data.name,
        email,
        password: passwordHash,
        role: data.role,
        isPrimaryAdmin: false,
        tenantId,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isPrimaryAdmin: true,
        createdAt: true,
        updatedAt: true
      }
    });
  });
}

export async function listUsers(filters: { role?: InternalUserRole }, tenantId: string) {
  requireTenantId(tenantId);
  return prisma.user.findMany({
    where: { tenantId, ...(filters.role ? { role: filters.role } : {}) },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      isPrimaryAdmin: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: {
      createdAt: "desc",
    },
  });
}

export async function getUserById(id: string, tenantId: string) {
  requireTenantId(tenantId);
  const user = await prisma.user.findUnique({
    where: { id, tenantId },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      isPrimaryAdmin: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  return user && INTERNAL_USER_ROLES.includes(user.role as InternalUserRole)
    ? user
    : null;
}

export async function updateUser(id: string, data: UpdateUserInput, tenantId: string) {
  requireTenantId(tenantId);
  const requestedEmail = data.email;
  if (!requestedEmail) {
    return prisma.user.update({
      where: { id, tenantId },
      data,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isPrimaryAdmin: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  return prisma.$transaction(async (tx) => {
    const email = await lockIdentityEmail(tx, requestedEmail, tenantId);
    await assertIdentityEmailAvailable(tx, email, tenantId, id);

    return tx.user.update({
      where: { id, tenantId },
      data: { ...data, email },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isPrimaryAdmin: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  });
}

export async function countAdmins(excludingUserId: string | undefined, tenantId: string) {
  requireTenantId(tenantId);
  return prisma.user.count({
    where: {
      tenantId,
      role: "ADMIN",
      ...(excludingUserId ? { id: { not: excludingUserId } } : {}),
    },
  });
}

export async function deleteUser(id: string, tenantId: string) {
  requireTenantId(tenantId);
  await prisma.user.delete({ where: { id, tenantId } });
}

export function primaryAdminUpdateError(
  actorId: string | undefined,
  target: { id: string; isPrimaryAdmin: boolean },
  requestedRole: InternalUserRole | undefined,
): string | null {
  if (!target.isPrimaryAdmin) return null;
  if (actorId !== target.id) return "Apenas o administrador principal pode editar sua própria conta.";
  if (requestedRole && requestedRole !== "ADMIN") {
    return "O administrador principal não pode deixar de ser administrador.";
  }
  return null;
}

export function primaryAdminDeleteError(target: { isPrimaryAdmin: boolean }): string | null {
  return target.isPrimaryAdmin
    ? "O administrador principal não pode ser excluído."
    : null;
}
