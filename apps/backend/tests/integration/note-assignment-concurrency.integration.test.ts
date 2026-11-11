import { beforeEach, expect, it } from "vitest";
import request from "supertest";
import app from "../../src/app.js";
import { authAs } from "../helpers/auth.js";
import { createFixtureCustomer, createFixtureServiceOrder, createFixtureUser } from "../helpers/fixtures.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";
import { connectTestClient, pid, waitForQueryBlock } from "../helpers/postgres-concurrency.js";
import { historySnapshot } from "../helpers/history-snapshot.js";

beforeEach(resetDatabase);
async function fixture() {
  const tenant = await testPrisma.tenant.create({ data: { name: "Concorrência", slug: "nota-atribuicao" } });
  const admin = (await createFixtureUser("ADMIN", { tenantId: tenant.id })).user;
  const oldTech = (await createFixtureUser("TECHNICIAN", { tenantId: tenant.id })).user;
  const newTech = (await createFixtureUser("TECHNICIAN", { tenantId: tenant.id })).user;
  const customer = await createFixtureCustomer({ tenantId: tenant.id });
  const order = await createFixtureServiceOrder({ tenantId: tenant.id, customerId: customer.id, createdById: admin.id, technicianId: oldTech.id });
  const post = () => {
    const session = authAs(oldTech.id, oldTech.role, tenant.id);
    return request(app).post(`/service-orders/${order.id}/notes`).set("x-tenant-slug", tenant.slug)
      .set("Cookie", session.cookie).set("x-csrf-token", session.csrfHeader).send({ content: "Nota autorizada" }).then(r => r);
  };
  const assign = () => {
    const session = authAs(admin.id, admin.role, tenant.id);
    return request(app).patch(`/service-orders/${order.id}/technician`).set("x-tenant-slug", tenant.slug)
      .set("Cookie", session.cookie).set("x-csrf-token", session.csrfHeader).send({ technicianId: newTech.id }).then(r => r);
  };
  return { tenant, admin, oldTech, newTech, order, post, assign };
}

it("nota bloqueia e autoriza primeiro: commit da nota precede a reatribuição", async () => {
  const f = await fixture();
  const before = await historySnapshot();
  const [gate, observer] = await Promise.all([connectTestClient(), connectTestClient()]);
  let note: ReturnType<typeof f.post> | undefined, assignment: ReturnType<typeof f.assign> | undefined;
  try {
    await gate.query("BEGIN");
    await gate.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE', [f.oldTech.id]);
    note = f.post();
    // The note already holds its order lock and waits at the history user fence.
    const notePid = await waitForQueryBlock(observer, await pid(gate), "ServiceOrderNote");
    assignment = f.assign();
    await waitForQueryBlock(observer, notePid, "ServiceOrder");
    await gate.query("COMMIT");
    expect((await note).status).toBe(201);
    expect((await assignment).status).toBe(200);
    const notes = await testPrisma.serviceOrderNote.findMany();
    expect(notes).toHaveLength(1); expect(notes[0]?.authorId).toBe(f.oldTech.id);
    expect((await testPrisma.serviceOrder.findUniqueOrThrow({ where: { id: f.order.id } })).technicianId).toBe(f.newTech.id);
    expect(await testPrisma.serviceOrderEvent.findMany()).toMatchObject([
      { actorId: f.admin.id, previousTechnicianId: f.oldTech.id, newTechnicianId: f.newTech.id },
    ]);
    const after = await historySnapshot();
    expect(after.users).toEqual(before.users);
    expect(after.orders).toEqual([{ ...before.orders[0], technicianId: f.newTech.id, updatedAt: expect.any(String) }]);
    // The observed wait edge proves assignment could not commit before the
    // note transaction released its order lock; response timing is not proof.
  } finally {
    await gate.query("ROLLBACK"); await note; await assignment;
    await Promise.all([gate.end(), observer.end()]);
  }
}, 15000);

it("reatribuição primeiro: técnico removido recebe 404 após esperar o lock", async () => {
  const f = await fixture();
  const before = await historySnapshot();
  const [mover, observer] = await Promise.all([connectTestClient(), connectTestClient()]);
  let note: ReturnType<typeof f.post> | undefined;
  try {
    await mover.query("BEGIN");
    await mover.query('UPDATE "ServiceOrder" SET "technicianId"=$1,"updatedAt"=clock_timestamp() WHERE id=$2', [f.newTech.id, f.order.id]);
    await mover.query(`INSERT INTO "ServiceOrderEvent" (id,"serviceOrderId","actorId",type,"previousTechnicianId","newTechnicianId")
      VALUES (gen_random_uuid()::text,$1,$2,'TECHNICIAN_REASSIGNED',$3,$4)`, [f.order.id, f.admin.id, f.oldTech.id, f.newTech.id]);
    note = f.post();
    await waitForQueryBlock(observer, await pid(mover), "ServiceOrder");
    await mover.query("COMMIT");
    expect((await note).status).toBe(404);
    expect(await testPrisma.serviceOrderNote.count()).toBe(0);
    expect((await testPrisma.serviceOrder.findUniqueOrThrow({ where: { id: f.order.id } })).technicianId).toBe(f.newTech.id);
    const after = await historySnapshot();
    expect(after.users).toEqual(before.users);
    expect(after.orders).toEqual([{ ...before.orders[0], technicianId: f.newTech.id, updatedAt: expect.any(String) }]);
    expect(after.events).toHaveLength(1);
    expect(after.events[0]).toMatchObject({ actorId: f.admin.id, previousTechnicianId: f.oldTech.id, newTechnicianId: f.newTech.id });
  } finally {
    await mover.query("ROLLBACK"); await note;
    await Promise.all([mover.end(), observer.end()]);
  }
}, 15000);
