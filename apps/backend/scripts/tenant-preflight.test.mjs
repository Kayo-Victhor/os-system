import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTarget, assembleManifest, collectPreflight, checksum, assertMigrationUnchanged, ROOTS, TABLES, VISIBILITY_TABLES, runCli } from "./tenant-preflight.mjs";
import { PREFLIGHT_SQL } from "./tenant-preflight-query.mjs";

const sha = "7a4e2636084128fab5ada7091a16c1d01919b03a";
const args = ["--target-env", "PREFLIGHT_URL", "--expected-host", "localhost", "--expected-port", "5432",
  "--expected-database", "os_system_test", "--expected-user", "reader", "--schema", "public", "--release-sha", sha];
const environment = { PREFLIGHT_URL: "postgresql://reader:fake-secret@localhost:5432/os_system_test" };
const target = () => parseTarget(args, environment);
const identity = { database: "os_system_test", user: "reader", schemaExists: true, postgresVersion: "17",
  readAt: "2026-10-27T12:00:00Z", readOnly: "on", isolation: "repeatable read" };
const constraints = ["ServiceOrder_requires_tenant_check", "ServiceOrder_tenant_customer_fkey", "ServiceOrder_tenant_creator_fkey",
  "ServiceOrder_tenant_technician_fkey", "CustomerAccount_tenant_customer_fkey"]
  .map(name => ({ table: name.startsWith("CustomerAccount") ? "CustomerAccount" : "ServiceOrder", name }));
function fake(overrides = {}) {
  const commands = [];
  return { commands, query: async (sql) => {
    commands.push(sql);
    if (sql.includes("current_database()")) return { rows: [{ ...identity, ...overrides }] };
    if (sql.includes("row_security_active")) return { rows: VISIBILITY_TABLES.map(table => ({ table, active: false })) };
    if (sql.includes("information_schema")) return { rows: [...TABLES.map(table => ({ table, column: "id" })), ...ROOTS.map(table => ({ table, column: "tenantId", nullable: "YES" }))] };
    if (sql.includes("pg_catalog.pg_constraint")) return { rows: constraints };
    return { rows: [] };
  } };
}

