import { beforeEach, describe, expect, it } from "vitest";

import {
  provisionTenant,
  TenantProvisioningError,
} from "../../src/services/tenant-provisioning.service.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";
import { createFixtureCustomer, createFixtureUser } from "../helpers/fixtures.js";

beforeEach(async () => {
  await resetDatabase();
});

const validInput = {
  name: "Empresa Exemplo",
  slug: "empresa-exemplo",
  adminEmail: "ADMIN@EXAMPLE.COM",
  adminPassword: "senha-segura123",
};

describe("provisionamento manual de empresa", () => {
  it("cria empresa e administrador principal na mesma operação", async () => {
    const result = await provisionTenant(testPrisma, {
      ...validInput,
      slug: "EMPRESA-EXEMPLO",
    });

    expect(result.tenant).toMatchObject({
      name: "Empresa Exemplo",
      slug: "empresa-exemplo",
      status: "ACTIVE",
    });
    expect(result.admin).toMatchObject({
      email: "admin@example.com",
      role: "ADMIN",
      isPrimaryAdmin: true,
    });
    expect(await testPrisma.user.findUnique({ where: { id: result.admin.id } }))
      .toMatchObject({ tenantId: result.tenant.id });
  });

  it("resolve colisão concorrente de slug sem deixar dados parciais", async () => {
    const results = await Promise.allSettled([
      provisionTenant(testPrisma, validInput),
      provisionTenant(testPrisma, {
        ...validInput,
        adminEmail: "outro-admin@example.com",
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      reason: { code: "SLUG_CONFLICT" },
    });
    expect(await testPrisma.tenant.count({ where: { slug: validInput.slug } })).toBe(1);
    expect(await testPrisma.user.count({
      where: { tenant: { slug: validInput.slug } },
    })).toBe(1);
  });

  it("rejeita slug duplicado sem alterar a empresa existente", async () => {
    const first = await provisionTenant(testPrisma, validInput);

    await expect(provisionTenant(testPrisma, {
      ...validInput,
      adminEmail: "outro-admin@example.com",
    })).rejects.toMatchObject<TenantProvisioningError>({ code: "SLUG_CONFLICT" });
    expect(await testPrisma.tenant.count({ where: { slug: validInput.slug } })).toBe(1);
    expect(await testPrisma.user.count({ where: { tenantId: first.tenant.id } })).toBe(1);
  });

  it.each([
    ["slug com espaços", { ...validInput, slug: "slug com espaços" }],
    ["slug reservado", { ...validInput, slug: "admin" }],
    ["nome ausente", { ...validInput, name: "" }],
    ["e-mail inválido", { ...validInput, adminEmail: "invalido" }],
    ["senha curta", { ...validInput, adminPassword: "curta" }],
  ])("rejeita entrada inválida: %s", async (_case, input) => {
    await expect(provisionTenant(testPrisma, input))
      .rejects.toMatchObject<TenantProvisioningError>({ code: "INVALID_INPUT" });
  });

  it("rejeita conflito de identidade e reverte a empresa", async () => {
    await createFixtureUser("ATTENDANT", { email: "admin@example.com" });

    await expect(provisionTenant(testPrisma, validInput))
      .rejects.toMatchObject<TenantProvisioningError>({ code: "IDENTITY_CONFLICT" });
    expect(await testPrisma.tenant.findUnique({ where: { slug: validInput.slug } })).toBeNull();
  });

  it("rejeita User existente com diferença de caixa em outra empresa", async () => {
    const { user } = await createFixtureUser("ATTENDANT", {
      email: "AdMiN@Example.COM",
    });
    await expect(provisionTenant(testPrisma, validInput))
      .rejects.toMatchObject({ code: "IDENTITY_CONFLICT" });
    expect(await testPrisma.tenant.findUnique({ where: { slug: validInput.slug } })).toBeNull();
    expect(await testPrisma.user.findMany()).toEqual([user]);
  });

  it("rejeita CustomerAccount existente com diferença de caixa em outra empresa", async () => {
    const customer = await createFixtureCustomer();
    const account = await testPrisma.customerAccount.create({
      data: {
        customerId: customer.id,
        tenantId: customer.tenantId,
        email: "AdMiN@Example.COM",
        passwordHash: "hash-preexistente",
      },
    });
    await expect(provisionTenant(testPrisma, validInput))
      .rejects.toMatchObject({ code: "IDENTITY_CONFLICT" });
    expect(await testPrisma.tenant.findUnique({ where: { slug: validInput.slug } })).toBeNull();
    expect(await testPrisma.user.count()).toBe(0);
    expect(await testPrisma.customerAccount.findMany()).toEqual([account]);
  });

  it("permite somente uma identidade em duas empresas provisionadas concorrentemente", async () => {
    const slugs = ["empresa-primeira", "empresa-segunda"];
    const results = await Promise.allSettled([
      provisionTenant(testPrisma, { ...validInput, slug: slugs[0] }),
      provisionTenant(testPrisma, {
        ...validInput,
        slug: slugs[1],
        adminEmail: "admin@example.com",
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected"))
      .toMatchObject({ reason: { code: "IDENTITY_CONFLICT" } });
    const tenants = await testPrisma.tenant.findMany({ where: { slug: { in: slugs } } });
    expect(tenants).toHaveLength(1);
    expect(await testPrisma.user.findMany({
      select: { tenantId: true, email: true, isPrimaryAdmin: true },
    })).toEqual([{
      tenantId: tenants[0].id,
      email: "admin@example.com",
      isPrimaryAdmin: true,
    }]);
  });

  it("reverte a empresa se a criação do administrador falhar", async () => {
    await testPrisma.$executeRawUnsafe(`
      CREATE FUNCTION test_reject_provisioned_admin() RETURNS trigger AS $$
      BEGIN
        IF NEW."isPrimaryAdmin" = true THEN
          RAISE EXCEPTION 'forced admin failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_reject_provisioned_admin_trigger
      BEFORE INSERT ON "User"
      FOR EACH ROW EXECUTE FUNCTION test_reject_provisioned_admin();
    `);

    try {
      await expect(provisionTenant(testPrisma, validInput)).rejects.toThrow("forced admin failure");
      expect(await testPrisma.tenant.findUnique({ where: { slug: validInput.slug } })).toBeNull();
      expect(await testPrisma.user.findUnique({ where: { email: "admin@example.com" } })).toBeNull();
    } finally {
      await testPrisma.$executeRawUnsafe(`
        DROP TRIGGER IF EXISTS test_reject_provisioned_admin_trigger ON "User";
        DROP FUNCTION IF EXISTS test_reject_provisioned_admin();
      `);
    }
  });
});
