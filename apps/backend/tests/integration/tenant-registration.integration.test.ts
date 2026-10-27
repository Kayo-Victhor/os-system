import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import app from "../../src/app.js";
import { INITIAL_TENANT } from "../../src/domain/tenant.js";
import { confirmCustomerRegistration } from "../../src/services/customer-registration.service.js";
import { clearTestEmailOutbox, getTestEmailOutbox } from "../../src/services/email.service.js";
import { processEmailOutboxBatch } from "../../src/services/email-outbox.worker.js";
import { assertTestDatabase, resetDatabase, testPrisma } from "../helpers/test-db.js";

const registration = { name: "Cliente da Empresa", email: "cadastro.tenant@example.com", password: "senha-segura-123" };

beforeEach(async () => { await resetDatabase(); clearTestEmailOutbox(); });
afterEach(async () => {
  vi.restoreAllMocks();
  await testPrisma.tenant.update({ where: { id: INITIAL_TENANT.id }, data: { status: "ACTIVE" } });
});

async function createPending() {
  await request(app).post("/auth/customer/register").set("x-tenant-slug", INITIAL_TENANT.slug)
    .send(registration).expect(202);
  const pending = await testPrisma.pendingCustomerRegistration.findFirstOrThrow({ where: { email: registration.email } });
  const event = await testPrisma.emailOutbox.findFirstOrThrow({ where: { recipient: registration.email } });
  const payload = event.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.token !== "string") {
    throw new Error("Token de teste ausente");
  }
  return { pending, event, token: payload.token };
}

function confirm(token: string, slug: string = INITIAL_TENANT.slug) {
  return request(app).post("/auth/customer/register/confirm").set("x-tenant-slug", slug).send({ token });
}

