import { describe, it, expect, beforeEach } from "vitest";
import request from "../helpers/request.js";

import app from "../../src/app.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";
import {
  createFixtureUser,
  createFixtureCustomer,
  createFixtureServiceOrder,
  FIXTURE_PASSWORD,
} from "../helpers/fixtures.js";
import { loginAs } from "../helpers/integration-auth.js";

beforeEach(async () => {
  await resetDatabase();
});

describe("End-to-end service order flow", () => {
  it("create customer -> create technician -> create OS -> assign -> change status -> query -> verify relationships", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const adminSession = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    // 1. Create customer
    const customerRes = await request(app)
      .post("/customers")
      .set("Cookie", adminSession.cookie)
      .set("x-csrf-token", adminSession.csrfHeader)
      .send({ name: "Cliente E2E", email: "cliente-e2e@example.com" });
    expect(customerRes.status).toBe(201);
    const customerId = customerRes.body.id;

    // 2. Create technician
    const techRes = await request(app)
      .post("/users")
      .set("Cookie", adminSession.cookie)
      .set("x-csrf-token", adminSession.csrfHeader)
      .send({
        name: "Técnico E2E",
        email: "tecnico-e2e@example.com",
        password: FIXTURE_PASSWORD,
        role: "TECHNICIAN",
      });
    expect(techRes.status).toBe(201);
    const technicianId = techRes.body.id;

    // 3. Create OS (associated with the customer at creation time)
    const createOsRes = await request(app)
      .post("/service-orders")
      .set("Cookie", adminSession.cookie)
      .set("x-csrf-token", adminSession.csrfHeader)
      .send({
        title: "Reparar equipamento",
        description: "Equipamento não liga",
        priority: "HIGH",
        customerId,
      });
    expect(createOsRes.status).toBe(201);
    const osId = createOsRes.body.id;
    expect(createOsRes.body.status).toBe("OPEN");

    // 4. Associate technician
    const assignRes = await request(app)
      .patch(`/service-orders/${osId}/technician`)
      .set("Cookie", adminSession.cookie)
      .set("x-csrf-token", adminSession.csrfHeader)
      .send({ technicianId });
    expect(assignRes.status).toBe(200);
    expect(assignRes.body.technicianId).toBe(technicianId);

    // 5. Technician changes status (their own assigned order)
    const techSession = await loginAs(app, "tecnico-e2e@example.com", FIXTURE_PASSWORD);
    const statusRes = await request(app)
      .patch(`/service-orders/${osId}/status`)
      .set("Cookie", techSession.cookie)
      .set("x-csrf-token", techSession.csrfHeader)
      .send({ status: "IN_PROGRESS" });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.status).toBe("IN_PROGRESS");

    const completeRes = await request(app)
      .patch(`/service-orders/${osId}/status`)
      .set("Cookie", techSession.cookie)
      .set("x-csrf-token", techSession.csrfHeader)
      .send({ status: "COMPLETED" });
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.status).toBe("COMPLETED");

    // 6. Query and verify relationships are fully populated
    const detailRes = await request(app)
      .get(`/service-orders/${osId}`)
      .set("Cookie", adminSession.cookie);

    expect(detailRes.status).toBe(200);
    expect(detailRes.body.customer.id).toBe(customerId);
    expect(detailRes.body.customer.name).toBe("Cliente E2E");
    expect(detailRes.body.technician.id).toBe(technicianId);
    expect(detailRes.body.technician.name).toBe("Técnico E2E");
    expect(detailRes.body.createdBy.id).toBe(admin.id);
    expect(detailRes.body.status).toBe("COMPLETED");

    // Also verify directly against the database, not just the API's view.
    const dbRecord = await testPrisma.serviceOrder.findUniqueOrThrow({ where: { id: osId } });
    expect(dbRecord.customerId).toBe(customerId);
    expect(dbRecord.technicianId).toBe(technicianId);
    expect(dbRecord.createdById).toBe(admin.id);
    expect(dbRecord.status).toBe("COMPLETED");
  });
});

