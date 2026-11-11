import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { PREFLIGHT_SQL } from "./tenant-preflight-query.mjs";

/**
 * @typedef {{connectionString:string, expectedDatabase:string, expectedUser:string, expectedHost:string, expectedPort:string, schema:string, releaseSha:string}} Target
 * @typedef {{entity:string,id:string,operation:string,reasons:string[],refs:Record<string,unknown>}} Candidate
 * @typedef {{database:string,user:string,readAt:Date|string,postgresVersion:string,readOnly:string,isolation:string}} Identity
 * @typedef {{tenantColumns:object[],constraints:{table:string,name:string,type?:string,validated?:boolean}[],migrations:{name:string,checksum?:string,finished:boolean,rolledBack:boolean}[]}} SchemaMetadata
 */

export const REMEDIATION = "20261027120000_remediate_orphans_require_tenant";
export const REMEDIATION_CHECKSUM = "b073e4e213b122890efcca08a501948c5f7c8a9bdf11c55e987391a23b9a93b9";
export const ROOTS = ["User", "Customer", "CustomerAccount", "ServiceOrder", "PendingCustomerRegistration", "EmailOutbox"];
export const TABLES = [...ROOTS, "Tenant", "ServiceOrderNote", "ServiceOrderEvent", "RefreshToken", "PasswordResetToken",
  "CustomerSession", "CustomerSessionRefreshToken", "CustomerAccountPasswordResetToken", "PendingCustomerRegistrationToken"];
