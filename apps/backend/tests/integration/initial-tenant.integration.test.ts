import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { INITIAL_TENANT } from "../../src/domain/tenant.js";
import { verifyPassword } from "../../src/lib/password.js";
import { seedInitialTenantAndAdmin } from "../../src/services/initial-tenant.service.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";

beforeEach(async () => {
  await resetDatabase();
});

// Divergence scenarios intentionally change the initial identity in this test
// database. Restore the migration baseline for the remaining integration files.
afterEach(async () => {
  await resetDatabase();
  await testPrisma.tenant.deleteMany();
  await testPrisma.tenant.create({ data: { ...INITIAL_TENANT } });
});

describe("seed da empresa inicial", () => {
  it("cria a empresa inicial quando UUID e slug estão ausentes", async () => {
    await testPrisma.tenant.delete({ where: { id: INITIAL_TENANT.id } });
    const result = await seedInitialTenantAndAdmin(testPrisma, {
      email: "principal@example.com",
      password: "senha-principal123",
    });
    expect(result.tenant).toMatchObject(INITIAL_TENANT);
    expect(result.admin.tenantId).toBe(INITIAL_TENANT.id);
    expect(await testPrisma.tenant.count()).toBe(1);
  });

  it("localiza a empresa inicial e cria seu administrador principal", async () => {
    const result = await seedInitialTenantAndAdmin(testPrisma, {
      email: "principal@example.com",
      password: "senha-principal123",
    });

    expect(result.tenant).toMatchObject(INITIAL_TENANT);
    expect(result.admin).toMatchObject({
      tenantId: INITIAL_TENANT.id,
      role: "ADMIN",
      isPrimaryAdmin: true,
    });
  });

  it("é idempotente para a empresa e o administrador iniciais", async () => {
    const first = await seedInitialTenantAndAdmin(testPrisma, {
      email: "principal@example.com",
      password: "senha-principal123",
    });
    const second = await seedInitialTenantAndAdmin(testPrisma, {
      email: "principal-atualizado@example.com",
      password: "senha-atualizada123",
    });

    expect(second.tenant.id).toBe(first.tenant.id);
    expect(second.admin.id).toBe(first.admin.id);
    expect(second.admin.email).toBe("principal-atualizado@example.com");
    expect(await verifyPassword(second.admin.password, "senha-atualizada123")).toBe(true);
    expect(await testPrisma.tenant.count({ where: { slug: INITIAL_TENANT.slug } })).toBe(1);
  });

  it.each(["slug de outro UUID", "UUID com outro slug"] as const)(
    "rejeita %s sem alterar a empresa ou as credenciais do administrador",
    async (scenario) => {
      await testPrisma.tenant.delete({ where: { id: INITIAL_TENANT.id } });
      const tenant = await testPrisma.tenant.create({
        data: scenario === "slug de outro UUID"
          ? { name: "Empresa divergente", slug: INITIAL_TENANT.slug }
          : { ...INITIAL_TENANT, slug: "empresa-divergente" },
      });
      const admin = await testPrisma.user.create({
        data: {
          name: "Administrador existente",
          email: "existente@example.com",
          password: "hash-preexistente-que-nao-pode-mudar",
          tenantId: tenant.id,
          role: "ADMIN",
          isPrimaryAdmin: true,
        },
      });

      await expect(seedInitialTenantAndAdmin(testPrisma, {
        email: "substituto@example.com",
        password: "senha-substituta123",
      })).rejects.toMatchObject({ code: "INITIAL_TENANT_IDENTITY_CONFLICT" });

      expect(await testPrisma.user.findUnique({ where: { id: admin.id } })).toEqual(admin);
      expect(await testPrisma.tenant.findMany()).toEqual([tenant]);
      expect(await testPrisma.user.count()).toBe(1);
    },
  );

  it("serializa dois seeds concorrentes quando a empresa ainda não existe", async () => {
    await testPrisma.tenant.delete({ where: { id: INITIAL_TENANT.id } });
    const input = { email: "principal@example.com", password: "senha-principal123" };
    const [first, second] = await Promise.all([
      seedInitialTenantAndAdmin(testPrisma, input),
      seedInitialTenantAndAdmin(testPrisma, input),
    ]);
    expect(first.tenant.id).toBe(second.tenant.id);
    expect(first.admin.id).toBe(second.admin.id);
    expect(await testPrisma.tenant.count()).toBe(1);
    expect(await testPrisma.user.count()).toBe(1);
  });
});