describe("POST /service-orders — invalid input", () => {
  it("rejects a nonexistent customerId", async () => {
    const { user } = await createFixtureUser("ATTENDANT");
    const session = await loginAs(app, user.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .post("/service-orders")
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({
        title: "X",
        description: "Y",
        customerId: "00000000-0000-0000-0000-000000000000",
      });

    // FK violation surfaces via mapPrismaError (P2003 -> 409) rather than
    // a raw 500 — the order simply cannot reference a customer that
    // doesn't exist.
    expect([400, 409]).toContain(res.status);

    const count = await testPrisma.serviceOrder.count();
    expect(count).toBe(0);
  });

  it("rejects missing required fields", async () => {
    const { user } = await createFixtureUser("ATTENDANT");
    const session = await loginAs(app, user.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .post("/service-orders")
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ title: "Only a title" });

    expect(res.status).toBe(400);
    expect(res.body.details.fieldErrors.description).toContain("Informe a descrição");
    expect(res.body.details.fieldErrors.customerId).toContain("Informe o cliente");
  });

  it.each(["TECHNICIAN"] as const)("a %s cannot create a service order (403)", async (role) => {
    const { user } = await createFixtureUser(role);
    const customer = await createFixtureCustomer();
    const session = await loginAs(app, user.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .post("/service-orders")
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ title: "X", description: "Y", customerId: customer.id });

    expect(res.status).toBe(403);
  });
});

describe("GET /service-orders/:id — nonexistent resource", () => {
  it("returns 404", async () => {
    const { user } = await createFixtureUser("ATTENDANT");
    const session = await loginAs(app, user.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .get("/service-orders/00000000-0000-0000-0000-000000000000")
      .set("Cookie", session.cookie);

    expect(res.status).toBe(404);
  });

  it("returns 404 for a malformed identifier without querying a different order", async () => {
    const { user } = await createFixtureUser("ADMIN");
    const session = await loginAs(app, user.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .get("/service-orders/id-invalido")
      .set("Cookie", session.cookie);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Ordem de serviço não encontrada");
  });
});

describe("service-order routes — malformed identifiers", () => {
  it.each([
    ["PATCH de dados", "patch", "/service-orders/id-invalido", { title: "Título válido" }],
    ["DELETE", "delete", "/service-orders/id-invalido", undefined],
    ["atribuição", "patch", "/service-orders/id-invalido/technician", { technicianId: null }],
    ["status", "patch", "/service-orders/id-invalido/status", { status: "IN_PROGRESS" }],
  ] as const)("returns 404 for malformed id on %s", async (_scenario, method, path, payload) => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    let operation = request(app)[method](path)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader);
    if (payload) operation = operation.send(payload);
    const res = await operation;

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Ordem de serviço não encontrada" });
    expect(await testPrisma.serviceOrder.count()).toBe(0);
  });
});

describe("TECHNICIAN ownership — service order reads", () => {
  it("does not list orders assigned to another technician, even with their id in the query", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user: tech1 } = await createFixtureUser("TECHNICIAN");
    const { user: tech2 } = await createFixtureUser("TECHNICIAN");
    const customer = await createFixtureCustomer();

    await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id, technicianId: tech1.id });
    await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id, technicianId: tech2.id });
    const session = await loginAs(app, tech1.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .get("/service-orders")
      .query({ technicianId: tech2.id })
      .set("Cookie", session.cookie);

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].technicianId).toBe(tech1.id);
    expect(res.body.pagination.total).toBe(1);
  });

  it("does not disclose an order assigned to another technician by id", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user: tech1 } = await createFixtureUser("TECHNICIAN");
    const { user: tech2 } = await createFixtureUser("TECHNICIAN");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({
      customerId: customer.id,
      createdById: admin.id,
      technicianId: tech2.id,
    });
    const session = await loginAs(app, tech1.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .get(`/service-orders/${order.id}`)
      .set("Cookie", session.cookie);

    expect(res.status).toBe(404);
  });
});

