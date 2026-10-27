import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../../src/app.js";
import { INITIAL_TENANT } from "../../src/domain/tenant.js";
import { hashPassword } from "../../src/lib/password.js";
import { clearTestEmailOutbox, getTestEmailOutbox } from "../../src/services/email.service.js";
import { processEmailOutboxBatch } from "../../src/services/email-outbox.worker.js";
import { createFixtureCustomer, createFixtureUser, FIXTURE_PASSWORD } from "../helpers/fixtures.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";

beforeEach(async () => { await resetDatabase(); clearTestEmailOutbox(); });

async function identities(kind: "internal" | "customer") {
  const other = await testPrisma.tenant.create({ data: { name: "Empresa B", slug: "empresa-b" } });
  if (kind === "internal") {
    const { user } = await createFixtureUser("ADMIN");
    return { other, email: user.email, id: user.id, base: "/auth", prefix: "", customer: null };
  }
  const customer = await createFixtureCustomer();
  const account = await testPrisma.customerAccount.create({ data: {
    tenantId: INITIAL_TENANT.id, customerId: customer.id,
    email: "cliente@example.com", passwordHash: await hashPassword(FIXTURE_PASSWORD),
    emailVerifiedAt: new Date(),
  } });
  return { other, email: account.email, id: account.id, base: "/auth/customer", prefix: "customer_", customer };
}

async function session(base: string, email: string) {
  const login = await request(app).post(`${base}/login`).set("x-tenant-slug", INITIAL_TENANT.slug)
    .send({ email, password: FIXTURE_PASSWORD });
  expect(login.status).toBe(200);
  const headers = login.headers["set-cookie"];
  const cookies = typeof headers === "string" ? [headers] : headers ?? [];
  const cookie = cookies.map((value: string) => value.split(";")[0]).join("; ");
  const prefix = base === "/auth" ? "" : "customer_";
  const csrf = cookies.find((value: string) => value.startsWith(`${prefix}csrf_token=`))
    ?.split(";")[0].split("=")[1];
  const access = cookies.find((value: string) => value.startsWith(`${prefix}access_token=`))
    ?.split(";")[0].split("=")[1];
  if (!csrf || !access) throw new Error("Cookies de sessão ausentes");
  return { cookie, csrf, access };
}

