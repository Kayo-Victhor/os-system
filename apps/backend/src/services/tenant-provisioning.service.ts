import { Prisma, type PrismaClient } from "../generated/prisma/client.js";
import { tenantProvisioningSchema } from "../domain/tenant.js";
import {
  AdminBootstrapError,
  bootstrapPrimaryAdmin,
} from "./admin-bootstrap.service.js";

export type TenantProvisioningErrorCode =
  | "INVALID_INPUT"
  | "SLUG_CONFLICT"
  | "IDENTITY_CONFLICT";

export class TenantProvisioningError extends Error {
  constructor(
    public readonly code: TenantProvisioningErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TenantProvisioningError";
  }
}

export async function provisionTenant(
  prisma: PrismaClient,
  input: unknown,
) {
  const parsed = tenantProvisioningSchema.safeParse(input);
  if (!parsed.success) {
    throw new TenantProvisioningError(
      "INVALID_INPUT",
      parsed.error.issues[0]?.message ?? "Dados de provisionamento inválidos",
    );
  }

  return prisma.$transaction(async (tx) => {
    const existingTenant = await tx.tenant.findUnique({
      where: { slug: parsed.data.slug },
      select: { id: true },
    });
    if (existingTenant) {
      throw new TenantProvisioningError(
        "SLUG_CONFLICT",
        "Já existe uma empresa com este slug.",
      );
    }

    let tenant;
    try {
      tenant = await tx.tenant.create({
        data: {
          name: parsed.data.name,
          slug: parsed.data.slug,
          status: "ACTIVE",
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError
        && error.code === "P2002"
      ) {
        throw new TenantProvisioningError(
          "SLUG_CONFLICT",
          "Já existe uma empresa com este slug.",
        );
      }
      throw error;
    }

    try {
      const admin = await bootstrapPrimaryAdmin(tx, {
        tenantId: tenant.id,
        email: parsed.data.adminEmail,
        password: parsed.data.adminPassword,
      });
      return {
        tenant,
        admin: {
          id: admin.id,
          name: admin.name,
          email: admin.email,
          role: admin.role,
          isPrimaryAdmin: admin.isPrimaryAdmin,
        },
      };
    } catch (error) {
      if (error instanceof AdminBootstrapError && error.code === "IDENTITY_CONFLICT") {
        throw new TenantProvisioningError(
          "IDENTITY_CONFLICT",
          "O e-mail do administrador já pertence a outra identidade.",
        );
      }
      throw error;
    }
  });
}
