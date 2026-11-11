import { beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import request from "supertest";
import app from "../../src/app.js";
import { signCustomerAccessToken } from "../../src/lib/tokens.js";
import { authAs } from "../helpers/auth.js";
import { createFixtureCustomer, createFixtureServiceOrder, createFixtureUser } from "../helpers/fixtures.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";

async function company(slug: string) {
  const tenant = await testPrisma.tenant.create({ data: { name: slug, slug } });
  const { user: admin } = await createFixtureUser("ADMIN", { tenantId: tenant.id });
  const { user: technician } = await createFixtureUser("TECHNICIAN", { tenantId: tenant.id });
  const { user: attendant } = await createFixtureUser("ATTENDANT", { tenantId: tenant.id });
  const customer = await createFixtureCustomer({ tenantId: tenant.id });
  const order = await createFixtureServiceOrder({
    customerId: customer.id, createdById: admin.id, technicianId: technician.id, tenantId: tenant.id,
    title: "Atendimento comum", priority: "HIGH",
  });
  return { tenant, admin, technician, attendant, customer, order };
}
let a: Awaited<ReturnType<typeof company>>;
let b: Awaited<ReturnType<typeof company>>;
function call(method: "get" | "post" | "patch" | "delete", path: string, owner = a, actor = owner.admin) {
  const session = authAs(actor.id, actor.role, owner.tenant.id);
  return request(app)[method](path).set("x-tenant-slug", owner.tenant.slug)
    .set("Cookie", session.cookie).set("x-csrf-token", session.csrfHeader);
}
beforeEach(async () => {
  await resetDatabase();
  a = await company("empresa-a");
  b = await company("empresa-b");
});

describe("operações isoladas por empresa", () => {
  it("isola usuários, técnicos e clientes, inclusive pesquisa e totais", async () => {
    for (const owner of [a, b]) {
      const users = await call("get", "/users", owner).expect(200);
      expect(users.body.map((u: { id: string }) => u.id).sort())
        .toEqual([owner.admin.id, owner.technician.id, owner.attendant.id].sort());
      expect(JSON.stringify(users.body)).not.toMatch(/password|passwordHash|tokenHash/);
      const techs = await call("get", "/service-orders/technicians", owner).expect(200);
      expect(techs.body).toEqual([{ id: owner.technician.id, name: owner.technician.name }]);
      const customers = await call("get", "/customers?search=Customer", owner).expect(200);
      expect(customers.body.pagination.total).toBe(1);
      expect(customers.body.items.map((c: { id: string }) => c.id)).toEqual([owner.customer.id]);
    }
  });

  it.each(["users", "customers", "service-orders"] as const)("UUID conhecido não permite consultar %s de B", async (resource) => {
    const ids = { users: b.technician.id, customers: b.customer.id, "service-orders": b.order.id };
    await call("get", `/${resource}/${ids[resource]}`).expect(404);
  });

  it.each(["patch", "delete"] as const)("%s de usuário/cliente/ordem de B não altera nenhum registro", async (method) => {
    const user = await testPrisma.user.findUniqueOrThrow({ where: { id: b.technician.id } });
    for (const [path, body] of [
      [`/users/${b.technician.id}`, { name: "Intruso" }],
      [`/customers/${b.customer.id}`, { name: "Intruso" }],
      [`/service-orders/${b.order.id}`, { title: "Intruso" }],
    ] as const) {
      await call(method, path).send(method === "patch" ? body : {}).expect(404);
    }
    expect(await testPrisma.user.findUnique({ where: { id: b.technician.id } })).toEqual(user);
    expect(await testPrisma.customer.findUnique({ where: { id: b.customer.id } })).toEqual(b.customer);
    expect(await testPrisma.serviceOrder.findUnique({ where: { id: b.order.id } })).toEqual(b.order);
    expect(await testPrisma.serviceOrderEvent.count()).toBe(0);
  });

  it.each(["account/status", "account", "anonymize"])("lifecycle %s não alcança cliente B", async (suffix) => {
    const method = suffix === "account/status" ? "patch" : suffix === "account" ? "delete" : "post";
    await call(method, `/customers/${b.customer.id}/${suffix}`)
      .send(suffix === "account/status" ? { status: "SUSPENDED" } : {}).expect(404);
    expect(await testPrisma.customer.findUnique({ where: { id: b.customer.id } })).toEqual(b.customer);
  });

  it("propaga tenant do contexto na criação, rejeita cliente externo e não persiste parcialmente", async () => {
    const customer = await call("post", "/customers").send({ name: "Novo cliente" }).expect(201);
    expect(customer.body.tenantId).toBe(a.tenant.id);
    const user = await call("post", "/users").send({ name: "Novo técnico", email: "novo@example.test", password: "senha-segura123", role: "TECHNICIAN" }).expect(201);
    expect((await testPrisma.user.findUniqueOrThrow({ where: { id: user.body.id } })).tenantId).toBe(a.tenant.id);
    const valid = { title: "Ordem nova", description: "Descrição", customerId: a.customer.id };
    const created = await call("post", "/service-orders", a, a.attendant).send(valid).expect(201);
    expect((await testPrisma.serviceOrder.findUniqueOrThrow({ where: { id: created.body.id } })).tenantId).toBe(a.tenant.id);
    const before = await testPrisma.serviceOrder.count();
    const eventsBefore = await testPrisma.serviceOrderEvent.count();
    await call("post", "/service-orders").send({ ...valid, customerId: b.customer.id }).expect(400);
    await call("post", "/service-orders").send({ ...valid, tenantId: b.tenant.id }).expect(400);
    expect(await testPrisma.serviceOrder.count()).toBe(before);
    expect(await testPrisma.serviceOrderEvent.count()).toBe(eventsBefore);
  });

  it("permite repetir identidade/documento entre empresas sem alterar dados de B", async () => {
    await call("post", "/users").send({ name: "Duplicado", email: b.admin.email, password: "senha-segura123", role: "ADMIN" }).expect(201);
    await call("post", "/customers").send({ name: "Duplicado", document: b.customer.document }).expect(201);
    expect(await testPrisma.user.count()).toBe(7);
    expect(await testPrisma.customer.count()).toBe(3);
    expect(await testPrisma.user.findUnique({ where: { id: b.admin.id } })).toEqual(b.admin);
    expect(await testPrisma.customer.findUnique({ where: { id: b.customer.id } })).toEqual(b.customer);
  });

  it("não conta administrador de B para permitir rebaixar o último administrador de A", async () => {
    await call("patch", `/users/${a.admin.id}`).send({ role: "TECHNICIAN" }).expect(409);
    expect((await testPrisma.user.findUniqueOrThrow({ where: { id: a.admin.id } })).role).toBe("ADMIN");
  });

  it("rejeita atribuição externa, reatribuição, remoção e cancelamento de OS externa", async () => {
    await call("patch", `/service-orders/${a.order.id}/technician`).send({ technicianId: b.technician.id }).expect(400);
    for (const technicianId of [a.technician.id, null]) {
      await call("patch", `/service-orders/${b.order.id}/technician`).send({ technicianId }).expect(404);
    }
    await call("patch", `/service-orders/${b.order.id}/status`).send({ status: "CANCELLED" }).expect(404);
    expect(await testPrisma.serviceOrder.findUnique({ where: { id: b.order.id } })).toEqual(b.order);
    await call("patch", `/service-orders/${a.order.id}/technician`).send({ technicianId: null }).expect(200);
    expect((await testPrisma.serviceOrder.findUniqueOrThrow({ where: { id: a.order.id } })).technicianId).toBeNull();
  });

  it("isola eventos e notas; técnico continua restrito à ordem atribuída", async () => {
    await call("post", `/service-orders/${a.order.id}/notes`, a, a.technician).send({ content: "Nota A" }).expect(201);
    await call("patch", `/service-orders/${a.order.id}/status`, a, a.technician).send({ status: "IN_PROGRESS" }).expect(200);
    for (const suffix of ["notes", "events"]) {
      await call("get", `/service-orders/${b.order.id}/${suffix}`).expect(404);
    }
    await call("post", `/service-orders/${b.order.id}/notes`).send({ content: "Intrusão" }).expect(404);
    const notes = await call("get", `/service-orders/${a.order.id}/notes`).expect(200);
    expect(notes.body.pagination.total).toBe(1);
    expect(notes.body.items[0].author.id).toBe(a.technician.id);
    const events = await call("get", `/service-orders/${a.order.id}/events`).expect(200);
    expect(events.body).toHaveLength(1);
    expect(events.body[0].actor.id).toBe(a.technician.id);
    const other = (await createFixtureUser("TECHNICIAN", { tenantId: a.tenant.id })).user;
    await call("get", `/service-orders/${a.order.id}/notes`, a, other).expect(404);
    await call("get", `/customers/${a.customer.id}`, a, other).expect(404);
  });

  it("fila SLA filtra antes do LIMIT e preserva totais/filtros/paginação por tenant", async () => {
    const second = await createFixtureServiceOrder({ customerId: a.customer.id, createdById: a.admin.id, technicianId: a.technician.id, tenantId: a.tenant.id, title: "Atendimento comum 2", priority: "HIGH" });
    for (const [owner, id, minutes] of [[a, a.order.id, -60], [a, second.id, 60], [b, b.order.id, -600]] as const) {
      await testPrisma.serviceOrder.update({ where: { id }, data: { resolutionSlaMinutes: 60, resolutionDueAt: new Date(Date.now() + minutes * 60000) } });
      expect(owner.tenant.id).toBeTruthy();
    }
    const filter = `limit=1&status=OPEN&priority=HIGH&customerId=${a.customer.id}&technicianId=${a.technician.id}&search=Atendimento`;
    for (const [page, id] of [[1, a.order.id], [2, second.id]] as const) {
      const result = await call("get", `/service-orders?${filter}&page=${page}`).expect(200);
      expect(result.body.items.map((o: { id: string }) => o.id)).toEqual([id]);
      expect(result.body.pagination.total).toBe(2);
      expect(result.body.pagination.totalPages).toBe(2);
    }
    const externalFilter = await call("get", `/service-orders?customerId=${b.customer.id}`).expect(200);
    expect(externalFilter.body.items).toEqual([]); expect(externalFilter.body.pagination.total).toBe(0);
  });

  it("agregações, séries e histórico auxiliar de conclusão não misturam empresas", async () => {
    for (const [owner, date] of [[a, "2026-10-20T12:00:00Z"], [b, "2026-09-01T12:00:00Z"]] as const) {
      await testPrisma.serviceOrder.update({ where: { id: owner.order.id }, data: { createdAt: new Date("2026-10-01T12:00:00Z") } });
      await testPrisma.serviceOrderEvent.create({ data: { serviceOrderId: owner.order.id, actorId: owner.admin.id, type: "STATUS_CHANGED", newStatus: "COMPLETED", createdAt: new Date(date) } });
    }
    const response = await call("get", "/reports/operations?startDate=2026-10-01&endDate=2026-10-26").expect(200);
    expect(response.body.currentDistribution.total).toBe(1);
    expect(response.body.activity.createdTotal).toBe(1);
    expect(response.body.activity.completedTotal).toBe(1);
    expect(response.body.currentDistribution.byPriority).toEqual([
      { priority: "LOW", count: 0 }, { priority: "MEDIUM", count: 0 },
      { priority: "HIGH", count: 1 }, { priority: "URGENT", count: 0 },
    ]);
    expect(response.body.activity.daily.filter((day: { created: number; completed: number }) => day.created || day.completed)).toEqual([
      { date: "2026-10-01", created: 1, completed: 0 },
      { date: "2026-10-20", created: 0, completed: 1 },
    ]);
    expect(response.body.workload).toHaveLength(1);
    expect(response.body.workload[0].technician.id).toBe(a.technician.id);
    expect(response.body.completionHistory.earliestRecordedCompletionAt).toBe("2026-10-20T12:00:00.000Z");
    expect(JSON.stringify(response.body)).not.toContain(b.technician.id);
    const filtered = await call("get", "/reports/operations?startDate=2026-10-01&endDate=2026-10-26&status=WAITING&priority=LOW").expect(200);
    expect(filtered.body.currentDistribution.total).toBe(0);
    expect(filtered.body.activity.completedTotal).toBe(0);
    const other = await call("get", "/reports/operations?startDate=2026-10-01&endDate=2026-10-26", b).expect(200);
    expect(other.body.activity.completedTotal).toBe(0);
    expect(other.body.completionHistory.earliestRecordedCompletionAt).toBe("2026-09-01T12:00:00.000Z");
    const emptyTenant = await testPrisma.tenant.create({ data: { name: "Sem ordens", slug: "sem-ordens" } });
    const emptyAdmin = (await createFixtureUser("ADMIN", { tenantId: emptyTenant.id })).user;
    const empty = await call("get", "/reports/operations", { ...a, tenant: emptyTenant, admin: emptyAdmin }).expect(200);
    expect(empty.body.currentDistribution.total).toBe(0);
    expect(empty.body.workload).toEqual([]);
    expect(empty.body.completionHistory.earliestRecordedCompletionAt).toBeNull();
  });

  it("portal retorna somente ordens próprias da empresa sem SLA nem notas internas", async () => {
    const account = await testPrisma.customerAccount.create({ data: { customerId: a.customer.id, tenantId: a.tenant.id, email: "portal-tenant@example.test", passwordHash: "hash", emailVerifiedAt: new Date() } });
    const session = await testPrisma.customerSession.create({ data: { customerAccountId: account.id, expiresAt: new Date(Date.now() + 3600000) } });
    const token = signCustomerAccessToken({ sub: account.id, sid: session.id, principalType: "CUSTOMER_ACCOUNT", tenantId: a.tenant.id });
    const portal = (path: string) => request(app).get(`/auth/customer${path}`).set("x-tenant-slug", a.tenant.slug).set("Cookie", `customer_access_token=${token}`);
    const orders = await portal("/service-orders").expect(200);
    expect(orders.body.map((o: { id: string }) => o.id)).toEqual([a.order.id]);
    expect(JSON.stringify(orders.body)).not.toMatch(/resolutionSla|resolutionDueAt|notes|password/);
    await portal(`/service-orders/${b.order.id}`).expect(404);
    await portal(`/service-orders/${b.order.id}/events`).expect(404);
    await portal(`/service-orders/${a.order.id}/notes`).expect(404);
  });

  it("o banco recusa novas identidades/clientes órfãos e IDs recusados não podem ser adotados", async () => {
    const customerId = randomUUID(), userId = randomUUID();
    await expect(testPrisma.$executeRaw`INSERT INTO "Customer" (id,name,"updatedAt") VALUES (${customerId},'Órfão',now())`).rejects.toThrow();
    await expect(testPrisma.$executeRaw`INSERT INTO "User" (id,name,email,password,"updatedAt") VALUES (${userId},'Órfão','orphan@example.test','test-hash',now())`).rejects.toThrow();
    for (const [resource, id] of [["customers", customerId], ["users", userId]]) {
      await call("get", `/${resource}/${id}`).expect(404);
      await call("patch", `/${resource}/${id}`).send({ name: "Adoção indevida" }).expect(404);
      await call("delete", `/${resource}/${id}`).expect(404);
    }
    const list = await call("get", "/customers").expect(200);
    expect(list.body.pagination.total).toBe(1);
    expect(await testPrisma.customer.findUnique({ where: { id: customerId } })).toBeNull();
    expect(await testPrisma.user.findUnique({ where: { id: userId } })).toBeNull();
  });

  it("conta órfã é recusada sem invalidar o cliente válido", async () => {
    const customer = await createFixtureCustomer({ tenantId: a.tenant.id });
    const accountId = randomUUID();
    await expect(testPrisma.$executeRaw`INSERT INTO "CustomerAccount" (id,"customerId",email,"passwordHash","updatedAt") VALUES (${accountId},${customer.id},'conta-orfa@example.test','test-hash',now())`).rejects.toThrow();
    const detail = await call("get", `/customers/${customer.id}`).expect(200);
    expect(detail.body.customerAccount).toBeNull();
    expect(await testPrisma.customerAccount.findUnique({ where: { id: accountId } })).toBeNull();
    expect(await testPrisma.customer.findUnique({ where: { id: customer.id } })).toEqual(customer);
    await call("delete", `/customers/${customer.id}`).expect(204);
  });

  it("lifecycle espera o lock e trata a conta válida suspensa concorrentemente", async () => {
    const customer = await createFixtureCustomer({ tenantId: a.tenant.id });
    const account = await testPrisma.customerAccount.create({ data: { customerId: customer.id, tenantId: a.tenant.id, email: "conta-concorrente@example.test", passwordHash: "hash" } });
    let markLocked!: () => void;
    let release!: () => void;
    const locked = new Promise<void>(resolve => { markLocked = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const update = testPrisma.$transaction(async tx => {
      await tx.customerAccount.update({ where: { id: account.id }, data: { status: "SUSPENDED" } });
      markLocked();
      await released;
    }, { timeout: 10_000 });
    await Promise.race([locked, update.then(() => { throw new Error("Lock não adquirido"); })]);
    const deletion = call("delete", `/customers/${customer.id}`).then(response => response);
    try {
      let observed = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const [row] = await testPrisma.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND cardinality(pg_blocking_pids(pid)) > 0
              AND query LIKE '%CustomerAccount%'
          ) AS blocked
        `;
        if (row.blocked) { observed = true; break; }
        await delay(20);
      }
      expect(observed).toBe(true);
      release(); await update;
      expect((await deletion).status).toBe(204);
      expect(await testPrisma.customer.findUnique({ where: { id: customer.id } })).toBeNull();
      expect(await testPrisma.customerAccount.findUnique({ where: { id: account.id } })).toBeNull();
    } finally {
      release(); await update; await deletion;
    }
  });

  it.each(["/users", "/reports/operations", `/service-orders/technicians`])("permissão insuficiente continua negada em %s", async (path) => {
    await call("get", path, a, a.technician).expect(403);
  });
});

describe("integridade multi-tenant no PostgreSQL", () => {
  it.each(["customerId", "technicianId", "createdById"] as const)("FK composta rejeita %s externo em INSERT e UPDATE", async (field) => {
    const data = { title: "Inválida", description: "X", tenantId: a.tenant.id, customerId: a.customer.id, createdById: a.admin.id, technicianId: a.technician.id };
    const external = { customerId: b.customer.id, technicianId: b.technician.id, createdById: b.admin.id };
    await expect(testPrisma.serviceOrder.create({ data: { ...data, [field]: external[field] } })).rejects.toThrow();
    await expect(testPrisma.serviceOrder.update({ where: { id: a.order.id }, data: { [field]: external[field] } })).rejects.toThrow();
    expect(await testPrisma.serviceOrder.count()).toBe(2);
    expect(await testPrisma.serviceOrder.findUnique({ where: { id: a.order.id } })).toEqual(a.order);
  });

  it("recusa nova ordem sem tenant e conta ligada a cliente externo", async () => {
    await expect(testPrisma.serviceOrder.create({ data: { title: "Órfã", description: "X", customerId: a.customer.id, createdById: a.admin.id } })).rejects.toThrow();
    await expect(testPrisma.customerAccount.create({ data: { tenantId: a.tenant.id, customerId: b.customer.id, email: "cruzado@example.test", passwordHash: "hash" } })).rejects.toThrow();
    expect(await testPrisma.customerAccount.count()).toBe(0);
  });

  it("triggers impedem notas/eventos/autores/snapshots cruzados e mudança posterior de empresa", async () => {
    await expect(testPrisma.serviceOrderEvent.create({ data: { serviceOrderId: a.order.id, actorId: b.admin.id, type: "CREATED" } })).rejects.toThrow();
    await expect(testPrisma.serviceOrderEvent.create({ data: { serviceOrderId: a.order.id, actorId: a.admin.id, newTechnicianId: b.technician.id, type: "TECHNICIAN_ASSIGNED" } })).rejects.toThrow();
    await expect(testPrisma.serviceOrderNote.create({ data: { serviceOrderId: a.order.id, authorId: b.admin.id, content: "Não pode" } })).rejects.toThrow();
    const note = await testPrisma.serviceOrderNote.create({ data: { serviceOrderId: a.order.id, authorId: a.attendant.id, content: "Válida" } });
    await expect(testPrisma.serviceOrderNote.update({ where: { id: note.id }, data: { serviceOrderId: b.order.id } })).rejects.toThrow();
    await expect(testPrisma.user.update({ where: { id: a.attendant.id }, data: { tenantId: b.tenant.id } })).rejects.toThrow();
    await expect(testPrisma.serviceOrder.update({ where: { id: a.order.id }, data: { tenantId: b.tenant.id } })).rejects.toThrow();
    // Deleting an author still preserves history through the original SET NULL FK.
    await testPrisma.user.delete({ where: { id: a.attendant.id } });
    expect((await testPrisma.serviceOrderNote.findUniqueOrThrow({ where: { id: note.id } })).authorId).toBeNull();
  });

});