describe.each(["internal", "customer"] as const)("autenticação tenant-aware: %s", (kind) => {
  it("inclui tenant no JWT e mantém login, refresh e logout no contexto correto", async () => {
    const identity = await identities(kind);
    const auth = await session(identity.base, identity.email);
    expect(jwt.decode(auth.access)).toMatchObject({ tenantId: INITIAL_TENANT.id });
    expect((await request(app).get(`${identity.base}/me`).set("Cookie", auth.cookie)
      .set("x-tenant-slug", INITIAL_TENANT.slug)).status).toBe(200);
    const refreshed = await request(app).post(`${identity.base}/refresh`)
      .set("Cookie", auth.cookie).set("x-csrf-token", auth.csrf)
      .set("x-tenant-slug", INITIAL_TENANT.slug);
    expect(refreshed.status).toBe(200);
    expect((await request(app).post(`${identity.base}/logout`).set("Cookie", auth.cookie)
      .set("x-csrf-token", auth.csrf).set("x-tenant-slug", INITIAL_TENANT.slug)).status).toBe(204);
  });

  it("rejeita login em outra empresa e não cria sessão", async () => {
    const identity = await identities(kind);
    expect((await request(app).post(`${identity.base}/login`).set("x-tenant-slug", identity.other.slug)
      .send({ email: identity.email, password: FIXTURE_PASSWORD })).status).toBe(401);
    expect(await testPrisma.refreshToken.count()).toBe(0);
    expect(await testPrisma.customerSession.count()).toBe(0);
  });

  it("rejeita token A no contexto B e impede refresh ou logout de revogar a sessão A", async () => {
    const identity = await identities(kind);
    const auth = await session(identity.base, identity.email);
    const me = await request(app).get(`${identity.base}/me`).set("Cookie", auth.cookie)
      .set("x-tenant-slug", identity.other.slug);
    expect(me.status).toBe(401);
    expect((await request(app).post(`${identity.base}/refresh`).set("Cookie", auth.cookie)
      .set("x-csrf-token", auth.csrf).set("x-tenant-slug", identity.other.slug)).status).toBe(401);
    expect((await request(app).post(`${identity.base}/logout`).set("Cookie", auth.cookie)
      .set("x-csrf-token", auth.csrf).set("x-tenant-slug", identity.other.slug)).status).toBe(204);
    expect((await request(app).post(`${identity.base}/refresh`).set("Cookie", auth.cookie)
      .set("x-csrf-token", auth.csrf).set("x-tenant-slug", INITIAL_TENANT.slug)).status).toBe(200);
  });

  it("bloqueia login, refresh e sessão previamente emitida após suspensão", async () => {
    const identity = await identities(kind);
    const auth = await session(identity.base, identity.email);
    await testPrisma.tenant.update({ where: { id: INITIAL_TENANT.id }, data: { status: "SUSPENDED" } });
    try {
      for (const path of ["login", "refresh"]) {
        expect((await request(app).post(`${identity.base}/${path}`).set("Cookie", auth.cookie)
          .set("x-csrf-token", auth.csrf).set("x-tenant-slug", INITIAL_TENANT.slug)
          .send({ email: identity.email, password: FIXTURE_PASSWORD })).status).toBe(403);
      }
      expect((await request(app).get(`${identity.base}/me`).set("Cookie", auth.cookie)
        .set("x-tenant-slug", INITIAL_TENANT.slug)).status).toBe(403);
    } finally {
      await testPrisma.tenant.update({ where: { id: INITIAL_TENANT.id }, data: { status: "ACTIVE" } });
    }
  });

  it("impede remover tenant e continua recusando login por empresa inconsistente", async () => {
    const identity = await identities(kind);
    if (kind === "internal") await expect(testPrisma.$executeRaw`UPDATE "User" SET "tenantId"=NULL WHERE id=${identity.id}`).rejects.toThrow();
    else await expect(testPrisma.$executeRaw`UPDATE "CustomerAccount" SET "tenantId"=NULL WHERE id=${identity.id}`).rejects.toThrow();
    expect((await request(app).post(`${identity.base}/login`).set("x-tenant-slug", INITIAL_TENANT.slug)
      .send({ email: identity.email, password: FIXTURE_PASSWORD })).status).toBe(200);
    if (identity.customer) {
      await expect(testPrisma.customerAccount.update({ where: { id: identity.id }, data: { tenantId: identity.other.id } })).rejects.toThrow();
      expect((await request(app).post(`${identity.base}/login`).set("x-tenant-slug", identity.other.slug)
        .send({ email: identity.email, password: FIXTURE_PASSWORD })).status).toBe(401);
    }
  });

  it("não enumera identidade de outra empresa e valida tenant no consumo do reset", async () => {
    const identity = await identities(kind);
    const wrong = await request(app).post(`${identity.base}/forgot-password`)
      .set("x-tenant-slug", identity.other.slug).send({ email: identity.email });
    const absent = await request(app).post(`${identity.base}/forgot-password`)
      .set("x-tenant-slug", identity.other.slug).send({ email: "ausente@example.com" });
    expect(wrong.status).toBe(202); expect(wrong.body).toEqual(absent.body);
    expect(await testPrisma.emailOutbox.count()).toBe(0);
    await request(app).post(`${identity.base}/forgot-password`).set("x-tenant-slug", INITIAL_TENANT.slug)
      .send({ email: identity.email }).expect(202);
    const outbox = await testPrisma.emailOutbox.findFirstOrThrow();
    const payload = outbox.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.token !== "string") throw new Error("Token de teste ausente");
    expect(outbox.tenantId).toBe(INITIAL_TENANT.id);
    expect(payload.tenantSlug).toBe(INITIAL_TENANT.slug);
    await processEmailOutboxBatch();
    const email = getTestEmailOutbox().at(-1);
    const link = kind === "internal" ? email?.passwordResetUrl : email?.customerPasswordResetUrl;
    expect(link && new URL(link).pathname).toBe(kind === "internal"
      ? `/empresa/${INITIAL_TENANT.slug}/resetar-senha`
      : `/empresa/${INITIAL_TENANT.slug}/customer/reset-password`);
    const body = { token: payload.token, password: "nova-senha-segura123", passwordConfirmation: "nova-senha-segura123" };
    await request(app).post(`${identity.base}/reset-password`).set("x-tenant-slug", identity.other.slug).send(body).expect(400);
    await request(app).post(`${identity.base}/reset-password`).set("x-tenant-slug", INITIAL_TENANT.slug).send(body).expect(200);
  });
});