export const VISIBILITY_TABLES = [...TABLES, "_prisma_migrations"];
const REQUIRED_CONSTRAINTS = [
  ["ServiceOrder", "ServiceOrder_requires_tenant_check"],
  ["ServiceOrder", "ServiceOrder_tenant_customer_fkey"],
  ["ServiceOrder", "ServiceOrder_tenant_creator_fkey"],
  ["ServiceOrder", "ServiceOrder_tenant_technician_fkey"],
  ["CustomerAccount", "CustomerAccount_tenant_customer_fkey"],
];
export class PreflightError extends Error {
  /** @param {string} code */
  constructor(code) { super(code); this.code = code; }
}
/** @param {string} code @returns {never} */
function fail(code) { throw new PreflightError(code); }
/** @param {string[]} args @param {NodeJS.ProcessEnv} [environment] @returns {Target} */
export function parseTarget(args, environment = process.env) {
  const allowed = ["target-env", "expected-host", "expected-port", "expected-database", "expected-user", "schema", "release-sha"];
  /** @type {Record<string,string>} */
  const flags = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]?.replace(/^--/, "");
    if (!args[i]?.startsWith("--") || !allowed.includes(key) || flags[key] !== undefined || !args[i + 1] || args[i + 1].startsWith("--")) fail("INVALID_ARGUMENTS");
    flags[key] = args[i + 1];
  }
  if (allowed.some(key => !flags[key]) || flags.schema !== "public" || !/^[a-f0-9]{40}$/i.test(flags["release-sha"])
    || !/^[A-Z][A-Z0-9_]*$/.test(flags["target-env"]) || flags["target-env"] === "DATABASE_URL") fail("INVALID_ARGUMENTS");
  let url;
  try { url = new URL(environment[flags["target-env"]] ?? ""); } catch { fail("TARGET_CONFIGURATION_REQUIRED"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hash
    || url.hostname !== flags["expected-host"] || (url.port || "5432") !== flags["expected-port"]
    || decodeURIComponent(url.pathname.slice(1)) !== flags["expected-database"]
    || !/^\d+$/.test(flags["expected-port"]) || Number(flags["expected-port"]) < 1 || Number(flags["expected-port"]) > 65535
    || [...url.searchParams.keys()].some(key => key !== "sslmode") || url.searchParams.getAll("sslmode").length > 1) fail("TARGET_IDENTITY_MISMATCH");
  return { connectionString: url.toString(), expectedDatabase: flags["expected-database"], expectedUser: flags["expected-user"],
    expectedHost: flags["expected-host"], expectedPort: flags["expected-port"], schema: flags.schema, releaseSha: flags["release-sha"].toLowerCase() };
}
/** @param {unknown} value @returns {string} */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) fail("NON_JSON_MANIFEST_VALUE");
  return encoded;
}
/** @param {unknown} value */
export function checksum(value) { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }
export function assertMigrationUnchanged() {
  const actual = createHash("sha256").update(readFileSync(new URL(`../prisma/migrations/${REMEDIATION}/migration.sql`, import.meta.url))).digest("hex");
  if (actual !== REMEDIATION_CHECKSUM) fail("MIGRATION_PREDICATES_REQUIRE_REVIEW");
}
/** @param {Identity} identity @param {Target} target @param {SchemaMetadata} schema @param {Candidate[]} rows */
export function assembleManifest(identity, target, schema, rows) {
  /** @type {Map<string,{entity:string,id:string,operation:string,reasons:Set<string>,references:Map<string,Record<string,unknown>>}>} */
  const unique = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.entity, row.id, row.operation]);
    if (!unique.has(key)) unique.set(key, { entity: row.entity, id: row.id, operation: row.operation, reasons: new Set(), references: new Map() });
    const item = unique.get(key);
    if (!item) fail("MANIFEST_ASSEMBLY_FAILED");
    for (const reason of row.reasons) item.reasons.add(reason);
    item.references.set(canonicalJson(row.refs), row.refs);
  }
  const records = [...unique.values()].map(item => ({ entity: item.entity, id: item.id, operation: item.operation,
    reasons: [...item.reasons].sort(), references: [...item.references.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value) }))
    .sort((a, b) => canonicalJson([a.entity, a.id, a.operation]).localeCompare(canonicalJson([b.entity, b.id, b.operation])));
  const summary = [];
  for (const entity of TABLES.toSorted()) for (const operation of ["DELETE", "CLEAR_TECHNICIAN", "DIAGNOSTIC", "ABORT"]) {
    const selected = records.filter(row => row.entity === entity && row.operation === operation);
    if (selected.length) summary.push({ entity, operation, count: selected.length });
  }
  const missing = REQUIRED_CONSTRAINTS.filter(([table, name]) => !schema.constraints.some(row => row.table === table && row.name === name))
    .map(([table, name]) => ({ code: "MISSING_REQUIRED_CONSTRAINT", table, name }));
  const historyFailures = (schema.migrations ?? []).filter(row => !row.finished && !row.rolledBack)
    .map(row => ({ code: "PRIOR_MIGRATION_FAILURE", name: row.name }));
  const body = {
    formatVersion: 1, generatedAt: new Date(identity.readAt).toISOString(),
    release: { sha: target.releaseSha, source: "operator", publishedVersionVerified: false },
    migration: { name: REMEDIATION, sha256: REMEDIATION_CHECKSUM },
    database: { name: identity.database, user: identity.user, schema: target.schema, postgresVersion: identity.postgresVersion,
      readOnly: identity.readOnly, isolation: identity.isolation, visibility: "RLS_INACTIVE_FOR_AUDIT_ROLE" },
    schema, records, summary,
    totals: { deletedRecords: records.filter(r => r.operation === "DELETE").length,
      changedReferences: records.filter(r => r.operation === "CLEAR_TECHNICIAN").length,
      diagnosticRecords: records.filter(r => r.operation === "DIAGNOSTIC").length },
    migrationAborts: [...records.filter(r => r.operation === "ABORT").map(r => ({ entity: r.entity, id: r.id, reasons: r.reasons })), ...missing, ...historyFailures],
    predictionApplicable: !records.some(r => r.operation === "ABORT") && missing.length === 0 && historyFailures.length === 0,
    authorization: "NOT_GRANTED: manifesto não autoriza exclusões nem comprova backup, parada de escritores ou rollout.",
    limitations: ["Snapshot não congela escritores; repetir após parada comprovada.",
      "Triggers customizados, permissões e falhas de runtime podem abortar a migration; ensaio de restauração continua obrigatório.",
      "Não simula migrations anteriores em schemas sem fundação; não comprova capacidade ou versão publicada."],
  };
  return { ...body, checksum: { algorithm: "sha256", canonicalization: "sorted-object-keys-v1", value: checksum(body) } };
}

