import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, cp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "pg";
import { withUpgradeResources } from "../tests/helpers/upgrade-resources.ts";
import { localTestUrl } from "../tests/helpers/postgres-concurrency.ts";
import { collectPreflight, parseTarget, REMEDIATION, TABLES, checksum } from "./tenant-preflight.mjs";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const prismaBin = path.join(path.dirname(require.resolve("prisma/package.json")), "build/index.js");
const migrations = path.resolve("prisma/migrations");
const sha = "7a4e2636084128fab5ada7091a16c1d01919b03a";
const initial = "00000000-0000-4000-8000-000000000001";
const stamp = new Date("2026-01-01T12:00:00Z");

// Explicit test configuration, never dotenv or an ambient DATABASE_URL. Reuse
// the existing guard; this connection only creates/removes owned temp databases.
if (!process.env.TENANT_PREFLIGHT_TEST_DATABASE_URL) throw new Error("Configure explicitamente TENANT_PREFLIGHT_TEST_DATABASE_URL para PostgreSQL local/os_system_test.");
process.env.DATABASE_URL = process.env.TENANT_PREFLIGHT_TEST_DATABASE_URL;
const source = localTestUrl();

async function scenario(mode) {
  const admin = new Client({ connectionString: source.toString() });
  const name = `os_system_upgrade_test_${randomUUID().replaceAll("-", "")}`;
  const directory = await mkdtemp(path.join(tmpdir(), "os-system-upgrade-test-"));
  const targetUrl = new URL(source); targetUrl.pathname = `/${name}`;
  let created = false, db;
  await withUpgradeResources(directory, admin, async () => {
    await admin.query(`CREATE DATABASE "${name}"`); created = true;
    const copied = path.join(directory, "migrations");
    await cp(migrations, copied, { recursive: true, filter: file => file === migrations
      || path.basename(file) === "migration_lock.toml" || path.relative(migrations, file).split(path.sep)[0] < REMEDIATION });
    const config = path.join(directory, "prisma.config.ts");
    await writeFile(config, `export default ${JSON.stringify({ schema: path.resolve("prisma/schema.prisma"), migrations: { path: copied }, datasource: { url: targetUrl.toString() } })};\n`, { mode: 0o600 });
    try {
      await exec(process.execPath, [prismaBin, "migrate", "deploy", "--config", config], {
        env: { ...process.env, DATABASE_URL: targetUrl.toString() }, timeout: 45000,
      });
    } catch { throw new Error("Falha ao construir histórico real na base efêmera; configuração não divulgada."); }
    db = new Client({ connectionString: targetUrl.toString() }); await db.connect();
    assert.equal((await db.query('SELECT count(*)::int AS n FROM public."_prisma_migrations" WHERE finished_at IS NOT NULL')).rows[0].n, 33);
    // Privileged corruption simulation ONLY in this owned disposable database.
    // Restore definitions before either inventory or migration. No historical
    // migration is edited; real normal writes retain all FK/trigger protections.
    const foreignKeys = (await db.query(`SELECT r.relname AS "table",c.conname AS name,pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid JOIN pg_namespace n ON n.oid=r.relnamespace
      WHERE c.contype='f' AND n.nspname='public' AND r.relname=ANY($1::text[]) ORDER BY r.relname,c.conname`, [TABLES])).rows;
    for (const fk of foreignKeys) await db.query(`ALTER TABLE public."${fk.table}" DROP CONSTRAINT "${fk.name}"`);
    await db.query('ALTER TABLE public."ServiceOrder" DROP CONSTRAINT "ServiceOrder_requires_tenant_check"');
    for (const table of ["ServiceOrderNote", "ServiceOrderEvent"]) await db.query(`ALTER TABLE public."${table}" DISABLE TRIGGER "${table}_tenant_guard"`);
    const updated = new Set((await db.query("SELECT table_name FROM information_schema.columns WHERE table_schema='public' AND column_name='updatedAt'")).rows.map(r => r.table_name));
    const secrets = ["fixture-private-password", "fixture-private-payload"];
    const add = async (table, data) => {
      assert.ok(TABLES.includes(table));
      const row = { id: randomUUID(), ...(updated.has(table) ? { updatedAt: stamp } : {}), ...data };
      const keys = Object.keys(row);
      return (await db.query(`INSERT INTO public."${table}" (${keys.map(k => `"${k}"`).join(",")})
        VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`, Object.values(row))).rows[0];
    };
    const user = tenantId => add("User", { tenantId, name: "Fixture", email: `private-${randomUUID()}@example.test`, password: secrets[0], role: "ADMIN" });
    const customer = tenantId => add("Customer", { tenantId, name: "Fixture" });
    const account = (tenantId, c) => add("CustomerAccount", { tenantId, customerId: c.id, email: `private-${randomUUID()}@example.test`, passwordHash: secrets[0] });
    const pending = tenantId => add("PendingCustomerRegistration", { tenantId, name: "Fixture", email: `private-${randomUUID()}@example.test`, passwordHash: secrets[0], expiresAt: stamp });
    const order = (tenantId, c, u, technicianId = null) => add("ServiceOrder", { tenantId, customerId: c.id, createdById: u.id,
      technicianId, title: "Fixture", description: "Fixture", createdAt: stamp, resolutionSlaMinutes: 60, resolutionDueAt: stamp });
    const token = (table, field, id) => {
      const tokenHash = randomUUID(); secrets.push(tokenHash);
      return add(table, { [field]: id, tokenHash, expiresAt: stamp });
    };
    const outbox = (tenantId, type, relatedEntityId, status = "SENT") => add("EmailOutbox", { tenantId, type, relatedEntityId, status,
      recipient: "private-recipient@example.test", payload: { token: secrets[1] }, deduplicationKey: randomUUID() });
    const b = await add("Tenant", { name: "B", slug: `preflight-${randomUUID()}` });
    const ua = await user(initial), ub = await user(b.id), un = await user(null), um = await user(randomUUID());
    const ca = await customer(initial), cb = await customer(b.id), cn = await customer(null), cm = await customer(randomUUID());
    const aa = await account(initial, ca), ab = await account(b.id, cb), an = await account(null, await customer(initial));
    await account(randomUUID(), await customer(b.id));
    await account(initial, await customer(b.id));
    await account(initial, { id: randomUUID() });
    await account(initial, cn); await account(initial, cm);
    const pa = await pending(initial), pb = await pending(b.id), pn = await pending(null); await pending(randomUUID());
    const oa = await order(initial, ca, ua); await order(b.id, cb, ub);
    const optional = [await order(initial, ca, ua, un.id), await order(initial, ca, ua, ub.id), await order(initial, ca, ua, randomUUID())];
    const on = await order(null, ca, ua); await order(randomUUID(), ca, ua);
    await order(initial, cb, ua); await order(initial, ca, ub); await order(initial, cn, ua); await order(initial, ca, un);
    await order(initial, { id: randomUUID() }, ua); await order(initial, ca, { id: randomUUID() });
    for (const [serviceOrderId, authorId] of [[oa.id, ua.id], [oa.id, null], [on.id, ua.id], [randomUUID(), ua.id], [oa.id, ub.id], [oa.id, un.id], [oa.id, randomUUID()]]) {
      await add("ServiceOrderNote", { serviceOrderId, authorId, content: "Private note" });
    }
    for (const [serviceOrderId, actorId, previousTechnicianId] of [[oa.id, ua.id, null], [oa.id, null, null], [on.id, ua.id, null],
      [randomUUID(), ua.id, null], [oa.id, ub.id, null], [oa.id, un.id, null], [oa.id, randomUUID(), null], [oa.id, ua.id, ub.id],
      [oa.id, ua.id, un.id], [oa.id, ua.id, randomUUID()]]) {
      await add("ServiceOrderEvent", { serviceOrderId, actorId, previousTechnicianId, type: "CREATED" });
    }
    await add("ServiceOrderEvent", { serviceOrderId: oa.id, actorId: ua.id, newTechnicianId: ub.id, type: "TECHNICIAN_ASSIGNED" });
    for (const u of [ua, ub, un, um]) await token("RefreshToken", "userId", u.id);
    await token("RefreshToken", "userId", randomUUID());
    for (const a of [aa, ab, an, { id: randomUUID() }]) {
      const s = await add("CustomerSession", { customerAccountId: a.id, expiresAt: stamp });
      await token("CustomerSessionRefreshToken", "customerSessionId", s.id);
    }
    await token("CustomerSessionRefreshToken", "customerSessionId", randomUUID());
    const chains = [
      ["INTERNAL_PASSWORD_RESET", "PasswordResetToken", "userId", [ua, ub, un], "User"],
      ["CUSTOMER_PASSWORD_RESET", "CustomerAccountPasswordResetToken", "customerAccountId", [aa, ab, an], "CustomerAccount"],
      ["CUSTOMER_REGISTRATION_VERIFICATION", "PendingCustomerRegistrationToken", "pendingRegistrationId", [pa, pb, pn], "PendingCustomerRegistration"],
    ];
    for (const [type, name, field, parents] of chains) {
      for (const [index, parent] of parents.entries()) {
        const t = await token(name, field, parent.id);
        await outbox(index === 1 ? b.id : initial, type, t.id);
        if (index === 1) await outbox(initial, type, t.id); // Valid tenant, cross-company token.
      }
      const detached = await token(name, field, randomUUID());
      await outbox(initial, type, detached.id, "PENDING"); // Parent missing, retained with diagnostic.
      await outbox(initial, type, randomUUID(), "PENDING"); // Token missing, retained with diagnostic.
      await outbox(null, type, randomUUID());
      await outbox(randomUUID(), type, randomUUID());
    }
    for (const fk of foreignKeys) await db.query(`ALTER TABLE public."${fk.table}" ADD CONSTRAINT "${fk.name}" ${fk.definition.replace(/ NOT VALID$/, "")} NOT VALID`);
    await db.query('ALTER TABLE public."ServiceOrder" ADD CONSTRAINT "ServiceOrder_requires_tenant_check" CHECK ("tenantId" IS NOT NULL) NOT VALID');
    for (const table of ["ServiceOrderNote", "ServiceOrderEvent"]) await db.query(`ALTER TABLE public."${table}" ENABLE TRIGGER "${table}_tenant_guard"`);
    if (mode === "collision") await db.query('UPDATE public."CustomerAccount" SET email=$1 WHERE id=$2', [ua.email, aa.id]);
    if (mode === "unknown-type") {
      await db.query(`ALTER TYPE public."EmailOutboxType" ADD VALUE 'PREFLIGHT_UNKNOWN_TYPE'`);
      await outbox(initial, "PREFLIGHT_UNKNOWN_TYPE", randomUUID());
    }
    const role = (await db.query("SELECT current_user AS role")).rows[0].role;
    const target = parseTarget(["--target-env", "EXPLICIT_PREFLIGHT_URL", "--expected-host", source.hostname, "--expected-port", source.port || "5432",
      "--expected-database", name, "--expected-user", role, "--schema", "public", "--release-sha", sha], { EXPLICIT_PREFLIGHT_URL: targetUrl.toString() });
    const snapshot = async () => {
      const entries = [];
      for (const table of TABLES) entries.push([table,
        (await db.query(`SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY id),'[]') AS rows FROM public."${table}" r`)).rows[0].rows]);
      return Object.fromEntries(entries);
    };
    const before = await snapshot();
    await assert.rejects(collectPreflight(db, { ...target, expectedDatabase: "os_system" }), /DATABASE_IDENTITY/);
    const report = await collectPreflight(db, target);
    assert.deepEqual(await snapshot(), before); // Inventory itself never changes data.
    const serialized = JSON.stringify(report);
    for (const value of [...secrets, ua.email, aa.email, "private-recipient@example.test", "Private note"]) assert.ok(!serialized.includes(value));
    const { checksum: digest, ...body } = report;
    assert.equal(digest.value, checksum(body));
    assert.equal(report.database.readOnly, "on"); assert.equal(report.database.isolation, "repeatable read");
    assert.equal(report.records.length, new Set(report.records.map(r => JSON.stringify([r.entity, r.id, r.operation]))).size);
    const sql = await readFile(path.join(migrations, REMEDIATION, "migration.sql"), "utf8");
    if (mode !== "equivalent") {
      assert.equal(report.predictionApplicable, false);
      assert.ok(report.migrationAborts.some(r => r.reasons?.includes(mode === "collision" ? "AMBIGUOUS_IDENTITY" : "UNKNOWN_OUTBOX_TYPE")));
      await assert.rejects(db.query(sql), mode === "collision" ? /ambiguous User\/CustomerAccount/ : /unknown outbox type/);
      assert.deepEqual(await snapshot(), before);
      return;
    }
    assert.equal(report.predictionApplicable, true);
    assert.equal(report.totals.diagnosticRecords, 6);
    assert.equal(report.totals.changedReferences, optional.length);
    assert.ok(report.records.some(r => r.reasons.includes("MISSING_TENANT")));
    assert.ok(report.records.some(r => r.reasons.includes("CROSS_TENANT_REFERENCE")));
    assert.ok(report.records.some(r => r.reasons.length > 1));
    // The ONLY remediation execution is the unmodified production SQL, against
    // this owned random temp DB. Never os_system_test/development/production.
    await db.query(sql);
    const after = await snapshot();
    const actual = [];
    for (const table of TABLES) {
      const byId = new Map(after[table].map(r => [r.id, r]));
      for (const row of before[table]) {
        const survivor = byId.get(row.id);
        if (!survivor) actual.push(`${table}:${row.id}:DELETE`);
        else if (table === "ServiceOrder" && row.technicianId !== survivor.technicianId) {
          assert.equal(survivor.technicianId, null);
          assert.deepEqual({ ...row, technicianId: null }, survivor);
          actual.push(`${table}:${row.id}:CLEAR_TECHNICIAN`);
        } else assert.deepEqual(survivor, row);
      }
      assert.ok(after[table].every(r => before[table].some(old => old.id === r.id)));
    }
    const predicted = report.records.filter(r => ["DELETE", "CLEAR_TECHNICIAN"].includes(r.operation)).map(r => `${r.entity}:${r.id}:${r.operation}`);
    assert.deepEqual(actual.sort(), predicted.sort());
    assert.equal(report.totals.deletedRecords, actual.filter(r => r.endsWith(":DELETE")).length);
    const postflight = await collectPreflight(db, target);
    assert.equal(postflight.totals.deletedRecords, 0);
    assert.equal(postflight.totals.changedReferences, 0);
    assert.ok(postflight.schema.tenantColumns.length === 6 && postflight.schema.tenantColumns.every(column => column.nullable === "NO"));
    for (const constraint of ["ServiceOrder_requires_tenant_check", "ServiceOrder_tenant_customer_fkey", "ServiceOrder_tenant_creator_fkey",
      "ServiceOrder_tenant_technician_fkey", "CustomerAccount_tenant_customer_fkey"]) {
      assert.ok(postflight.schema.constraints.some(row => row.name === constraint && row.validated));
    }
    console.log(JSON.stringify({ scenario: mode, predictedDeletions: report.totals.deletedRecords,
      clearedAssignments: report.totals.changedReferences, retainedOutboxDiagnostics: report.totals.diagnosticRecords }));
  }, async () => {
    await db?.end();
    if (!created) return;
    const found = await admin.query(`SELECT d.datname FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba
      WHERE d.datname=$1 AND r.rolname=current_user AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=$1)`, [name]);
    if (found.rowCount !== 1 || !/^os_system_upgrade_test_[a-f0-9]{32}$/.test(name)) throw new Error("Limpeza recusada: base temporária inesperada");
    await admin.query(`DROP DATABASE "${name}"`);
    assert.equal((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount, 0);
  });
}

for (const mode of ["equivalent", "collision", "unknown-type"]) {
  test(`preflight equivale à migration real: ${mode}`, { timeout: 120000 }, () => scenario(mode));
}
