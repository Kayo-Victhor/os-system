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
const migration = "20261026150000_scope_identity_uniqueness";
const initial = "00000000-0000-4000-8000-000000000001";
const migrations = path.resolve("prisma/migrations");
type Scenario = "empty" | "valid" | "email" | "document" | "cross-identity";

async function upgrade(scenario: Scenario) {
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
      || (scenario === "empty" && path.relative(migrations, name).split(path.sep)[0] === migration)
      || path.relative(migrations, name).split(path.sep)[0]! < migration });
    const config = path.join(directory, "prisma.config.ts");
    await writeFile(config, `export default ${JSON.stringify({ schema: path.resolve("prisma/schema.prisma"), migrations: { path: copied }, datasource: { url: target.toString() } })};\n`, { mode: 0o600 });
    let preflightFailure = false;
    const deploy = async () => {
      try {
        await exec(process.execPath, [prismaBin, "migrate", "deploy", "--config", config], { env: { ...process.env, DATABASE_URL: target.toString() }, timeout: 45000 });
        return true;
      } catch (error) {
        // Inspect only the expected diagnostic; never dump CLI/config output.
        const output = error as { stderr?: string; stdout?: string };
        preflightFailure = `${output.stderr ?? ""}${output.stdout ?? ""}`.includes("Identity preflight:");
        return false;
      }
    };
    expect(await deploy()).toBe(true);
    client = new Client({ connectionString: target.toString() }); await client.connect();
    const b = randomUUID(), orphan = randomUUID(), customer = randomUUID();
    const user = (id: string, tenant: string | null, email: string) => client!.query(`INSERT INTO "User"
      (id,name,email,password,role,"tenantId","updatedAt") VALUES ($1,'Upgrade',$2,'hash','ATTENDANT',$3,now())`, [id, email, tenant]);
    const customerRow = (id: string, tenant: string | null, document: string | null) => client!.query(`INSERT INTO "Customer"
      (id,name,document,"tenantId","updatedAt") VALUES ($1,'Upgrade',$2,$3,now())`, [id, document, tenant]);
    if (scenario !== "empty") {
      expect((await client.query('SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')).rows[0].n).toBe(32);
      await client.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'B','upgrade-identity-b',now())`, [b]);
      await user(randomUUID(), initial, "Mesmo@example.test");
      // Old global, case-sensitive index really rejects identical values.
      await expect(user(randomUUID(), b, "Mesmo@example.test")).rejects.toMatchObject({ code: "23505" });
      await user(randomUUID(), scenario === "email" ? initial : b, "mesmo@example.test");
      await customerRow(customer, initial, "123.456-00");
      await customerRow(randomUUID(), scenario === "document" ? initial : b, "12345600");
      if (scenario === "cross-identity") {
        await client.query(`INSERT INTO "CustomerAccount" (id,"customerId",email,"passwordHash","tenantId","updatedAt")
          VALUES ($1,$2,'MESMO@example.test','hash',$3,now())`, [randomUUID(), customer, initial]);
      }
      if (scenario === "valid") {
        // Quarantine is preserved, never adopted. No cleanup hidden in migration.
        await user(orphan, null, "orphan@example.test");
        const orphanCustomer = randomUUID(); await customerRow(orphanCustomer, null, null);
        await client.query(`INSERT INTO "CustomerAccount" (id,"customerId",email,"passwordHash","updatedAt") VALUES ($1,$2,'orphan-account@example.test','hash',now())`, [randomUUID(), orphanCustomer]);
        await client.query(`INSERT INTO "PendingCustomerRegistration" (id,name,email,"passwordHash","expiresAt","updatedAt") VALUES ($1,'Orphan','pending@example.test','hash',now()+interval '1 hour',now())`, [randomUUID()]);
        await client.query(`INSERT INTO "EmailOutbox" (id,type,recipient,payload,"deduplicationKey","relatedEntityId","updatedAt") VALUES ($1,'INTERNAL_PASSWORD_RESET','orphan@example.test','{}',$2,$3,now())`, [randomUUID(), randomUUID(), orphan]);
      }
      await cp(path.join(migrations, migration), path.join(copied, migration), { recursive: true });
      expect(await deploy()).toBe(scenario === "valid");
    }
    if (["email", "document", "cross-identity"].includes(scenario)) {
      const failure = await client.query('SELECT logs FROM "_prisma_migrations" WHERE migration_name=$1 AND finished_at IS NULL', [migration]);
      expect(failure.rows).toHaveLength(1);
      expect(preflightFailure).toBe(true);
      expect(failure.rows[0].logs).toContain("Identity preflight:");
      expect((await client.query(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname='User_email_key'`)).rows[0].n).toBe(1);
      expect((await client.query('SELECT count(*)::int AS n FROM "User"')).rows[0].n).toBe(2);
      expect((await client.query('SELECT count(*)::int AS n FROM "Customer"')).rows[0].n).toBe(2);
    } else {
      const history = await client.query('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL');
      expect(history.rows).toHaveLength(33);
      expect((await client.query(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname IN
        ('User_email_key','CustomerAccount_email_key','PendingCustomerRegistration_email_key','Customer_document_key')`)).rows[0].n).toBe(0);
      const protections = await client.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN
        ('"ServiceOrderNote"'::regclass,'"ServiceOrderEvent"'::regclass,'"ServiceOrder"'::regclass,'"User"'::regclass)`);
      expect(protections.rows.map(row => row.tgname)).toEqual(expect.arrayContaining([
        "ServiceOrderEvent_tenant_guard", "ServiceOrderNote_tenant_guard",
        "ServiceOrder_history_tenant_guard", "User_history_tenant_guard",
      ]));
      const requiredConstraints = ["ServiceOrder_requires_tenant_check", "ServiceOrder_tenant_customer_fkey",
        "ServiceOrder_tenant_creator_fkey", "ServiceOrder_tenant_technician_fkey",
        "CustomerAccount_tenant_customer_fkey", "User_primary_admin_requires_admin_role_check"];
      const checks = await client.query(`SELECT conname FROM pg_constraint WHERE conname=ANY($1::text[])`, [requiredConstraints]);
      expect(checks.rows.map(row => row.conname).sort()).toEqual(requiredConstraints.sort());
      expect((await client.query(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname='User_single_primary_admin_per_tenant_idx'`)).rows[0].n).toBe(1);
      if (scenario === "valid") {
        for (const table of ["User", "Customer", "CustomerAccount", "PendingCustomerRegistration", "EmailOutbox"]) {
          expect((await client.query(`SELECT count(*)::int AS n FROM "${table}" WHERE "tenantId" IS NULL`)).rows[0].n).toBe(1);
        }
        await expect(user(randomUUID(), b, "Mesmo@example.test")).rejects.toMatchObject({ code: "23505" });
        await user(randomUUID(), initial, "novo@example.test");
        await user(randomUUID(), b, "novo@example.test");
        await expect(user(randomUUID(), initial, "MESMO@example.test")).rejects.toMatchObject({ code: "23505" });
        await expect(customerRow(randomUUID(), initial, "123/456-00")).rejects.toMatchObject({ code: "23505" });
        // Original tenant protections remain functional after the new indexes.
        const creator = (await client.query('SELECT id FROM "User" WHERE "tenantId"=$1 LIMIT 1', [initial])).rows[0].id;
        const foreignCustomer = (await client.query('SELECT id FROM "Customer" WHERE "tenantId"=$1 LIMIT 1', [b])).rows[0].id;
        await expect(client.query(`INSERT INTO "ServiceOrder" (id,title,description,"customerId","createdById","tenantId","updatedAt") VALUES ($1,'Invalid','X',$2,$3,$4,now())`, [randomUUID(), foreignCustomer, creator, initial])).rejects.toMatchObject({ code: "23503" });
        const order = randomUUID();
        await client.query(`INSERT INTO "ServiceOrder" (id,title,description,"customerId","createdById","tenantId","updatedAt") VALUES ($1,'Valid','X',$2,$3,$4,now())`, [order, customer, creator, initial]);
        const externalAuthor = (await client.query('SELECT id FROM "User" WHERE "tenantId"=$1 LIMIT 1', [b])).rows[0].id;
        await expect(client.query(`INSERT INTO "ServiceOrderNote" (id,"serviceOrderId","authorId",content) VALUES ($1,$2,$3,'Cross tenant')`, [randomUUID(), order, externalAuthor])).rejects.toMatchObject({ code: "23514" });
        await expect(client.query(`INSERT INTO "ServiceOrderEvent" (id,"serviceOrderId","actorId",type) VALUES ($1,$2,$3,'CREATED')`, [randomUUID(), order, externalAuthor])).rejects.toMatchObject({ code: "23514" });
        await expect(client.query('UPDATE "User" SET "isPrimaryAdmin"=true WHERE id=$1', [creator])).rejects.toMatchObject({ code: "23514" });
      } else {
        await user(randomUUID(), initial, "same@example.test");
        await client.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'B','empty-b',now())`, [b]);
        await user(randomUUID(), b, "same@example.test");
      }
    }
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

describe("upgrade de unicidade por tenant com histórico real", () => {
  it.each<Scenario>(["empty", "valid", "email", "document", "cross-identity"])("%s: aplica ou aborta atomicamente sem adoção/perda de dados", scenario => upgrade(scenario), 90000);
});
