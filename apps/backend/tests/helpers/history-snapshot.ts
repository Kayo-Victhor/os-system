import { testPrisma } from "./test-db.js";
import { localTestUrl } from "./postgres-concurrency.js";

export async function historySnapshot() {
  localTestUrl();
  const [snapshot] = await testPrisma.$queryRaw<Array<{
    orders: Array<Record<string, unknown>>;
    users: Array<Record<string, unknown>>;
    notes: Array<Record<string, unknown>>;
    events: Array<Record<string, unknown>>;
  }>>`
    SELECT
      (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.id), '[]'::jsonb) FROM "ServiceOrder" o) AS orders,
      (SELECT coalesce(jsonb_agg(to_jsonb(u) ORDER BY u.id), '[]'::jsonb) FROM
        (SELECT id,"tenantId",role,"createdAt","updatedAt" FROM "User") u) AS users,
      (SELECT coalesce(jsonb_agg(to_jsonb(n) ORDER BY n.id), '[]'::jsonb) FROM "ServiceOrderNote" n) AS notes,
      (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id), '[]'::jsonb) FROM "ServiceOrderEvent" e) AS events
  `;
  return snapshot!;
}
