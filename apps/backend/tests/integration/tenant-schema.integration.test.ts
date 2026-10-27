import { beforeEach, describe, expect, it } from "vitest";

import { INITIAL_TENANT } from "../../src/domain/tenant.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";

beforeEach(async () => {
  await resetDatabase();
});

describe("fundação do schema multi-tenant", () => {
  it("mantém a empresa inicial e as seis relações obrigatórias", async () => {
    expect(await testPrisma.tenant.findUnique({ where: { id: INITIAL_TENANT.id } }))
      .toMatchObject(INITIAL_TENANT);

    const columns = await testPrisma.$queryRaw<Array<{
      tableName: string;
      isNullable: string;
    }>>`
      SELECT table_name AS "tableName", is_nullable AS "isNullable"
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND column_name = 'tenantId'
      ORDER BY table_name
    `;
    expect(columns).toEqual([
      { tableName: "Customer", isNullable: "NO" },
      { tableName: "CustomerAccount", isNullable: "NO" },
      { tableName: "EmailOutbox", isNullable: "NO" },
      { tableName: "PendingCustomerRegistration", isNullable: "NO" },
      { tableName: "ServiceOrder", isNullable: "NO" },
      { tableName: "User", isNullable: "NO" },
    ]);
  });

  it("impede administrador principal sem empresa", async () => {
    await expect(testPrisma.$executeRaw`INSERT INTO "User" (id,name,email,password,role,"isPrimaryAdmin","tenantId","updatedAt")
      VALUES ('principal-sem-empresa','Administrador inválido','principal-sem-empresa@example.com','test-hash','ADMIN',true,NULL,now())`).rejects.toThrow();
  });

  it.each(["ADMIN", "ATTENDANT", "TECHNICIAN"] as const)(
    "valida o papel %s para administrador principal no PostgreSQL",
    async (role) => {
      const data = {
        name: "Integridade do administrador",
        email: "integridade@example.com",
        password: "hash-irrelevante-para-a-constraint",
        role,
        tenantId: INITIAL_TENANT.id,
      };
      if (role === "ADMIN") {
        expect(await testPrisma.user.create({ data: { ...data, isPrimaryAdmin: true } }))
          .toMatchObject({ role: "ADMIN", isPrimaryAdmin: true });
      } else {
        await expect(testPrisma.user.create({ data: { ...data, isPrimaryAdmin: true } }))
          .rejects.toThrow("User_primary_admin_requires_admin_role_check");
        expect(await testPrisma.user.count()).toBe(0);
      }
    },
  );

  it.each(["ADMIN", "ATTENDANT", "TECHNICIAN"] as const)(
    "permite %s quando isPrimaryAdmin=false",
    async (role) => {
      expect(await testPrisma.user.create({
        data: {
          name: "Usuário interno",
          email: "interno@example.com",
          password: "hash-irrelevante-para-a-constraint",
          role,
          isPrimaryAdmin: false,
          tenantId: INITIAL_TENANT.id,
        },
      })).toMatchObject({ role, isPrimaryAdmin: false });
    },
  );

  it("impede rebaixar o papel de um administrador principal por SQL", async () => {
    const admin = await testPrisma.user.create({
      data: {
        name: "Administrador",
        email: "principal@example.com",
        password: "hash-irrelevante-para-a-constraint",
        role: "ADMIN",
        isPrimaryAdmin: true,
        tenantId: INITIAL_TENANT.id,
      },
    });
    await expect(testPrisma.user.update({
      where: { id: admin.id },
      data: { role: "ATTENDANT" },
    })).rejects.toThrow("User_primary_admin_requires_admin_role_check");
    expect(await testPrisma.user.findUnique({ where: { id: admin.id } }))
      .toMatchObject({ role: "ADMIN", isPrimaryAdmin: true });
  });
});