describe("resolução e validação do contexto", () => {
  it.each([[undefined, 400], ["inexistente", 404], ["../os-system", 400]] as const)(
    "rejeita slug %s", async (slug, status) => {
      const call = request(app).post("/auth/login");
      if (slug) call.set("x-tenant-slug", slug);
      expect((await call.send({ email: "admin@example.com", password: FIXTURE_PASSWORD })).status).toBe(status);
    },
  );

  it.each([undefined, "invalido", "00000000-0000-4000-8000-000000000099"])(
    "rejeita JWT com tenant ausente, malformado ou divergente: %s", async (tenantId) => {
      const { user } = await createFixtureUser("ADMIN");
      const token = jwt.sign({ sub: user.id, role: "ADMIN", ...(tenantId ? { tenantId } : {}) }, process.env.JWT_ACCESS_SECRET!, { algorithm: "HS256" });
      await request(app).get("/auth/me").set("Cookie", `access_token=${token}`)
        .set("x-tenant-slug", INITIAL_TENANT.slug).expect(401);
    },
  );

  it("revalida o vínculo da identidade depois de emitir o token", async () => {
    const identity = await identities("internal");
    const auth = await session(identity.base, identity.email);
    await testPrisma.user.update({ where: { id: identity.id }, data: { tenantId: identity.other.id } });
    await request(app).get("/auth/me").set("Cookie", auth.cookie).set("x-tenant-slug", INITIAL_TENANT.slug).expect(401);
  });

  it("revalida o papel interno depois de emitir o token", async () => {
    const identity = await identities("internal");
    const auth = await session(identity.base, identity.email);
    await testPrisma.user.update({ where: { id: identity.id }, data: { role: "TECHNICIAN" } });
    await request(app).get("/auth/me").set("Cookie", auth.cookie).set("x-tenant-slug", INITIAL_TENANT.slug).expect(401);
  });

  it("o banco impede separar Customer e conta, preservando a sessão da empresa correta", async () => {
    const identity = await identities("customer");
    const auth = await session(identity.base, identity.email);
    if (!identity.customer) throw new Error("Cliente de teste ausente");
    await expect(testPrisma.customer.update({ where: { id: identity.customer.id }, data: { tenantId: identity.other.id } })).rejects.toThrow();
    await request(app).get("/auth/customer/me").set("Cookie", auth.cookie).set("x-tenant-slug", INITIAL_TENANT.slug).expect(200);
    await request(app).post("/auth/customer/refresh").set("Cookie", auth.cookie)
      .set("x-csrf-token", auth.csrf).set("x-tenant-slug", INITIAL_TENANT.slug).expect(200);
  });

  it.each([undefined, "invalido", "00000000-0000-4000-8000-000000000099"])(
    "rejeita JWT do portal com tenant inválido: %s", async (tenantId) => {
      const identity = await identities("customer");
      const auth = await session(identity.base, identity.email);
      const claims = jwt.decode(auth.access);
      if (!claims || typeof claims === "string") throw new Error("JWT de teste ausente");
      const token = jwt.sign({ sub: claims.sub, sid: claims.sid, principalType: "CUSTOMER_ACCOUNT", ...(tenantId ? { tenantId } : {}) }, process.env.JWT_ACCESS_SECRET!, { algorithm: "HS256" });
      await request(app).get("/auth/customer/me").set("Cookie", `customer_access_token=${token}`)
        .set("x-tenant-slug", INITIAL_TENANT.slug).expect(401);
    },
  );
});