/** @param {Pick<Client,"query">} client @param {Target} target */
export async function collectPreflight(client, target) {
  if (target.schema !== "public" || !/^[a-f0-9]{40}$/i.test(target.releaseSha)) fail("INVALID_ARGUMENTS");
  assertMigrationUnchanged();
  // No dotenv, default DATABASE_URL, SET ROLE, DDL or mutating statements.
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const identity = (await client.query(`SELECT current_database() AS database, current_user AS "user",
      current_setting('server_version') AS "postgresVersion", transaction_timestamp() AS "readAt",
      current_setting('transaction_read_only') AS "readOnly", current_setting('transaction_isolation') AS isolation,
      EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1) AS "schemaExists"`, [target.schema])).rows[0];
    if (identity.database !== target.expectedDatabase || identity.user !== target.expectedUser || !identity.schemaExists
      || identity.readOnly !== "on" || identity.isolation !== "repeatable read") fail("DATABASE_IDENTITY_OR_SNAPSHOT_MISMATCH");
    await client.query("SELECT set_config('statement_timeout','30000',true)");
    // A SELECT-only role subject to RLS can see a misleading empty subset.
    // Reject it; never disable RLS, change role, or grant privileges here.
    const visibility = (await client.query(`SELECT c.relname AS "table",pg_catalog.row_security_active(c.oid) AS active
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) AND c.relkind IN ('r','p')`, [target.schema, VISIBILITY_TABLES])).rows;
    if (visibility.length !== VISIBILITY_TABLES.length) fail("SCHEMA_NOT_READY_FOR_REMEDIATION_INVENTORY");
    if (visibility.some(row => row.active)) fail("FULL_DATA_VISIBILITY_NOT_CONFIRMED");
    const columns = (await client.query(`SELECT table_name AS "table",column_name AS "column",is_nullable AS nullable
      FROM information_schema.columns WHERE table_schema=$1 AND table_name=ANY($2::text[]) ORDER BY table_name,column_name`, [target.schema, TABLES])).rows;
    if (TABLES.some(table => !columns.some(row => row.table === table && row.column === "id"))
      || ROOTS.some(table => !columns.some(row => row.table === table && row.column === "tenantId"))) fail("SCHEMA_NOT_READY_FOR_REMEDIATION_INVENTORY");
    const constraints = (await client.query(`SELECT r.relname AS "table",c.conname AS name,c.contype AS type,c.convalidated AS validated
      FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class r ON r.oid=c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
      WHERE n.nspname=$1 AND r.relname=ANY($2::text[]) ORDER BY r.relname,c.conname`, [target.schema, TABLES])).rows;
    const migrations = (await client.query(`SELECT migration_name AS name,checksum,finished_at IS NOT NULL AS finished,
      rolled_back_at IS NOT NULL AS "rolledBack" FROM public."_prisma_migrations" ORDER BY migration_name,started_at,id`)).rows;
    const records = (await client.query(PREFLIGHT_SQL)).rows;
    return assembleManifest(identity, target, { tenantColumns: columns.filter(row => row.column === "tenantId"), constraints, migrations }, records);
  } finally { await client.query("ROLLBACK"); }
}
/** @param {string[]} args @param {NodeJS.ProcessEnv} environment @param {Pick<Console,"log"|"error">} [output] */
export async function runCli(args, environment, output = console) {
  let client;
  try {
    const target = parseTarget(args, environment);
    client = new Client({ connectionString: target.connectionString, connectionTimeoutMillis: 10000, query_timeout: 35000 });
    await client.connect();
    const manifest = await collectPreflight(client, target);
    output.log(JSON.stringify(manifest, null, 2));
    return manifest.predictionApplicable ? 0 : 1;
  } catch (error) {
    output.error(`Preflight não concluído: ${error instanceof PreflightError ? error.code : "CONNECTION_OR_QUERY_FAILED"}. Nenhuma exclusão foi executada.`);
    return 2;
  } finally { if (client) await client.end().catch(() => undefined); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2), process.env);
}