describe("PATCH /service-orders/:id/status — validation and authorization", () => {
  it("rejects an invalid status value", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch(`/service-orders/${order.id}/status`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ status: "NOT_A_REAL_STATUS" });

    expect(res.status).toBe(400);
    expect(res.body.details.fieldErrors.status).toContain("Selecione um status válido");
  });

  it("returns 404 for a nonexistent order", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch("/service-orders/00000000-0000-0000-0000-000000000000/status")
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ status: "IN_PROGRESS" });

    expect(res.status).toBe(404);
  });

  it("blocks a technician from updating the status of an order assigned to someone else", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user: tech1 } = await createFixtureUser("TECHNICIAN");
    const { user: tech2 } = await createFixtureUser("TECHNICIAN");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({
      customerId: customer.id,
      createdById: admin.id,
      technicianId: tech1.id,
    });

    const tech2Session = await loginAs(app, tech2.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch(`/service-orders/${order.id}/status`)
      .set("Cookie", tech2Session.cookie)
      .set("x-csrf-token", tech2Session.csrfHeader)
      .send({ status: "IN_PROGRESS" });

    expect(res.status).toBe(404);

    const stillOpen = await testPrisma.serviceOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(stillOpen.status).toBe("OPEN");
  });

  it("blocks a technician from updating an unassigned order", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user: tech } = await createFixtureUser("TECHNICIAN");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });

    const session = await loginAs(app, tech.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch(`/service-orders/${order.id}/status`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ status: "IN_PROGRESS" });

    expect(res.status).toBe(404);
  });

  it.each(["ATTENDANT"] as const)("a %s cannot update order status at all (403)", async (role) => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user } = await createFixtureUser(role);
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });
    const session = await loginAs(app, user.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch(`/service-orders/${order.id}/status`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ status: "IN_PROGRESS" });

    expect(res.status).toBe(403);
  });
});

describe("PATCH /service-orders/:id/technician — assignment", () => {
  it("rejects assigning a nonexistent technician", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch(`/service-orders/${order.id}/technician`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ technicianId: "00000000-0000-0000-0000-000000000000" });

    expect(res.status).toBe(400);
  });

  it("rejects a malformed technician identifier with a pt-BR message", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch(`/service-orders/${order.id}/technician`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ technicianId: "id-invalido" });

    expect(res.status).toBe(400);
    expect(res.body.details.fieldErrors.technicianId).toContain("ID do técnico inválido");
    expect((await testPrisma.serviceOrder.findUniqueOrThrow({ where: { id: order.id } })).technicianId)
      .toBeNull();
  });

  it("rejects assigning a user who is not a TECHNICIAN", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user: staff } = await createFixtureUser("ATTENDANT");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch(`/service-orders/${order.id}/technician`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ technicianId: staff.id });

    expect(res.status).toBe(400);

    const unchanged = await testPrisma.serviceOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(unchanged.technicianId).toBeNull();
  });

  it("an ATTENDANT can assign a valid technician", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user: attendant } = await createFixtureUser("ATTENDANT");
    const { user: technician } = await createFixtureUser("TECHNICIAN");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });
    const session = await loginAs(app, attendant.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch(`/service-orders/${order.id}/technician`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ technicianId: technician.id });

    expect(res.status).toBe(200);
    expect(res.body.technicianId).toBe(technician.id);
  });

  it("a TECHNICIAN cannot assign technicians (403)", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user } = await createFixtureUser("TECHNICIAN");
    const { user: tech } = await createFixtureUser("TECHNICIAN");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });
    const session = await loginAs(app, user.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .patch(`/service-orders/${order.id}/technician`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send({ technicianId: tech.id });

    expect(res.status).toBe(403);
  });
});

