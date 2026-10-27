import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import app from "../../src/app.js";
import { INITIAL_TENANT } from "../../src/domain/tenant.js";
import { lockIdentityEmail } from "../../src/lib/identity-email.js";
import { normalizeDocument } from "../../src/lib/document.js";
import { createUser, updateUser } from "../../src/services/user.service.js";
import { createCustomer } from "../../src/services/customer.service.js";
import { requestCustomerRegistration, confirmCustomerRegistration } from "../../src/services/customer-registration.service.js";
import { loginUser, requestPasswordReset } from "../../src/services/auth.service.js";
import { requestCustomerAccountPasswordReset } from "../../src/services/customer-password-reset.service.js";
import { processEmailOutboxBatch } from "../../src/services/email-outbox.worker.js";
import { clearTestEmailOutbox, getTestEmailOutbox } from "../../src/services/email.service.js";
import { createFixtureUser, createFixtureCustomer, FIXTURE_PASSWORD } from "../helpers/fixtures.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";
import { connectTestClient, pid, waitForBlock } from "../helpers/postgres-concurrency.js";

beforeEach(async () => { await resetDatabase(); clearTestEmailOutbox(); });
const input = { name: "Identidade", email: "identidade@example.test", password: FIXTURE_PASSWORD, role: "ATTENDANT" as const };
async function otherTenant() { return testPrisma.tenant.create({ data: { name: "Empresa B", slug: "identidade-b" } }); }
async function token(tenantId: string) {
  const event = await testPrisma.emailOutbox.findFirstOrThrow({ where: { tenantId, type: "CUSTOMER_REGISTRATION_VERIFICATION", status: "PENDING" }, orderBy: { createdAt: "desc" } });
  const payload = event.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.token !== "string") throw new Error("Fixture sem token");
  return payload.token;
}

