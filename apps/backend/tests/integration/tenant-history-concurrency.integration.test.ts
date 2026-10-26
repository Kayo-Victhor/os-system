import { beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import request from "supertest";
import app from "../../src/app.js";
import { authAs } from "../helpers/auth.js";
import { createFixtureCustomer, createFixtureServiceOrder, createFixtureUser } from "../helpers/fixtures.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";
import { connectTestClient, outcome, pid, waitForBlock } from "../helpers/postgres-concurrency.js";
import { historySnapshot } from "../helpers/history-snapshot.js";

beforeEach(resetDatabase);

async function fixture() {
  const a = await testPrisma.tenant.create({ data: { name: "A", slug: "concorrencia-a" } });
  const b = await testPrisma.tenant.create({ data: { name: "B", slug: "concorrencia-b" } });
  const creator = (await createFixtureUser("ADMIN", { tenantId: a.id })).user;
  const author = (await createFixtureUser("TECHNICIAN", { tenantId: a.id })).user;
  const customer = await createFixtureCustomer({ tenantId: a.id });
  const order = await createFixtureServiceOrder({ customerId: customer.id, createdById: creator.id, tenantId: a.id });
  return { a, b, author, order };
}

async function assertConsistent() {
  const [result] = await testPrisma.$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS count FROM (
      SELECT o.id FROM "ServiceOrderNote" n JOIN "ServiceOrder" o ON o.id=n."serviceOrderId"
        JOIN "User" u ON u.id=n."authorId" WHERE o."tenantId" IS DISTINCT FROM u."tenantId"
      UNION ALL
      SELECT o.id FROM "ServiceOrderEvent" e JOIN "ServiceOrder" o ON o.id=e."serviceOrderId"
        JOIN "User" u ON u.id IN (e."actorId",e."previousTechnicianId",e."newTechnicianId")
        WHERE o."tenantId" IS DISTINCT FROM u."tenantId"
    ) inconsistent`;
  expect(result.count).toBe(0);
}

describe("barreiras reais de histórico PostgreSQL", () => {
  it.each([
    ["READ COMMITTED", "history"], ["REPEATABLE READ", "history"],
    ["READ COMMITTED", "transfer"], ["REPEATABLE READ", "transfer"],
  ] as const)("%s/%s: editar autor de nota existente também serializa transferência", async (isolation, first) => {
    const { a, b, author, order } = await fixture();
    const admin = await testPrisma.user.findFirstOrThrow({ where: { tenantId: a.id, role: "ADMIN" } });
    const note = await testPrisma.serviceOrderNote.create({ data: { serviceOrderId: order.id, authorId: admin.id, content: "Nota existente" } });
    const before = await historySnapshot();
    const [writer, mover, observer] = await Promise.all([connectTestClient(), connectTestClient(), connectTestClient()]);
    let pending: ReturnType<typeof outcome> | undefined;
    try {
      const writerPid = await pid(writer), moverPid = await pid(mover);
      await writer.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      await mover.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      await writer.query('SELECT id FROM "User" WHERE id=$1', [author.id]);
      await mover.query('SELECT id FROM "User" WHERE id=$1', [author.id]);
      if (first === "history") {
        await writer.query('UPDATE "ServiceOrderNote" SET "authorId"=$1 WHERE id=$2', [author.id, note.id]);
        pending = outcome(mover.query('UPDATE "User" SET "tenantId"=$1 WHERE id=$2', [b.id, author.id]));
        await waitForBlock(observer, moverPid, writerPid);
        await writer.query("COMMIT");
        expect((await pending).error?.code).toBe(isolation === "REPEATABLE READ" ? "40001" : "23514");
        await mover.query("ROLLBACK");
      } else {
        await mover.query('UPDATE "User" SET "tenantId"=$1 WHERE id=$2', [b.id, author.id]);
        pending = outcome(writer.query('UPDATE "ServiceOrderNote" SET "authorId"=$1 WHERE id=$2', [author.id, note.id]));
        await waitForBlock(observer, writerPid, moverPid);
        await mover.query("COMMIT");
        expect((await pending).error?.code).toBe(isolation === "REPEATABLE READ" ? "40001" : "23514");
        await writer.query("ROLLBACK");
      }
      const after = await historySnapshot();
      expect(after.orders).toEqual(before.orders); expect(after.events).toEqual(before.events);
      expect(after.notes).toEqual([{ ...before.notes[0], authorId: first === "history" ? author.id : admin.id }]);
      expect(after.users).toEqual(before.users.map(u => u.id === author.id && first === "transfer" ? { ...u, tenantId: b.id } : u));
      await assertConsistent();
    } finally {
      // Release the blocker before awaiting a possibly queued waiter on failure.
      if (first === "history") { await writer.query("ROLLBACK"); await mover.query("ROLLBACK"); }
      else { await mover.query("ROLLBACK"); await writer.query("ROLLBACK"); }
      await pending; await Promise.all([writer.end(), mover.end(), observer.end()]);
    }
  }, 15000);
  it.each(["COMMIT", "ROLLBACK"] as const)("%s de histórico com autores distintos preserva timestamps/SLA e valores funcionais", async finish => {
    const { a, author, order } = await fixture();
    const admin = await testPrisma.user.findFirstOrThrow({ where: { tenantId: a.id, role: "ADMIN" } });
    const previous = (await createFixtureUser("TECHNICIAN", { tenantId: a.id })).user;
    // Non-null completion/SLA and deliberately old timestamps detect any
    // accidental clock update. This is synthetic fixture setup, not business code.
    await testPrisma.$executeRaw`UPDATE "ServiceOrder" SET status='COMPLETED', priority='URGENT',
      "resolutionSlaMinutes"=60, "resolutionDueAt"='2026-10-01T13:00:00Z'::timestamptz,
      "createdAt"='2026-10-01T12:00:00'::timestamp, "updatedAt"='2026-10-01T12:30:00'::timestamp
      WHERE id=${order.id}`;
    await testPrisma.$executeRaw`UPDATE "ServiceOrder" SET "completedAt"='2026-10-01T12:30:00Z'::timestamptz WHERE id=${order.id}`;
    const noteId = randomUUID(), eventId = randomUUID();
    const before = await historySnapshot();
    const client = await connectTestClient();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO "ServiceOrderNote" (id,"serviceOrderId","authorId",content,"createdAt")
        VALUES ($1,$2,$3,'Nota temporal','2026-10-02T12:00:00'::timestamp)`, [noteId, order.id, author.id]);
      await client.query(`INSERT INTO "ServiceOrderEvent" (id,"serviceOrderId","actorId",type,"previousTechnicianId","newTechnicianId","createdAt")
        VALUES ($1,$2,$3,'TECHNICIAN_REASSIGNED',$4,$5,'2026-10-02T12:00:00'::timestamp)`, [eventId, order.id, admin.id, previous.id, author.id]);
      await client.query(finish);
      const after = await historySnapshot();
      expect(after.orders).toEqual(before.orders); expect(after.users).toEqual(before.users);
      if (finish === "ROLLBACK") expect(after).toEqual(before);
      else {
        expect(after.notes).toHaveLength(1); expect(after.events).toHaveLength(1);
        expect(after.notes[0]).toMatchObject({ id: noteId, authorId: author.id, content: "Nota temporal", createdAt: "2026-10-02T12:00:00" });
        expect(after.events[0]).toMatchObject({ id: eventId, actorId: admin.id, previousTechnicianId: previous.id, newTechnicianId: author.id, createdAt: "2026-10-02T12:00:00" });
        // The database allows changing existing history even though HTTP has
        // no edit route. Only the requested content may change on this UPDATE.
        const existing = after.notes[0]!;
        await client.query('UPDATE "ServiceOrderNote" SET content=$1 WHERE id=$2', ["Conteúdo editado", noteId]);
        const edited = await historySnapshot();
        expect(edited.orders).toEqual(before.orders); expect(edited.users).toEqual(before.users);
        expect(edited.events).toEqual(after.events);
        expect(edited.notes).toEqual([{ ...existing, content: "Conteúdo editado" }]);
        await client.query("BEGIN");
        await client.query('UPDATE "ServiceOrderEvent" SET "newTechnicianId"=$1 WHERE id=$2', [previous.id, eventId]);
        await client.query("ROLLBACK");
        expect(await historySnapshot()).toEqual(edited);
      }
      await assertConsistent();
    } finally { await client.query("ROLLBACK"); await client.end(); }
  });

  it("não há transferência HTTP de empresa; edição de histórico/ordem não contorna o tenant", async () => {
    const { a, b, author, order } = await fixture();
    const admin = await testPrisma.user.findFirstOrThrow({ where: { tenantId: a.id, role: "ADMIN" } });
    const session = authAs(admin.id, admin.role, a.id);
    const note = await testPrisma.serviceOrderNote.create({ data: { serviceOrderId: order.id, authorId: author.id, content: "Histórico" } });
    const external = (await createFixtureUser("ADMIN", { tenantId: b.id })).user;
    const before = await historySnapshot();
    await request(app).patch(`/service-orders/${order.id}`).set("x-tenant-slug", a.slug)
      .set("Cookie", session.cookie).set("x-csrf-token", session.csrfHeader).send({ tenantId: b.id }).expect(400);
    await request(app).patch(`/service-orders/${order.id}/notes/${note.id}`).set("x-tenant-slug", a.slug)
      .set("Cookie", session.cookie).set("x-csrf-token", session.csrfHeader).send({ authorId: author.id }).expect(404);
    const client = await connectTestClient();
    try {
      await expect(client.query('UPDATE "ServiceOrder" SET "tenantId"=$1 WHERE id=$2', [b.id, order.id]))
        .rejects.toMatchObject({ code: "23514", message: "Order with history cannot change tenant" });
      await expect(client.query('UPDATE "ServiceOrderNote" SET "authorId"=$1 WHERE id=$2', [
        external.id, note.id,
      ])).rejects.toMatchObject({ code: "23514", message: "History user tenant mismatch" });
      const after = await historySnapshot();
      expect(after.orders).toEqual(before.orders); expect(after.notes).toEqual(before.notes);
      expect(after.events).toEqual(before.events);
      expect(after.users).toEqual(before.users);
    } finally { await client.end(); }
  });
  it("HTTP trata conflito de exclusão/nota sem resposta interna nem persistência parcial", async () => {
    const { a, author, order } = await fixture();
    await testPrisma.serviceOrder.update({ where: { id: order.id }, data: { technicianId: author.id } });
    const [deleter, observer] = await Promise.all([connectTestClient(), connectTestClient()]);
    let response: Promise<request.Response> | undefined;
    let deletion: ReturnType<typeof outcome> | undefined;
    try {
      const deleterPid = await pid(deleter);
      await deleter.query("BEGIN");
      await deleter.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE', [author.id]);
      const session = authAs(author.id, author.role, a.id);
      response = request(app).post(`/service-orders/${order.id}/notes`)
        .set("x-tenant-slug", a.slug).set("Cookie", session.cookie)
        .set("x-csrf-token", session.csrfHeader).send({ content: "Concorrente HTTP" }).then(r => r);
      let writerPid: number | undefined;
      const deadline = Date.now() + 5000;
      while (!writerPid && Date.now() < deadline) {
        const found = await observer.query(`SELECT pid FROM pg_stat_activity
          WHERE datname=current_database() AND $1::int = ANY(pg_blocking_pids(pid))
            AND query LIKE '%ServiceOrderNote%'`, [deleterPid]);
        writerPid = found.rows[0]?.pid;
        if (!writerPid) await new Promise(resolve => setImmediate(resolve));
      }
      expect(writerPid).toBeTypeOf("number");
      deletion = outcome(deleter.query('DELETE FROM "User" WHERE id=$1', [author.id]));
      await waitForBlock(observer, deleterPid, writerPid!);
      const deleted = await deletion;
      await deleter.query(deleted.error ? "ROLLBACK" : "COMMIT");
      const result = await response;
      if (deleted.error) {
        expect(deleted.error.code).toBe("40P01");
        expect(result.status).toBe(201);
        await deleter.query('DELETE FROM "User" WHERE id=$1', [author.id]);
      } else {
        expect(result.status).toBe(409);
        expect(result.body).toEqual({ error: "A operação entrou em conflito com outra alteração. Tente novamente." });
      }
      await assertDeletedHistory("note", order.id, author.id, result.status === 201 ? 1 : 0);
    } finally {
      await deleter.query("ROLLBACK"); await deletion; await response;
      await Promise.all([deleter.end(), observer.end()]);
    }
  }, 15000);
  it.each(["note", "event"] as const)(
    "%s: gravação primeiro permite excluir técnico preservando histórico", async kind => {
      const { author, order } = await fixture();
      await testPrisma.serviceOrder.update({ where: { id: order.id }, data: { technicianId: author.id } });
      const [writer, deleter, observer] = await Promise.all([connectTestClient(), connectTestClient(), connectTestClient()]);
      let deletion: ReturnType<typeof outcome> | undefined;
      try {
        const writerPid = await pid(writer), deleterPid = await pid(deleter);
        await writer.query("BEGIN"); await deleter.query("BEGIN");
        await insertHistory(writer, kind, order.id, author.id);
        deletion = outcome(deleter.query('DELETE FROM "User" WHERE id=$1', [author.id]));
        await waitForBlock(observer, deleterPid, writerPid);
        await writer.query("COMMIT");
        expect((await deletion).error).toBeUndefined();
        await deleter.query("COMMIT");
        await assertDeletedHistory(kind, order.id, author.id, 1);
      } finally {
        await writer.query("ROLLBACK"); await deleter.query("ROLLBACK");
        await deletion; await Promise.all([writer.end(), deleter.end(), observer.end()]);
      }
    }, 15000,
  );

  it.each(["note", "event"] as const)(
    "%s: inversão User→ordem e ordem→User detecta deadlock sem persistência parcial", async kind => {
      const { author, order } = await fixture();
      await testPrisma.serviceOrder.update({ where: { id: order.id }, data: { technicianId: author.id } });
      const [writer, deleter, observer] = await Promise.all([connectTestClient(), connectTestClient(), connectTestClient()]);
      let writing: ReturnType<typeof outcome> | undefined;
      let deleting: ReturnType<typeof outcome> | undefined;
      try {
        const writerPid = await pid(writer), deleterPid = await pid(deleter);
        await writer.query("BEGIN"); await deleter.query("BEGIN");
        await deleter.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE', [author.id]);
        writing = outcome(insertHistory(writer, kind, order.id, author.id));
        await waitForBlock(observer, writerPid, deleterPid);
        deleting = outcome(deleter.query('DELETE FROM "User" WHERE id=$1', [author.id]));
        // Both operations have now reached the opposing resource. PostgreSQL
        // detects the cycle; either victim is allowed, ONLY 40P01 is accepted.
        await waitForBlock(observer, deleterPid, writerPid);
        const [written, deleted] = await Promise.all([writing, deleting]);
        expect([written, deleted].filter(r => r.error?.code === "40P01")).toHaveLength(1);
        expect([written, deleted].filter(r => !r.error)).toHaveLength(1);
        await writer.query(written.error ? "ROLLBACK" : "COMMIT");
        await deleter.query(deleted.error ? "ROLLBACK" : "COMMIT");
        if (deleted.error) {
          // Explicit fresh transaction retry of the aborted delete; never
          // retry the statement in the already aborted transaction.
          await deleter.query('DELETE FROM "User" WHERE id=$1', [author.id]);
        }
        await assertDeletedHistory(kind, order.id, author.id, written.error ? 0 : 1);
      } finally {
        await writer.query("ROLLBACK"); await deleter.query("ROLLBACK");
        await writing; await deleting;
        await Promise.all([writer.end(), deleter.end(), observer.end()]);
      }
    }, 15000,
  );
  it.each([
    ["READ COMMITTED", "note"], ["REPEATABLE READ", "note"],
    ["READ COMMITTED", "event"], ["REPEATABLE READ", "event"],
  ] as const)(
    "%s/%s: histórico primeiro impede transferência com snapshot anterior", async (isolation, kind) => {
      const { a, b, author, order } = await fixture();
      const before = await historySnapshot();
      const [writer, mover, observer] = await Promise.all([connectTestClient(), connectTestClient(), connectTestClient()]);
      let pending: ReturnType<typeof outcome> | undefined;
      try {
        const writerPid = await pid(writer), moverPid = await pid(mover);
        await mover.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        // Establish snapshot BEFORE history insertion, including the author.
        await mover.query('SELECT "tenantId" FROM "User" WHERE id=$1', [author.id]);
        await writer.query("BEGIN");
        await insertHistory(writer, kind, order.id, author.id);
        pending = outcome(mover.query('UPDATE "User" SET "tenantId"=$1 WHERE id=$2', [b.id, author.id]));
        await waitForBlock(observer, moverPid, writerPid);
        await writer.query("COMMIT");
        const result = await pending;
        expect(result.error?.code).toBe(isolation === "REPEATABLE READ" ? "40001" : "23514");
        await mover.query("ROLLBACK");
        expect((await testPrisma.user.findUniqueOrThrow({ where: { id: author.id } })).tenantId).toBe(a.id);
        expect(kind === "note" ? await testPrisma.serviceOrderNote.count() : await testPrisma.serviceOrderEvent.count()).toBe(1);
        await assertConsistent();
        const after = await historySnapshot();
        expect(after.orders).toEqual(before.orders); expect(after.users).toEqual(before.users);
      } finally {
        await writer.query("ROLLBACK"); await mover.query("ROLLBACK");
        await pending; await Promise.all([writer.end(), mover.end(), observer.end()]);
      }
    }, 15000,
  );

  it.each([
    ["READ COMMITTED", "note"], ["REPEATABLE READ", "note"],
    ["READ COMMITTED", "event"], ["REPEATABLE READ", "event"],
  ] as const)(
    "%s/%s: transferência primeiro impede gravação pelo autor antigo", async (isolation, kind) => {
      const { b, author, order } = await fixture();
      const before = await historySnapshot();
      const [writer, mover, observer] = await Promise.all([connectTestClient(), connectTestClient(), connectTestClient()]);
      let pending: ReturnType<typeof outcome> | undefined;
      try {
        const writerPid = await pid(writer), moverPid = await pid(mover);
        await writer.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await writer.query('SELECT id FROM "User" WHERE id=$1', [author.id]);
        await mover.query("BEGIN");
        await mover.query('UPDATE "User" SET "tenantId"=$1 WHERE id=$2', [b.id, author.id]);
        pending = outcome(insertHistory(writer, kind, order.id, author.id));
        await waitForBlock(observer, writerPid, moverPid);
        await mover.query("COMMIT");
        expect((await pending).error?.code).toBe(isolation === "REPEATABLE READ" ? "40001" : "23514");
        await writer.query("ROLLBACK");
        expect((await testPrisma.user.findUniqueOrThrow({ where: { id: author.id } })).tenantId).toBe(b.id);
        expect(await testPrisma.serviceOrderNote.count()).toBe(0);
        expect(await testPrisma.serviceOrderEvent.count()).toBe(0);
        await assertConsistent();
        expect((await historySnapshot()).orders).toEqual(before.orders);
        expect((await historySnapshot()).users).toEqual(before.users.map(u => u.id === author.id ? { ...u, tenantId: b.id } : u));
      } finally {
        await mover.query("ROLLBACK"); await writer.query("ROLLBACK");
        await pending; await Promise.all([writer.end(), mover.end(), observer.end()]);
      }
    }, 15000,
  );
});