describe("GET /service-orders — pagination, filtering and technician-scoped queries", () => {
  it("returns deterministic pages and pagination metadata without loading the full collection", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const customer = await createFixtureCustomer();
    const created = await Promise.all(Array.from({ length: 25 }, (_, index) => (
      createFixtureServiceOrder({
        customerId: customer.id,
        createdById: admin.id,
        title: `Ordem paginada ${index + 1}`,
      })
    )));
    const sameTimestamp = new Date("2026-10-16T12:00:00.000Z");
    await Promise.all(created.map((order) => testPrisma.serviceOrder.update({
      where: { id: order.id },
      data: { createdAt: sameTimestamp },
    })));
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const firstPage = await request(app).get("/service-orders")
      .query({ limit: 10 }).set("Cookie", session.cookie);
    const middlePage = await request(app).get("/service-orders")
      .query({ page: 2, limit: 10 }).set("Cookie", session.cookie);
    const lastPage = await request(app).get("/service-orders")
      .query({ page: 3, limit: 10 }).set("Cookie", session.cookie);
    const beyondLastPage = await request(app).get("/service-orders")
      .query({ page: 4, limit: 10 }).set("Cookie", session.cookie);

    const expectedIds = created.map((order) => order.id).sort().reverse();
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.items.map((order: { id: string }) => order.id)).toEqual(expectedIds.slice(0, 10));
    expect(firstPage.body.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 25,
      totalPages: 3,
      hasPreviousPage: false,
      hasNextPage: true,
    });
    expect(middlePage.body.items.map((order: { id: string }) => order.id)).toEqual(expectedIds.slice(10, 20));
    expect(middlePage.body.pagination).toMatchObject({ page: 2, total: 25, hasPreviousPage: true, hasNextPage: true });
    expect(lastPage.body.items.map((order: { id: string }) => order.id)).toEqual(expectedIds.slice(20));
    expect(lastPage.body.pagination).toMatchObject({ page: 3, totalPages: 3, hasNextPage: false });
    expect(beyondLastPage.body).toMatchObject({
      items: [],
      pagination: { page: 4, total: 25, totalPages: 3, hasPreviousPage: true, hasNextPage: false },
    });
  });

  it("uses the default and maximum limits, and rejects invalid pagination parameters", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const customer = await createFixtureCustomer();
    await Promise.all(Array.from({ length: 21 }, () => createFixtureServiceOrder({
      customerId: customer.id,
      createdById: admin.id,
    })));
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const defaultLimit = await request(app).get("/service-orders").set("Cookie", session.cookie);
    const maximumLimit = await request(app).get("/service-orders")
      .query({ limit: 100 }).set("Cookie", session.cookie);
    expect(defaultLimit.body).toMatchObject({ items: expect.any(Array), pagination: { limit: 20, total: 21, totalPages: 2 } });
    expect(defaultLimit.body.items).toHaveLength(20);
    expect(maximumLimit.body).toMatchObject({ pagination: { limit: 100, total: 21, totalPages: 1 } });
    expect(maximumLimit.body.items).toHaveLength(21);

    for (const query of [
      { page: 0 }, { page: -1 }, { page: "1.5" }, { page: "abc" }, { limit: 0 }, { limit: -1 }, { limit: "1.5" }, { limit: 101 },
    ]) {
      const response = await request(app).get("/service-orders").query(query).set("Cookie", session.cookie);
      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Filtros inválidos");
    }
  });

  it("returns an empty collection when no service orders exist", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const res = await request(app).get("/service-orders").set("Cookie", session.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      items: [],
      pagination: {
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 0,
        hasPreviousPage: false,
        hasNextPage: false,
      },
    });
    expect(await testPrisma.serviceOrder.count()).toBe(0);
  });

  it("a technician can find the orders assigned to them via technicianId filter", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user: tech1 } = await createFixtureUser("TECHNICIAN");
    const { user: tech2 } = await createFixtureUser("TECHNICIAN");
    const customer = await createFixtureCustomer();

    await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id, technicianId: tech1.id });
    await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id, technicianId: tech1.id });
    await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id, technicianId: tech2.id });

    const session = await loginAs(app, tech1.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .get("/service-orders")
      .query({ technicianId: tech1.id })
      .set("Cookie", session.cookie);

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items.every((o: { technicianId: string }) => o.technicianId === tech1.id)).toBe(true);
    expect(res.body.pagination.total).toBe(2);
  });

  it("filters by status", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const customer = await createFixtureCustomer();
    await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id, status: "OPEN" });
    await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id, status: "COMPLETED" });
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .get("/service-orders")
      .query({ status: "COMPLETED" })
      .set("Cookie", session.cookie);

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].status).toBe("COMPLETED");
    expect(res.body.pagination.total).toBe(1);
  });

  it("filters by priority, customer and case-insensitive text search", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const customerA = await createFixtureCustomer({ name: "Cliente Alfa" });
    const customerB = await createFixtureCustomer({ name: "Cliente Beta" });
    const urgent = await createFixtureServiceOrder({
      customerId: customerA.id,
      createdById: admin.id,
      priority: "URGENT",
      title: "Falha crítica na rede",
      description: "Conectividade indisponível no escritório",
    });
    const other = await createFixtureServiceOrder({
      customerId: customerB.id,
      createdById: admin.id,
      priority: "LOW",
      title: "Troca de periférico",
      description: "Substituir mouse da recepção",
    });
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const priority = await request(app).get("/service-orders")
      .query({ priority: "URGENT" }).set("Cookie", session.cookie);
    const customer = await request(app).get("/service-orders")
      .query({ customerId: customerB.id }).set("Cookie", session.cookie);
    const search = await request(app).get("/service-orders")
      .query({ search: "CONECTIVIDADE" }).set("Cookie", session.cookie);

    expect(priority.status).toBe(200);
    expect(priority.body.items.map((order: { id: string }) => order.id)).toEqual([urgent.id]);
    expect(customer.status).toBe(200);
    expect(customer.body.items.map((order: { id: string }) => order.id)).toEqual([other.id]);
    expect(search.status).toBe(200);
    expect(search.body.items.map((order: { id: string }) => order.id)).toEqual([urgent.id]);
  });

  it("combines every supported filter without broadening the result", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user: technician } = await createFixtureUser("TECHNICIAN");
    const { user: otherTechnician } = await createFixtureUser("TECHNICIAN");
    const customer = await createFixtureCustomer({ name: "Cliente combinado" });
    const otherCustomer = await createFixtureCustomer({ name: "Outro cliente" });
    const matching = await createFixtureServiceOrder({
      customerId: customer.id,
      createdById: admin.id,
      technicianId: technician.id,
      status: "WAITING",
      priority: "URGENT",
      title: "Falha combinada de conectividade",
      description: "Conectividade intermitente no escritório",
    });
    await createFixtureServiceOrder({
      customerId: customer.id,
      createdById: admin.id,
      technicianId: technician.id,
      status: "OPEN",
      priority: "URGENT",
      title: "Falha combinada de conectividade",
    });
    await createFixtureServiceOrder({
      customerId: otherCustomer.id,
      createdById: admin.id,
      technicianId: otherTechnician.id,
      status: "WAITING",
      priority: "URGENT",
      title: "Falha combinada de conectividade",
    });
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const res = await request(app).get("/service-orders")
      .query({
        status: "WAITING",
        priority: "URGENT",
        customerId: customer.id,
        technicianId: technician.id,
        search: "CONECTIVIDADE",
      })
      .set("Cookie", session.cookie);

    expect(res.status).toBe(200);
    expect(res.body.items.map((order: { id: string }) => order.id)).toEqual([matching.id]);
    expect(res.body.pagination).toMatchObject({ total: 1, totalPages: 1, page: 1 });
  });

  it("rejects an invalid status filter value", async () => {
    const { user } = await createFixtureUser("ADMIN");
    const session = await loginAs(app, user.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .get("/service-orders")
      .query({ status: "NOT_REAL" })
      .set("Cookie", session.cookie);

    expect(res.status).toBe(400);
    expect(res.body.details.fieldErrors.status).toContain("Status inválido");
  });
});

describe("DELETE /service-orders/:id", () => {
  it("an ADMIN can delete a service order", async () => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });
    const session = await loginAs(app, admin.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .delete(`/service-orders/${order.id}`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader);

    expect(res.status).toBe(204);
    expect(await testPrisma.serviceOrder.findUnique({ where: { id: order.id } })).toBeNull();
  });

  it.each(["ATTENDANT", "TECHNICIAN"] as const)("a %s cannot delete a service order (403)", async (role) => {
    const { user: admin } = await createFixtureUser("ADMIN");
    const { user } = await createFixtureUser(role);
    const customer = await createFixtureCustomer();
    const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: admin.id });
    const session = await loginAs(app, user.email, FIXTURE_PASSWORD);

    const res = await request(app)
      .delete(`/service-orders/${order.id}`)
      .set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader);

    expect(res.status).toBe(403);
  });
});
