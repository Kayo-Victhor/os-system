// Separate process: the application's real singleton must use the disposable
// upgraded database, never the integration runner's os_system_test singleton.
import assert from "node:assert/strict";
import request from "supertest";
import app from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { authAs } from "./auth.js";

const url = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  || !/^\/os_system_upgrade_test_[a-f0-9]+$/.test(url.pathname)) {
  throw new Error("Probe exige banco temporário local criado pelo teste de upgrade");
}
const [userId, tenantId, orderId] = process.argv.slice(2);
assert.ok(userId && tenantId && orderId);
const session = authAs(userId, "ADMIN", tenantId);
try {
  for (const method of ["get", "patch", "delete"] as const) {
    await request(app)[method](`/service-orders/${orderId}`)
      .set("x-tenant-slug", "os-system").set("Cookie", session.cookie)
      .set("x-csrf-token", session.csrfHeader)
      .send(method === "patch" ? { title: "Adoção indevida" } : {}).expect(404);
  }
  const response = await request(app).get("/service-orders")
    .set("x-tenant-slug", "os-system").set("Cookie", session.cookie).expect(200);
  assert.deepEqual(response.body.items, []);
  assert.equal(response.body.pagination.total, 0);
  // This probe intentionally targets the historical nullable schema. Do not
  // deserialize a legacy NULL through the current required-field Prisma type.
  const [legacy] = await prisma.$queryRaw<Array<{ tenantId: string | null }>>`SELECT "tenantId" FROM "ServiceOrder" WHERE id=${orderId}`;
  assert.equal(legacy?.tenantId, null);
} finally {
  await prisma.$disconnect();
}
