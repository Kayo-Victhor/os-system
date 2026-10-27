import { z } from "zod";
import type { Prisma } from "../generated/prisma/client.js";
import { lockIdentityEmail } from "../lib/identity-email.js";
import { identityEmailFilter } from "../lib/email.js";
import { hashPassword } from "../lib/password.js";
import { passwordSchema } from "../schemas/user.schema.js";

const LEGACY_BOOTSTRAP_ADMIN_EMAIL = "admin@os-system.local";

export type AdminBootstrapErrorCode =
  | "INVALID_EMAIL"
  | "INVALID_PASSWORD"
  | "INVALID_TENANT"
  | "MULTIPLE_PRIMARY_ADMINS"
  | "IDENTITY_CONFLICT"
  | "INVALID_LEGACY_ADMIN"
  | "AMBIGUOUS_EXISTING_ADMIN";

export class AdminBootstrapError extends Error {
  constructor(
    public readonly code: AdminBootstrapErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AdminBootstrapError";
  }
}

export async function bootstrapPrimaryAdmin(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; email: string; password: string },
) {
  if (!z.string().email().safeParse(input.email).success) {
    throw new AdminBootstrapError(
      "INVALID_EMAIL",
      "ADMIN_EMAIL precisa conter um e-mail válido para executar o seed.",
    );
  }

  if (!passwordSchema.safeParse(input.password).success) {
    throw new AdminBootstrapError(
      "INVALID_PASSWORD",
      "SEED_ADMIN_PASSWORD precisa atender aos requisitos de senha para executar o seed.",
    );
  }

  if (!z.string().uuid().safeParse(input.tenantId).success) {
    throw new AdminBootstrapError(
      "INVALID_TENANT",
      "A empresa do administrador principal é inválida.",
    );
  }

  const email = await lockIdentityEmail(tx, input.email, input.tenantId);
  const primaryAdmins = await tx.user.findMany({
    where: { tenantId: input.tenantId, isPrimaryAdmin: true },
    select: { id: true, email: true },
  });

  if (primaryAdmins.length > 1) {
    throw new AdminBootstrapError(
      "MULTIPLE_PRIMARY_ADMINS",
      "Foram encontrados múltiplos administradores principais para a empresa.",
    );
  }

  const configuredEmailUser = await tx.user.findFirst({
    where: { tenantId: input.tenantId, email: identityEmailFilter(email) },
    select: { id: true, role: true },
  });
  const configuredEmailCustomer = await tx.customerAccount.findFirst({
    where: { tenantId: input.tenantId, email: identityEmailFilter(email) },
    select: { id: true },
  });
  if (configuredEmailCustomer) {
    throw new AdminBootstrapError(
      "IDENTITY_CONFLICT",
      "ADMIN_EMAIL já pertence a outra identidade.",
    );
  }

  const password = await hashPassword(input.password);
  const data = {
    email,
    password,
    role: "ADMIN" as const,
    isPrimaryAdmin: true,
  };

  if (primaryAdmins[0]) {
    const primaryAdmin = primaryAdmins[0];
    if (configuredEmailUser && configuredEmailUser.id !== primaryAdmin.id) {
      throw new AdminBootstrapError(
        "IDENTITY_CONFLICT",
        "ADMIN_EMAIL já pertence a outra conta.",
      );
    }

    return tx.user.update({ where: { id: primaryAdmin.id }, data });
  }

  const legacyBootstrap = await tx.user.findFirst({
    where: {
      email: LEGACY_BOOTSTRAP_ADMIN_EMAIL,
      tenantId: input.tenantId,
    },
    select: { id: true, role: true },
  });

  if (legacyBootstrap) {
    if (legacyBootstrap.role !== "ADMIN") {
      throw new AdminBootstrapError(
        "INVALID_LEGACY_ADMIN",
        "O administrador bootstrap legado não possui role ADMIN.",
      );
    }
    if (configuredEmailUser && configuredEmailUser.id !== legacyBootstrap.id) {
      throw new AdminBootstrapError(
        "IDENTITY_CONFLICT",
        "ADMIN_EMAIL já pertence a outra conta.",
      );
    }

    return tx.user.update({ where: { id: legacyBootstrap.id }, data });
  }

  const existingAdmins = await tx.user.findMany({
    where: { tenantId: input.tenantId, role: "ADMIN" },
    select: { id: true },
  });

  if (existingAdmins.length > 0) {
    throw new AdminBootstrapError(
      "AMBIGUOUS_EXISTING_ADMIN",
      "Não foi possível identificar com segurança o administrador bootstrap existente.",
    );
  }

  if (configuredEmailUser) {
    throw new AdminBootstrapError(
      "IDENTITY_CONFLICT",
      "ADMIN_EMAIL já pertence a uma conta que não é administradora.",
    );
  }

  return tx.user.create({
    data: {
      name: "Administrador",
      tenantId: input.tenantId,
      ...data,
    },
  });
}
