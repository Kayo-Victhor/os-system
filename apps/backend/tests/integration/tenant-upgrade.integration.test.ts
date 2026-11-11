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
const firstOperational = "20261026120000_enforce_operational_tenant_integrity";
const validation = "20261026130000_validate_tenant_history";
const serialization = "20261026140000_serialize_tenant_history_writes";
const initialTenant = "00000000-0000-4000-8000-000000000001";
const migrations = path.resolve("prisma/migrations");

async function upgradeScenario(inconsistent: boolean) {
  // Reuse .env.test supplied by setup, but require exact local test DB first.
  const source = localTestUrl();
  const admin = new Client({ connectionString: source.toString() });
  const database = `os_system_upgrade_test_${randomUUID().replaceAll("-", "")}`;
  const directory = await mkdtemp(path.join(tmpdir(), "os-system-upgrade-test-"));
  const target = new URL(source); target.pathname = `/${database}`;
  let created = false;
  let client: Client | undefined;
  await withUpgradeResources(directory, admin, async () => {
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    const copied = path.join(directory, "migrations");
    await cp(migrations, copied, {
      recursive: true,
      filter: name => name === migrations || path.relative(migrations, name).split(path.sep)[0]! < firstOperational,
    });
    const config = path.join(directory, "prisma.config.ts");
    await writeFile(config, `export default ${JSON.stringify({
      schema: path.resolve("prisma/schema.prisma"),
      migrations: { path: copied }, datasource: { url: target.toString() },
    })};\n`, { mode: 0o600 });
    // Configuration contains only a LOCAL test URL; never print it. Child
    // failures are classified, without dumping raw CLI/environment output.
    const deploy = async () => {
      try {
        await exec(process.execPath, [prismaBin, "migrate", "deploy", "--config", config], {
          env: { ...process.env, DATABASE_URL: target.toString() }, timeout: 45000,
        });
        return true;
      } catch { return false; }
    };
    expect(await deploy(), "histórico real anterior ao Bloco 3").toBe(true);
    client = new Client({ connectionString: target.toString() });
    await client.connect();
    const before = await client.query('SELECT migration_name FROM "_prisma_migrations" ORDER BY migration_name');
    expect(before.rows).toHaveLength(29);
    const userId = randomUUID(), customerId = randomUUID(), orderId = randomUUID();
    await client.query(`INSERT INTO "User" (id,name,email,password,role,"tenantId","updatedAt")
      VALUES ($1,'Upgrade','upgrade@example.test','hash','ADMIN',$2,now())`, [userId, initialTenant]);
    await client.query(`INSERT INTO "Customer" (id,name,"tenantId","updatedAt") VALUES ($1,'Legado',$2,now())`, [customerId, initialTenant]);
    await client.query(`INSERT INTO "ServiceOrder" (id,title,description,"customerId","createdById","tenantId","updatedAt")
      VALUES ($1,'Órfã histórica','Preservar',$2,$3,$4,now())`, [orderId, customerId, userId, inconsistent ? initialTenant : null]);
    if (inconsistent) {
      const tenantB = randomUUID(), author = randomUUID();
      await client.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'B','upgrade-b',now())`, [tenantB]);
      await client.query(`INSERT INTO "User" (id,name,email,password,role,"tenantId","updatedAt")
        VALUES ($1,'B','b@example.test','hash','TECHNICIAN',$2,now())`, [author, tenantB]);
      await client.query(`INSERT INTO "ServiceOrderNote" (id,"serviceOrderId","authorId",content)
        VALUES ($1,$2,$3,'Histórico inconsistente')`, [randomUUID(), orderId, author]);
    }
    for (const name of [firstOperational, validation, serialization]) {
      await cp(path.join(migrations, name), path.join(copied, name), { recursive: true });
    }
    expect(await deploy()).toBe(!inconsistent);
    const history = await client.query(`SELECT migration_name, finished_at IS NOT NULL AS applied,
      rolled_back_at, logs FROM "_prisma_migrations" ORDER BY migration_name`);
    expect(history.rows).toHaveLength(inconsistent ? 31 : 32);
    expect(history.rows.filter(row => row.applied)).toHaveLength(inconsistent ? 30 : 32);
    if (inconsistent) {
      expect(history.rows.at(-1)).toMatchObject({ migration_name: validation, applied: false, rolled_back_at: null });
      expect(history.rows.at(-1).logs).toContain("Existing cross-tenant history requires explicit remediation");
      expect((await client.query('SELECT count(*)::int AS n FROM "ServiceOrderNote"')).rows[0].n).toBe(1);
    } else {
      expect(history.rows.every(row => row.applied && row.rolled_back_at === null)).toBe(true);
      expect((await client.query('SELECT "tenantId" FROM "ServiceOrder" WHERE id=$1', [orderId])).rows).toEqual([{ tenantId: null }]);
      await expect(client.query(`INSERT INTO "ServiceOrder" (id,title,description,"customerId","createdById","updatedAt")
        VALUES ($1,'Nova inválida','X',$2,$3,now())`, [randomUUID(), customerId, userId])).rejects.toMatchObject({ code: "23514", constraint: "ServiceOrder_requires_tenant_check" });
      await exec(process.execPath, ["--import", "tsx", "tests/helpers/migration-http-probe.ts", userId, initialTenant, orderId], {
        env: { ...process.env, DATABASE_URL: target.toString() }, timeout: 15000,
      });
      expect((await client.query('SELECT count(*)::int AS n FROM "ServiceOrder"')).rows[0].n).toBe(1);
    }
  }, async () => {
    await client?.end();
    if (created) {
      // Delete only the exact disposable database created above, owned by
      // this operator, with no other sessions; never FORCE/terminate users.
      const found = await admin.query(`SELECT d.datname FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba
        WHERE d.datname=$1 AND r.rolname=current_user
          AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=$1)`, [database]);
      if (found.rowCount !== 1 || !/^os_system_upgrade_test_[a-f0-9]{32}$/.test(database)) {
        throw new Error("Limpeza recusada: banco temporário tem dono/sessões inesperados");
      }
      await admin.query(`DROP DATABASE "${database}"`);
      expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [database])).rowCount).toBe(0);
    }
  });
}

describe("upgrade real do histórico multi-tenant", () => {
  it("preserva órfão, recusa novas escritas nulas e o isola por HTTP após 32 migrations", () => upgradeScenario(false), 90000);
  it("recusa histórico cruzado na migration de validação e registra falha sem perda de dados", () => upgradeScenario(true), 90000);
});