test("alvo explícito sem ler DATABASE_URL ou dotenv", () => {
  assertMigrationUnchanged();
  assert.equal(target().expectedDatabase, "os_system_test");
  assert.throws(() => parseTarget(args, { DATABASE_URL: environment.PREFLIGHT_URL }), /TARGET_CONFIGURATION_REQUIRED/);
  assert.throws(() => parseTarget(args.map(v => v === "PREFLIGHT_URL" ? "DATABASE_URL" : v), { DATABASE_URL: environment.PREFLIGHT_URL }), /INVALID_ARGUMENTS/);
  assert.throws(() => parseTarget([], environment), /INVALID_ARGUMENTS/);
});
test("recusa seleção ambígua, captura de conexão por query e release incompleta", () => {
  for (const url of ["postgresql://reader@remote.test/os_system_test", "postgresql://reader@localhost/os_system",
    "postgresql://reader@localhost/os_system_test?host=remote.test", "postgresql://reader@localhost/os_system_test?options=unsafe",
    "postgresql://reader@localhost/os_system_test?sslmode=require&sslmode=disable", "https://localhost/os_system_test"]) {
    assert.throws(() => parseTarget(args, { PREFLIGHT_URL: url }), /TARGET_IDENTITY_MISMATCH/);
  }
  assert.throws(() => parseTarget([...args, "--schema", "public"], environment), /INVALID_ARGUMENTS/);
  assert.throws(() => parseTarget(args.map(v => v === sha ? "7a4e263" : v), environment), /INVALID_ARGUMENTS/);
  assert.throws(() => parseTarget(args.map(v => v === "public" ? "other_schema" : v), environment), /INVALID_ARGUMENTS/);
});
test("permite configuração futura explícita de leitura sem conectar ao remoto", () => {
  const remote = parseTarget(args.map(v => v === "localhost" ? "db.example.test" : v), {
    PREFLIGHT_URL: "postgresql://reader:fake@db.example.test/os_system_test?sslmode=verify-full",
  });
  assert.equal(remote.expectedHost, "db.example.test");
});
test("snapshot somente leitura é aberto antes da identidade, encerrado por rollback e não usa SQL mutável", async () => {
  const client = fake();
  const manifest = await collectPreflight(client, target());
  assert.equal(client.commands[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal(client.commands.at(-1), "ROLLBACK");
  assert.ok(client.commands.every(sql => /^(BEGIN|SELECT|WITH|ROLLBACK)\b/.test(sql)));
  assert.doesNotMatch(PREFLIGHT_SQL, /\b(DELETE|INSERT|UPDATE|ALTER|DROP|TRUNCATE|CREATE)\s+(FROM|INTO|TABLE|DATABASE|INDEX)/i);
  assert.equal(manifest.database.readOnly, "on");
  assert.equal(manifest.predictionApplicable, true);
});
test("identidade divergente interrompe antes de consultas de domínio", async () => {
  for (const override of [{ database: "production" }, { user: "other" }, { readOnly: "off" }, { isolation: "read committed" }, { schemaExists: false }]) {
    const client = fake(override);
    await assert.rejects(collectPreflight(client, target()), /DATABASE_IDENTITY_OR_SNAPSHOT_MISMATCH/);
    assert.equal(client.commands.length, 3);
    assert.equal(client.commands.at(-1), "ROLLBACK");
  }
});
test("erro de consulta também encerra transação", async () => {
  const client = fake();
  const original = client.query;
  client.query = async sql => {
    if (sql.includes("information_schema")) throw new Error("segredo-simulado");
    return original(sql);
  };
  await assert.rejects(collectPreflight(client, target()));
  assert.equal(client.commands.at(-1), "ROLLBACK");
});
test("RLS aplicado ao leitor não pode produzir um falso inventário vazio", async () => {
  const client = fake();
  const original = client.query;
  client.query = sql => sql.includes("row_security_active") ? { rows: VISIBILITY_TABLES.map(table => ({ table, active: table === "User" })) } : original(sql);
  await assert.rejects(collectPreflight(client, target()), /FULL_DATA_VISIBILITY_NOT_CONFIRMED/);
  assert.equal(client.commands.at(-1), "ROLLBACK");
  assert.ok(!client.commands.some(sql => sql.includes("WITH bad_user")));
});
test("RLS no histórico Prisma impede manifesto com histórico parcial", async () => {
  const client = fake();
  const original = client.query;
  client.query = sql => sql.includes("row_security_active") ? {
    rows: VISIBILITY_TABLES.map(table => ({ table, active: table === "_prisma_migrations" })),
  } : original(sql);
  await assert.rejects(collectPreflight(client, target()), /FULL_DATA_VISIBILITY_NOT_CONFIRMED/);
  assert.equal(client.commands.at(-1), "ROLLBACK");
  assert.ok(!client.commands.some(sql => sql.includes('FROM public."_prisma_migrations"') || sql.includes("WITH bad_user")));
});
test("schema anterior à fundação não produz falsa previsão vazia", async () => {
  const client = fake();
  const original = client.query;
  client.query = sql => sql.includes("information_schema") ? { rows: [] } : original(sql);
  await assert.rejects(collectPreflight(client, target()), /SCHEMA_NOT_READY/);
  assert.equal(client.commands.at(-1), "ROLLBACK");
});
test("deduplica registros por tabela, ID e operação sem somar motivos sobrepostos", () => {
  const row = { entity: "User", id: "id", operation: "DELETE", reasons: ["MISSING_TENANT"], refs: { tenantId: "missing" } };
  const manifest = assembleManifest(identity, target(), { constraints }, [row, { ...row, reasons: ["DEPENDENCY_INVALID"] }, row]);
  assert.equal(manifest.totals.deletedRecords, 1);
  assert.equal(manifest.records.length, 1);
  assert.deepEqual(manifest.records[0].reasons, ["DEPENDENCY_INVALID", "MISSING_TENANT"]);
  assert.equal(manifest.records[0].references.length, 1);
  const { checksum: digest, ...body } = manifest;
  assert.equal(digest.value, checksum(body));
  assert.notEqual(digest.value, checksum({ ...body, authorization: "forged" }));
  assert.equal(checksum({ a: 1, b: 2 }), checksum({ b: 2, a: 1 }));
  assert.equal(manifest.release.publishedVersionVerified, false);
});
test("colisão e constraint ausente invalidam a previsão, não concedem aprovação", () => {
  const manifest = assembleManifest(identity, target(), { constraints: [] }, [
    { entity: "User", id: "id", operation: "ABORT", reasons: ["AMBIGUOUS_IDENTITY"], refs: {} },
  ]);
  assert.equal(manifest.predictionApplicable, false);
  assert.equal(manifest.totals.deletedRecords, 0);
  assert.equal(manifest.migrationAborts.length, 6);
  assert.match(manifest.authorization, /NOT_GRANTED/);
});
test("falha Prisma pendente bloqueia o plano sem imprimir logs", () => {
  const manifest = assembleManifest(identity, target(), { constraints, migrations: [
    { name: "previous", finished: false, rolledBack: false },
    { name: "resolved", finished: false, rolledBack: true },
  ] }, []);
  assert.equal(manifest.predictionApplicable, false);
  assert.deepEqual(manifest.migrationAborts, [{ code: "PRIOR_MIGRATION_FAILURE", name: "previous" }]);
});
test("CLI não mostra configuração, e-mail, senha ou erro bruto", async () => {
  const messages = [];
  const code = await runCli(args, { PREFLIGHT_URL: "postgresql://private-email@example.invalid/secret" }, {
    log: value => messages.push(value), error: value => messages.push(value),
  });
  assert.equal(code, 2);
  assert.doesNotMatch(messages.join(""), /private-email|example.invalid|postgresql|fake-secret/);
});
