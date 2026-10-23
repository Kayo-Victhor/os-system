import type { PrismaClient, Tenant } from "../generated/prisma/client.js";
import { INITIAL_TENANT } from "../domain/tenant.js";
import { bootstrapPrimaryAdmin } from "./admin-bootstrap.service.js";

export class InitialTenantIdentityError extends Error {
  readonly code = "INITIAL_TENANT_IDENTITY_CONFLICT";

  constructor() {
    super("O UUID e o slug da empresa inicial não correspondem à identidade esperada.");
    this.name = "InitialTenantIdentityError";
  }
}

export async function seedInitialTenantAndAdmin(
  prisma: PrismaClient,
  input: { email: string; password: string },
) {
  return prisma.$transaction(async (tx) => {
    // Serialize seed executions even when the initial row does not exist yet.
    // The prefix separates this lock from the shared identity e-mail locks.
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${`initial-tenant:${INITIAL_TENANT.id}`}, 0)
      )::text AS lock
    `;
    const matches = await tx.$queryRaw<Tenant[]>`
      SELECT * FROM "Tenant"
      WHERE "id" = ${INITIAL_TENANT.id} OR "slug" = ${INITIAL_TENANT.slug}
      FOR UPDATE
    `;
    if (matches.some((tenant) => (
      tenant.id !== INITIAL_TENANT.id || tenant.slug !== INITIAL_TENANT.slug
    ))) {
      throw new InitialTenantIdentityError();
    }

    const tenant = matches[0] ?? await tx.tenant.create({
      data: {
        id: INITIAL_TENANT.id,
        name: INITIAL_TENANT.name,
        slug: INITIAL_TENANT.slug,
        status: "ACTIVE",
      },
    });
    const admin = await bootstrapPrimaryAdmin(tx, {
      tenantId: tenant.id,
      ...input,
    });
    return { tenant, admin };
  });
}