describe("cadastro público com empresa explícita", () => {
  it("mantém tenant em pending, outbox, link, cliente e conta e permite login", async () => {
    const { pending, event, token } = await createPending();
    expect(pending.tenantId).toBe(INITIAL_TENANT.id);
    expect(event.tenantId).toBe(pending.tenantId);
    expect(event.payload).toMatchObject({ tenantSlug: INITIAL_TENANT.slug });
    await processEmailOutboxBatch();
    const link = getTestEmailOutbox().at(-1)?.customerRegistrationUrl;
    expect(link && new URL(link).pathname).toBe(`/empresa/${INITIAL_TENANT.slug}/confirmar-cadastro`);
    await confirm(token).expect(200);
    const account = await testPrisma.customerAccount.findFirstOrThrow({ where: { email: registration.email }, include: { customer: true } });
    expect(account.tenantId).toBe(pending.tenantId);
    expect(account.customer.tenantId).toBe(pending.tenantId);
    await request(app).post("/auth/customer/login").set("x-tenant-slug", INITIAL_TENANT.slug)
      .send({ email: registration.email, password: registration.password }).expect(200);
  });

  it.each(["/auth/register", "/auth/customer/register", "/auth/customer/register/resend", "/auth/customer/register/confirm"])(
    "recusa a rota %s sem contexto e não cria órfãos", async (path) => {
      await request(app).post(path).send(registration).expect(400);
      expect(await testPrisma.pendingCustomerRegistration.count()).toBe(0);
      expect(await testPrisma.pendingCustomerRegistrationToken.count()).toBe(0);
      expect(await testPrisma.emailOutbox.count()).toBe(0);
      expect(await testPrisma.customer.count()).toBe(0);
      expect(await testPrisma.customerAccount.count()).toBe(0);
    },
  );

  it("recusa empresa inexistente", async () => {
    await request(app).post("/auth/customer/register").set("x-tenant-slug", "nao-existe")
      .send(registration).expect(404);
    expect(await testPrisma.pendingCustomerRegistration.count()).toBe(0);
    expect(await testPrisma.emailOutbox.count()).toBe(0);
  });

  it("recusa empresa suspensa antes do cadastro", async () => {
    await testPrisma.tenant.update({ where: { id: INITIAL_TENANT.id }, data: { status: "SUSPENDED" } });
    await request(app).post("/auth/customer/register").set("x-tenant-slug", INITIAL_TENANT.slug)
      .send(registration).expect(403);
    expect(await testPrisma.pendingCustomerRegistration.count()).toBe(0);
    expect(await testPrisma.emailOutbox.count()).toBe(0);
  });

  it("o banco impede tornar pending órfão e preserva a confirmação do vínculo válido", async () => {
    const { pending, token } = await createPending();
    await expect(testPrisma.$executeRaw`UPDATE "PendingCustomerRegistration" SET "tenantId"=NULL WHERE id=${pending.id}`).rejects.toThrow();
    expect((await testPrisma.pendingCustomerRegistration.findUniqueOrThrow({ where: { id: pending.id } })).tenantId).toBe(INITIAL_TENANT.id);
    expect(await testPrisma.emailOutbox.count()).toBe(1);
    expect(await testPrisma.pendingCustomerRegistration.count()).toBe(1);
    expect(await testPrisma.pendingCustomerRegistration.count({ where: { tenantId: INITIAL_TENANT.id } })).toBe(1);
    expect(await testPrisma.customer.count()).toBe(0);
    expect(await testPrisma.customerAccount.count()).toBe(0);
    expect((await processEmailOutboxBatch()).sent).toBe(1);
    expect(getTestEmailOutbox()).toHaveLength(1);
    await confirm(token).expect(200);
    expect((await testPrisma.customerAccount.findFirstOrThrow()).tenantId).toBe(INITIAL_TENANT.id);
  });

  it("suspensão entre solicitação e confirmação impede consumo e envio", async () => {
    const { pending, token } = await createPending();
    await testPrisma.tenant.update({ where: { id: INITIAL_TENANT.id }, data: { status: "SUSPENDED" } });
    await confirm(token).expect(403);
    expect(await confirmCustomerRegistration(token, INITIAL_TENANT)).toBe("INVALID");
    expect(await testPrisma.pendingCustomerRegistration.findUnique({ where: { id: pending.id } })).not.toBeNull();
    expect(await testPrisma.customer.count()).toBe(0);
    expect(await testPrisma.customerAccount.count()).toBe(0);
    expect((await processEmailOutboxBatch()).skipped).toBe(1);
    expect(getTestEmailOutbox()).toHaveLength(0);
  });

  it("não permite confirmar, reivindicar ou reenviar cadastro de outra empresa", async () => {
    const { pending, event, token } = await createPending();
    const other = await testPrisma.tenant.create({ data: { name: "Outra Empresa", slug: "outra-empresa" } });
    await confirm(token, other.slug).expect(400);
    const repeat = await request(app).post("/auth/customer/register").set("x-tenant-slug", other.slug).send({ ...registration, name: "Outro Nome", tenantId: other.id });
    const absent = await request(app).post("/auth/customer/register/resend").set("x-tenant-slug", other.slug).send({ email: "ausente@example.com" });
    const resend = await request(app).post("/auth/customer/register/resend").set("x-tenant-slug", other.slug).send({ email: pending.email });
    expect(repeat.status).toBe(202); expect(repeat.body).toEqual(absent.body); expect(resend.body).toEqual(absent.body);
    expect(await testPrisma.pendingCustomerRegistration.findUnique({ where: { id: pending.id } })).toEqual(pending);
    expect(await testPrisma.emailOutbox.findUnique({ where: { id: event.id } })).toEqual(event);
    expect(await testPrisma.emailOutbox.count()).toBe(3);
    expect(await testPrisma.pendingCustomerRegistration.count({ where: { tenantId: other.id } })).toBe(1);
    await confirm(token).expect(200);
  });

  it("ignora tenantId arbitrário no payload de cadastro e confirmação", async () => {
    const other = await testPrisma.tenant.create({ data: { name: "Outra Empresa", slug: "outra-empresa" } });
    await request(app).post("/auth/customer/register").set("x-tenant-slug", INITIAL_TENANT.slug)
      .send({ ...registration, tenantId: other.id }).expect(202);
    const event = await testPrisma.emailOutbox.findFirstOrThrow();
    const payload = event.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.token !== "string") throw new Error("Token de teste ausente");
    await request(app).post("/auth/customer/register/confirm").set("x-tenant-slug", INITIAL_TENANT.slug)
      .send({ token: payload.token, tenantId: other.id }).expect(200);
    expect((await testPrisma.customerAccount.findFirstOrThrow()).tenantId).toBe(INITIAL_TENANT.id);
    expect((await testPrisma.customer.findFirstOrThrow()).tenantId).toBe(INITIAL_TENANT.id);
  });

  it("serializa pedidos simultâneos com o mesmo e-mail em empresas distintas", async () => {
    const other = await testPrisma.tenant.create({ data: { name: "Outra Empresa", slug: "outra-empresa" } });
    const responses = await Promise.all([INITIAL_TENANT.slug, other.slug].map(slug =>
      request(app).post("/auth/customer/register").set("x-tenant-slug", slug).send(registration)));
    expect(responses.map(response => response.status)).toEqual([202, 202]);
    expect(await testPrisma.pendingCustomerRegistration.count()).toBe(2);
    expect(await testPrisma.pendingCustomerRegistrationToken.count()).toBe(2);
    expect(await testPrisma.emailOutbox.count()).toBe(2);
    for (const tenant of [INITIAL_TENANT, other]) {
      const pending = await testPrisma.pendingCustomerRegistration.findFirstOrThrow({ where: { tenantId: tenant.id } });
      const event = await testPrisma.emailOutbox.findFirstOrThrow({ where: { tenantId: tenant.id } });
      expect(event.tenantId).toBe(pending.tenantId);
      expect(event.payload).toMatchObject({ tenantSlug: tenant.slug });
    }
  });

  it.each(["register", "register/resend"])("serializa confirmação concorrente com %s sem identidade parcial", async (path) => {
    const { token } = await createPending();
    const [confirmation, repeated] = await Promise.all([
      confirm(token),
      request(app).post(`/auth/customer/${path}`).set("x-tenant-slug", INITIAL_TENANT.slug)
        .send(path === "register" ? registration : { email: registration.email }),
    ]);
    expect([200, 400]).toContain(confirmation.status);
    expect(repeated.status).toBe(202);
    if (confirmation.status === 400) {
      const event = await testPrisma.emailOutbox.findFirstOrThrow({ where: { status: "PENDING" } });
      const payload = event.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.token !== "string") throw new Error("Token de teste ausente");
      await confirm(payload.token).expect(200);
    }
    expect(await testPrisma.customer.count()).toBe(1);
    expect(await testPrisma.customerAccount.count()).toBe(1);
    expect(await testPrisma.pendingCustomerRegistration.count()).toBe(0);
  });

  it("reverte Customer, conta e consumo quando a inserção da conta falha no banco", async () => {
    const { pending, token } = await createPending();
    assertTestDatabase();
    await testPrisma.$executeRawUnsafe(`
      CREATE FUNCTION test_reject_registered_account() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'forced registration failure'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_reject_registered_account_trigger
      BEFORE INSERT ON "CustomerAccount"
      FOR EACH ROW EXECUTE FUNCTION test_reject_registered_account();
    `);
    try {
      await expect(confirmCustomerRegistration(token, INITIAL_TENANT)).rejects.toThrow("forced registration failure");
      expect(await testPrisma.customer.count()).toBe(0);
      expect(await testPrisma.customerAccount.count()).toBe(0);
      expect(await testPrisma.pendingCustomerRegistration.findUnique({ where: { id: pending.id } })).toEqual(pending);
      expect(await testPrisma.pendingCustomerRegistrationToken.count()).toBe(1);
    } finally {
      await testPrisma.$executeRawUnsafe(`
        DROP TRIGGER IF EXISTS test_reject_registered_account_trigger ON "CustomerAccount";
        DROP FUNCTION IF EXISTS test_reject_registered_account();
      `);
    }
    await confirm(token).expect(200);
  });
});