async function insertHistory(client: Awaited<ReturnType<typeof connectTestClient>>, kind: "note" | "event", orderId: string, authorId: string) {
  return kind === "note"
    ? client.query('INSERT INTO "ServiceOrderNote" (id,"serviceOrderId","authorId",content) VALUES ($1,$2,$3,\'Nota\')', [randomUUID(), orderId, authorId])
    : client.query(`INSERT INTO "ServiceOrderEvent" (id,"serviceOrderId","actorId",type,"newTechnicianId") VALUES ($1,$2,$3,'TECHNICIAN_ASSIGNED',$3)`, [randomUUID(), orderId, authorId]);
}

async function assertDeletedHistory(kind: "note" | "event", orderId: string, authorId: string, count: number) {
  expect(await testPrisma.user.findUnique({ where: { id: authorId } })).toBeNull();
  expect((await testPrisma.serviceOrder.findUniqueOrThrow({ where: { id: orderId } })).technicianId).toBeNull();
  if (kind === "note") {
    const notes = await testPrisma.serviceOrderNote.findMany();
    expect(notes).toHaveLength(count);
    if (count) expect(notes[0]?.authorId).toBeNull();
  } else {
    const events = await testPrisma.serviceOrderEvent.findMany();
    expect(events).toHaveLength(count);
    if (count) expect(events[0]).toMatchObject({ actorId: null, newTechnicianId: authorId });
  }
  await assertConsistent();
}