describe("identidade única dentro da empresa", () => {
  it.each(["_", "%"])("endereço com %s é identidade literal, não padrão SQL", async character => {
    await createUser({ ...input, email: "equipeXum@example.test" }, INITIAL_TENANT.id);
    const email = `equipe${character}um@example.test`;
    const literal = await createUser({ ...input, email }, INITIAL_TENANT.id);
    // '%' is rejected by the existing public Zod schema. Preserve that rule;
    // direct-service legacy lookups must still compare it literally.
    const session = await loginUser({ email: email.toUpperCase(), password: input.password }, INITIAL_TENANT);
    expect(session?.user.id).toBe(literal.id);
    const result = await request(app).post("/auth/login").set("x-tenant-slug", INITIAL_TENANT.slug)
      .send({ email: email.toUpperCase(), password: input.password }).expect(character === "%" ? 400 : 200);
    if (character === "_") expect(result.body.user.id).toBe(literal.id);
    await requestPasswordReset(email, INITIAL_TENANT);
    expect((await testPrisma.passwordResetToken.findFirstOrThrow()).userId).toBe(literal.id);
  });
  it.each(["orphan", "other-tenant", "changed-recipient"])("outbox impede ou rejeita vínculo %s sem alterar a identidade", async scenario => {
    const b = await otherTenant();
    await createUser(input, INITIAL_TENANT.id);
    await requestPasswordReset(input.email, INITIAL_TENANT);
    const event = await testPrisma.emailOutbox.findFirstOrThrow();
    if (scenario === "orphan") {
      await expect(testPrisma.$executeRaw`UPDATE "EmailOutbox" SET "tenantId"=NULL WHERE id=${event.id}`).rejects.toThrow();
      expect((await processEmailOutboxBatch()).sent).toBe(1);
      expect(getTestEmailOutbox()).toHaveLength(1);
      return;
    }
    await testPrisma.emailOutbox.update({ where: { id: event.id }, data: scenario === "changed-recipient"
      ? { recipient: "outro@example.test" } : { tenantId: b.id } });
    expect((await processEmailOutboxBatch()).skipped).toBe(1);
    expect(getTestEmailOutbox()).toHaveLength(0);
  });

  it("o banco impede conta órfã e a recuperação válida continua entregável", async () => {
    await requestCustomerRegistration(input, INITIAL_TENANT);
    await confirmCustomerRegistration(await token(INITIAL_TENANT.id), INITIAL_TENANT);
    const account = await testPrisma.customerAccount.findFirstOrThrow({ where: { tenantId: INITIAL_TENANT.id } });
    await requestCustomerAccountPasswordReset(input.email, INITIAL_TENANT);
    await expect(testPrisma.$executeRaw`UPDATE "CustomerAccount" SET "tenantId"=NULL WHERE id=${account.id}`).rejects.toThrow();
    const result = await processEmailOutboxBatch();
    expect(result.sent).toBe(1); expect(result.skipped).toBe(1);
    expect(getTestEmailOutbox()).toHaveLength(1);
  });

  it("permite e-mail idêntico entre empresas, rejeita caixa diferente na mesma e mantém ambas as senhas", async () => {
    const b = await otherTenant();
    const aUser = await createUser(input, INITIAL_TENANT.id);
    const bUser = await createUser({ ...input, password: "outra-senha123" }, b.id);
    expect(aUser.id).not.toBe(bUser.id);
    await expect(createFixtureUser("ADMIN", { email: input.email.toUpperCase() })).rejects.toMatchObject({ code: "P2002" });
    for (const [slug, password, id] of [[INITIAL_TENANT.slug, input.password, aUser.id], [b.slug, "outra-senha123", bUser.id]]) {
      const result = await request(app).post("/auth/login").set("x-tenant-slug", slug).send({ email: input.email.toUpperCase(), password }).expect(200);
      expect(result.body.user.id).toBe(id);
      expect(result.body.user.password).toBeUndefined();
    }
    await request(app).post("/auth/login").set("x-tenant-slug", b.slug).send({ email: input.email, password: input.password }).expect(401);
    await requestPasswordReset(input.email, INITIAL_TENANT);
    const outbox = await testPrisma.emailOutbox.findMany({ where: { type: "INTERNAL_PASSWORD_RESET" } });
    expect(outbox).toHaveLength(1); expect(outbox[0]?.tenantId).toBe(INITIAL_TENANT.id);
    expect(await testPrisma.passwordResetToken.count({ where: { userId: bUser.id } })).toBe(0);
  });

  it("serializa duas criações concorrentes, com erro de domínio e sem persistência parcial", async () => {
    const results = await Promise.allSettled([createUser(input, INITIAL_TENANT.id), createUser({ ...input, email: input.email.toUpperCase() }, INITIAL_TENANT.id)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { name: "IdentityEmailConflictError" } });
    expect(await testPrisma.user.count()).toBe(1);
  });

  it("edição e criação internas não podem colidir com CustomerAccount da mesma empresa", async () => {
    const b = await otherTenant();
    const customer = await createFixtureCustomer();
    await testPrisma.customerAccount.create({ data: { customerId: customer.id, tenantId: INITIAL_TENANT.id, email: input.email.toUpperCase(), passwordHash: "hash" } });
    await expect(createUser(input, INITIAL_TENANT.id)).rejects.toMatchObject({ name: "IdentityEmailConflictError" });
    const user = await createUser({ ...input, email: "antes@example.test" }, INITIAL_TENANT.id);
    await expect(updateUser(user.id, { email: input.email, name: "Não persistir" }, INITIAL_TENANT.id)).rejects.toMatchObject({ name: "IdentityEmailConflictError" });
    expect((await testPrisma.user.findUniqueOrThrow({ where: { id: user.id } })).name).toBe(input.name);
    expect(await createUser(input, b.id)).toMatchObject({ email: input.email });
  });

  it("cadastro/confirmacão de mesmo e-mail entre empresas cria contas distintas e recuperação seleciona a certa", async () => {
    const b = await otherTenant();
    for (const tenant of [INITIAL_TENANT, b]) {
      expect(await requestCustomerRegistration({ ...input, document: "123.456.789-00" }, tenant)).toBe(true);
      expect(await confirmCustomerRegistration(await token(tenant.id), tenant)).toBe("CONFIRMED");
      await request(app).post("/auth/customer/login").set("x-tenant-slug", tenant.slug).send({ email: input.email, password: input.password }).expect(200);
    }
    const accounts = await testPrisma.customerAccount.findMany({ where: { email: input.email } });
    expect(accounts).toHaveLength(2);
    await requestCustomerAccountPasswordReset(input.email, b);
    expect(await testPrisma.customerAccountPasswordResetToken.count({ where: { customerAccount: { tenantId: INITIAL_TENANT.id } } })).toBe(0);
    expect(await testPrisma.customerAccountPasswordResetToken.count({ where: { customerAccount: { tenantId: b.id } } })).toBe(1);
    await expect(testPrisma.customerAccount.create({ data: { customerId: (await createFixtureCustomer({ tenantId: b.id })).id, tenantId: b.id, email: input.email.toUpperCase(), passwordHash: "hash" } })).rejects.toMatchObject({ code: "P2002" });
  });

  it("índice de pending rejeita duplicata case-insensitive; pedidos concorrentes rotacionam uma única linha", async () => {
    await Promise.all([requestCustomerRegistration(input, INITIAL_TENANT), requestCustomerRegistration(input, INITIAL_TENANT)]);
    expect(await testPrisma.pendingCustomerRegistration.count()).toBe(1);
    expect(await testPrisma.pendingCustomerRegistrationToken.count()).toBe(1);
    await expect(testPrisma.pendingCustomerRegistration.create({ data: { tenantId: INITIAL_TENANT.id, email: input.email.toUpperCase(), name: input.name, passwordHash: "hash", expiresAt: new Date(Date.now() + 60000) } })).rejects.toMatchObject({ code: "P2002" });
  });

  it("corrida entre criação interna e confirmação usa o mesmo lock e nunca cria duas identidades", async () => {
    await requestCustomerRegistration(input, INITIAL_TENANT);
    const verification = await token(INITIAL_TENANT.id);
    await Promise.allSettled([createUser(input, INITIAL_TENANT.id), confirmCustomerRegistration(verification, INITIAL_TENANT)]);
    const users = await testPrisma.user.count({ where: { tenantId: INITIAL_TENANT.id, email: input.email } });
    const accounts = await testPrisma.customerAccount.count({ where: { tenantId: INITIAL_TENANT.id, email: input.email } });
    expect(users + accounts).toBe(1);
    expect(await testPrisma.customer.count()).toBe(accounts);
  });

  it("documentos formatados têm a mesma chave; contato não reserva identidade", async () => {
    const b = await otherTenant();
    expect(normalizeDocument("123.456.789-00")).toBe("12345678900");
    await createCustomer({ name: "A", document: "123.456.789-00", email: input.email }, INITIAL_TENANT.id);
    await createCustomer({ name: "B", document: "12345678900", email: input.email }, b.id);
    await expect(createCustomer({ name: "Duplicado", document: "12345678900" }, INITIAL_TENANT.id)).rejects.toMatchObject({ code: "P2002" });
    await expect(testPrisma.customer.create({ data: { name: "SQL formatado", tenantId: INITIAL_TENANT.id, document: "123/456/789-00" } })).rejects.toMatchObject({ code: "P2002" });
    expect(await createUser(input, INITIAL_TENANT.id)).toBeTruthy();
  });

  it("lock inclui tenant: outra empresa progride enquanto a mesma empresa aguarda", async () => {
    const b = await otherTenant();
    const gate = await connectTestClient(), observer = await connectTestClient();
    let waiting: Promise<unknown> | undefined;
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([INITIAL_TENANT.id, input.email])]);
      // Separate transaction obtains its PID before queuing on the real helper.
      let waiterPid!: number;
      let ready!: () => void;
      const started = new Promise<void>(resolve => { ready = resolve; });
      waiting = testPrisma.$transaction(async tx => {
        waiterPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        ready(); await lockIdentityEmail(tx, input.email.toUpperCase(), INITIAL_TENANT.id);
      }, { timeout: 10000 });
      await started;
      await waitForBlock(observer, waiterPid, await pid(gate));
      await testPrisma.$transaction(tx => lockIdentityEmail(tx, input.email, b.id), { timeout: 2000 });
      await gate.query("COMMIT"); await waiting;
    } finally { await gate.query("ROLLBACK"); await waiting; await Promise.all([gate.end(), observer.end()]); }
  }, 15000);
});
