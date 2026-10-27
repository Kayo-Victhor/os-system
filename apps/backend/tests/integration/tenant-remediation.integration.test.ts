import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, cp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "pg";
import { localTestUrl } from "../helpers/postgres-concurrency.js";
import { withUpgradeResources } from "../helpers/upgrade-resources.js";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const prismaBin = path.join(path.dirname(require.resolve("prisma/package.json")), "build/index.js");
const migration = "20261027120000_remediate_orphans_require_tenant";
const operational = "20261026120000_enforce_operational_tenant_integrity";
const migrations = path.resolve("prisma/migrations");
const initial = "00000000-0000-4000-8000-000000000001";
const roots = ["User", "Customer", "CustomerAccount", "ServiceOrder", "PendingCustomerRegistration", "EmailOutbox"];
const tables = ["Tenant", ...roots, "RefreshToken", "PasswordResetToken", "CustomerSession",
  "CustomerSessionRefreshToken", "CustomerAccountPasswordResetToken", "PendingCustomerRegistrationToken", "ServiceOrderNote", "ServiceOrderEvent"];
type Row = Record<string, unknown> & { id: string };
type Scenario = "empty" | "cleanup" | "ambiguous" | "rollback";

async function scenario(mode: Scenario) {
  const source = localTestUrl();
  const admin = new Client({ connectionString: source.toString() });
  const database = `os_system_upgrade_test_${randomUUID().replaceAll("-", "")}`;
  const directory = await mkdtemp(path.join(tmpdir(), "os-system-upgrade-test-"));
  const target = new URL(source); target.pathname = `/${database}`;
  let created = false;
  let client: Client | undefined;
  await withUpgradeResources(directory, admin, async () => {
    await admin.query(`CREATE DATABASE "${database}"`); created = true;
    const copied = path.join(directory, "migrations");
    await cp(migrations, copied, { recursive: true, filter: name => name === migrations
      || path.basename(name) === "migration_lock.toml"
      || path.relative(migrations, name).split(path.sep)[0]! < (mode === "empty" ? "z" : operational) });
    const config = path.join(directory, "prisma.config.ts");
    await writeFile(config, `export default ${JSON.stringify({ schema: path.resolve("prisma/schema.prisma"), migrations: { path: copied }, datasource: { url: target.toString() } })};\n`, { mode: 0o600 });
    let diagnostic = "";
    const deploy = async () => {
      try {
        await exec(process.execPath, [prismaBin, "migrate", "deploy", "--config", config], { env: { ...process.env, DATABASE_URL: target.toString() }, timeout: 45000 });
        return true;
      } catch (error) {
        const result = error as { stderr?: string; stdout?: string };
        diagnostic = `${result.stderr ?? ""}${result.stdout ?? ""}`;
        return false; // Never dump raw configuration/provider output.
      }
    };
    expect(await deploy()).toBe(true);
    client = new Client({ connectionString: target.toString() }); await client.connect();
    const db = client;
    const invalid = new Map(tables.map(table => [table, new Set<string>()]));
    const insert = async (table: string, data: Record<string, unknown>, bad = false): Promise<Row> => {
      if (!tables.includes(table)) throw new Error("Tabela de fixture não autorizada");
      const fields = { id: randomUUID(), ...data };
      const keys = Object.keys(fields);
      const result = await db.query<Row>(`INSERT INTO "${table}" (${keys.map(key => `"${key}"`).join(",")}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(",")}) RETURNING *`, Object.values(fields));
      const row = result.rows[0]!;
      if (bad) invalid.get(table)!.add(row.id);
      return row;
    };
    const snapshot = async () => {
      const state: Record<string, Row[]> = {};
      for (const table of tables) state[table] = (await db.query(`SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY id),'[]') AS rows FROM "${table}" r`)).rows[0].rows;
      return state;
    };
    const nullable = async () => (await db.query(`SELECT table_name,is_nullable FROM information_schema.columns
      WHERE table_schema='public' AND column_name='tenantId' ORDER BY table_name`)).rows;
    if (mode === "empty") {
      expect(await nullable()).toHaveLength(6);
      expect((await nullable()).every(row => row.is_nullable === "NO")).toBe(true);
      expect((await db.query('SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')).rows[0].n).toBe(34);
      return;
    }

    const stamp = new Date("2026-10-01T12:00:00Z");
    const b = await insert("Tenant", { name: "B", slug: "remediation-b", updatedAt: stamp });
    const user = (tenantId: string | null, email: string, bad = false) => insert("User", { name: "Fixture", email, password: "test-hash", role: "ADMIN", isPrimaryAdmin: !bad, tenantId, updatedAt: stamp }, bad);
    const customer = (tenantId: string | null, bad = false) => insert("Customer", { name: "Fixture", tenantId, updatedAt: stamp }, bad);
    const ua = await user(initial, "staff-a@example.test"), ub = await user(b.id, "staff-b@example.test");
    const orphanUser = await user(null, "orphan@example.test", true);
    const ca = await customer(initial), cb = await customer(b.id), spareB = await customer(b.id);
    const orphanCustomer = await customer(null, true);
    const account = (c: Row, tenantId: string | null, bad = false) => insert("CustomerAccount", { customerId: c.id, tenantId, email: `${c.id}@example.test`, passwordHash: "test-hash", emailVerifiedAt: stamp, updatedAt: stamp }, bad);
    const aa = await account(ca, initial), ab = await account(cb, b.id), ao = await account(orphanCustomer, null, true);
    const validCustomerWithOrphanAccount = await customer(initial);
    await account(validCustomerWithOrphanAccount, null, true);
    const order = (c: Row, creator: Row, tenantId: string | null, bad = false) => insert("ServiceOrder", { title: "Fixture", description: "Migration fixture", customerId: c.id, createdById: creator.id, tenantId, createdAt: stamp, updatedAt: stamp, resolutionSlaMinutes: 60, resolutionDueAt: stamp }, bad);
    const oa = await order(ca, ua, initial), ob = await order(cb, ub, b.id), oo = await order(orphanCustomer, orphanUser, null, true);
    await insert("ServiceOrderNote", { serviceOrderId: oo.id, authorId: ua.id, content: "Invalid parent" }, true);
    await insert("ServiceOrderEvent", { serviceOrderId: oo.id, actorId: ua.id, type: "CREATED" }, true);
    await insert("ServiceOrderNote", { serviceOrderId: oa.id, authorId: ua.id, content: "Preserve" });
    await insert("ServiceOrderEvent", { serviceOrderId: ob.id, actorId: ub.id, type: "CREATED" });
    const pending = (tenantId: string | null, bad = false) => insert("PendingCustomerRegistration", { tenantId, name: "Fixture", email: `${randomUUID()}@example.test`, passwordHash: "test-hash", expiresAt: new Date("2027-01-01Z"), updatedAt: stamp }, bad);
    const pa = await pending(initial), pb = await pending(b.id), po = await pending(null, true);
    const outbox = (tenantId: string | null, type: string, relatedEntityId: string, bad = false) => insert("EmailOutbox", { tenantId, type, relatedEntityId, recipient: "fixture@example.test", payload: {}, deduplicationKey: randomUUID(), status: "SENT", updatedAt: stamp }, bad);
    for (const [u, tenantId, bad] of [[ua, initial, false], [ub, b.id, false], [orphanUser, null, true]] as const) {
      await insert("RefreshToken", { userId: u.id, tokenHash: randomUUID(), expiresAt: stamp }, bad);
      const reset = await insert("PasswordResetToken", { userId: u.id, tokenHash: randomUUID(), expiresAt: stamp }, bad);
      await outbox(tenantId ?? initial, "INTERNAL_PASSWORD_RESET", reset.id, bad);
    }
    for (const [a, tenantId, bad] of [[aa, initial, false], [ab, b.id, false], [ao, null, true]] as const) {
      const s = await insert("CustomerSession", { customerAccountId: a.id, expiresAt: stamp }, bad);
      await insert("CustomerSessionRefreshToken", { customerSessionId: s.id, tokenHash: randomUUID(), expiresAt: stamp }, bad);
      const reset = await insert("CustomerAccountPasswordResetToken", { customerAccountId: a.id, tokenHash: randomUUID(), expiresAt: stamp }, bad);
      await outbox(tenantId ?? initial, "CUSTOMER_PASSWORD_RESET", reset.id, bad);
    }
    for (const [p, tenantId, bad] of [[pa, initial, false], [pb, b.id, false], [po, null, true]] as const) {
      const t = await insert("PendingCustomerRegistrationToken", { pendingRegistrationId: p.id, tokenHash: randomUUID(), expiresAt: stamp }, bad);
      await outbox(tenantId ?? initial, "CUSTOMER_REGISTRATION_VERIFICATION", t.id, bad);
    }
    await outbox(null, "INTERNAL_PASSWORD_RESET", randomUUID(), true);
    await outbox(initial, "INTERNAL_PASSWORD_RESET", randomUUID()); // Legitimate sent history whose token was retained/deleted independently.

    // Upgrade the actual 29-migration schema to the actual previous 33-migration
    // schema, with the old nullable order preserved by NOT VALID.
    await cp(migrations, copied, { recursive: true, filter: name => name === migrations || path.relative(migrations, name).split(path.sep)[0]! < migration });
    expect(await deploy()).toBe(true);
    expect((await db.query('SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')).rows[0].n).toBe(33);

    // Simulate privileged legacy corruption ONLY in this disposable database.
    // Restore all definitions before running remediation; NOT VALID allows the
    // deliberately inconsistent existing fixture, not future invalid writes.
    for (const name of ["customer", "creator", "technician"]) await db.query(`ALTER TABLE "ServiceOrder" DROP CONSTRAINT "ServiceOrder_tenant_${name}_fkey"`);
    await db.query('ALTER TABLE "CustomerAccount" DROP CONSTRAINT "CustomerAccount_tenant_customer_fkey"');
    await order(cb, ua, initial, true);
    await order(ca, ub, initial, true);
    await account(spareB, initial, true);
    await db.query('UPDATE "ServiceOrder" SET "technicianId"=$1 WHERE id=$2', [orphanUser.id, oa.id]);
    for (const [name, field, parent] of [["customer", "customerId", "Customer"], ["creator", "createdById", "User"], ["technician", "technicianId", "User"]]) {
      await db.query(`ALTER TABLE "ServiceOrder" ADD CONSTRAINT "ServiceOrder_tenant_${name}_fkey" FOREIGN KEY ("tenantId","${field}") REFERENCES "${parent}"("tenantId",id) NOT VALID`);
    }
    await db.query('ALTER TABLE "CustomerAccount" ADD CONSTRAINT "CustomerAccount_tenant_customer_fkey" FOREIGN KEY ("tenantId","customerId") REFERENCES "Customer"("tenantId",id) NOT VALID');
    await db.query('ALTER TABLE "ServiceOrderNote" DISABLE TRIGGER "ServiceOrderNote_tenant_guard"');
    await db.query('ALTER TABLE "ServiceOrderEvent" DISABLE TRIGGER "ServiceOrderEvent_tenant_guard"');
    await insert("ServiceOrderNote", { serviceOrderId: oa.id, authorId: orphanUser.id, content: "Invalid author" }, true);
    await insert("ServiceOrderEvent", { serviceOrderId: oa.id, actorId: ub.id, type: "CREATED" }, true);
    await insert("ServiceOrderEvent", { serviceOrderId: oa.id, actorId: ua.id, newTechnicianId: orphanUser.id, type: "TECHNICIAN_ASSIGNED" }, true);
    await db.query('ALTER TABLE "ServiceOrderNote" ENABLE TRIGGER "ServiceOrderNote_tenant_guard"');
    await db.query('ALTER TABLE "ServiceOrderEvent" ENABLE TRIGGER "ServiceOrderEvent_tenant_guard"');
    if (mode === "ambiguous") {
      const c = await customer(initial);
      await insert("CustomerAccount", { customerId: c.id, tenantId: initial, email: ua.email, passwordHash: "test-hash", updatedAt: stamp });
    }
    if (mode === "rollback") await db.query(`CREATE FUNCTION test_fail_remediation() RETURNS trigger AS $$ BEGIN
      IF OLD.id='${orphanUser.id}' THEN RAISE EXCEPTION 'forced remediation rollback'; END IF;
      RETURN OLD; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_fail_remediation BEFORE DELETE ON "User" FOR EACH ROW EXECUTE FUNCTION test_fail_remediation()`);
    const before = await snapshot();
    const triggers = async () => (await db.query(`SELECT tgname,tgenabled,pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname`)).rows;
    const beforeTriggers = await triggers();
    await cp(path.join(migrations, migration), path.join(copied, migration), { recursive: true });
    expect(await deploy()).toBe(mode === "cleanup");
    if (mode !== "cleanup") {
      expect(diagnostic.includes(mode === "ambiguous" ? "ambiguous User/CustomerAccount identity" : "forced remediation rollback")).toBe(true);
      expect(await snapshot()).toEqual(before);
      expect((await nullable()).every(row => row.is_nullable === "YES")).toBe(true);
      expect(await triggers()).toEqual(beforeTriggers);
      return;
    }
    const expected = Object.fromEntries(tables.map(table => [table, before[table]!.filter(row => !invalid.get(table)!.has(row.id))
      .map(row => table === "ServiceOrder" && row.id === oa.id ? { ...row, technicianId: null } : row)]));
    expect(await snapshot()).toEqual(expected); // All surviving fields, timestamps, SLA, sessions and tokens.
    expect(await triggers()).toEqual(beforeTriggers);
    expect((await nullable()).every(row => row.is_nullable === "NO")).toBe(true);
    expect(await nullable()).toHaveLength(6);
    for (const table of roots) {
      expect((await db.query(`SELECT count(*)::int AS n FROM "${table}" r LEFT JOIN "Tenant" t ON t.id=r."tenantId" WHERE t.id IS NULL`)).rows[0].n).toBe(0);
      const sample = (await db.query(`SELECT * FROM "${table}" LIMIT 1`)).rows[0];
      await expect(insert(table, { ...sample, id: randomUUID(), tenantId: null })).rejects.toMatchObject({ code: "23502" });
    }
    const composite = await db.query(`SELECT conname,convalidated FROM pg_constraint WHERE conname IN
      ('ServiceOrder_tenant_customer_fkey','ServiceOrder_tenant_creator_fkey','ServiceOrder_tenant_technician_fkey','CustomerAccount_tenant_customer_fkey','ServiceOrder_requires_tenant_check')`);
    expect(composite.rows).toHaveLength(5); expect(composite.rows.every(row => row.convalidated)).toBe(true);
    expect((await db.query(`SELECT indexname FROM pg_indexes WHERE indexname IN
      ('User_tenant_email_ci_key','CustomerAccount_tenant_email_ci_key','PendingCustomerRegistration_tenant_email_ci_key','Customer_tenant_document_normalized_key','User_single_primary_admin_per_tenant_idx')`)).rows).toHaveLength(5);
    await expect(db.query('UPDATE "ServiceOrder" SET "customerId"=$1 WHERE id=$2', [cb.id, oa.id])).rejects.toMatchObject({ code: "23503" });
    await expect(db.query('UPDATE "CustomerAccount" SET "customerId"=$1 WHERE id=$2', [spareB.id, aa.id])).rejects.toMatchObject({ code: "23503" });
    await expect(insert("ServiceOrderNote", { serviceOrderId: oa.id, authorId: ub.id, content: "Cross tenant" })).rejects.toMatchObject({ code: "23514" });
    expect(await snapshot()).toEqual(expected);
    expect((await db.query('SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')).rows[0].n).toBe(34);
  }, async () => {
    await client?.end();
    if (!created) return;
    const found = await admin.query(`SELECT d.datname FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba
      WHERE d.datname=$1 AND r.rolname=current_user AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=$1)`, [database]);
    if (found.rowCount !== 1 || !/^os_system_upgrade_test_[a-f0-9]{32}$/.test(database)) throw new Error("Limpeza recusada: base temporária inesperada");
    await admin.query(`DROP DATABASE "${database}"`);
    expect((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount).toBe(0);
  });
}

describe("remediação definitiva com histórico PostgreSQL real", () => {
  it.each<Scenario>(["empty", "cleanup", "ambiguous", "rollback"])("%s: aplica ou reverte sem reassociação nem perda de dados válidos", mode => scenario(mode), 120000);
});
