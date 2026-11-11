import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import dotenv from "dotenv";
import { Client } from "pg";

export function inventoryTarget(mode, databaseUrl) {
  if (!["--test", "--development"].includes(mode)) throw new Error("Informe --test ou --development explicitamente.");
  const url = new URL(databaseUrl);
  const expected = mode === "--test" ? "/os_system_test" : "/os_system";
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.pathname !== expected) {
    throw new Error("Inventário limitado à base local explicitamente selecionada.");
  }
  return url;
}

export async function collectTenantInventory(client) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const result = [];
    for (const table of ["User", "Customer", "CustomerAccount", "ServiceOrder", "PendingCustomerRegistration", "EmailOutbox"]) {
      const columns = await client.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name=$1`, [table]);
      if (!columns.rowCount) { result.push({ table, state: "ABSENT" }); continue; }
      const hasTenant = columns.rows.some(row => row.column_name === "tenantId");
      const counts = await client.query(`SELECT count(*)::int AS total${hasTenant ? ', count(*) FILTER (WHERE "tenantId" IS NULL)::int AS orphans' : ''} FROM "${table}"`);
      result.push({ table, state: hasTenant ? "TENANT_COLUMN" : "PRE_FOUNDATION", ...counts.rows[0] });
    }
    // Children inherit ownership; no personal fields or secret payloads are selected.
    const parents = new Map(result.map(row => [row.table, row.state]));
    const children = [
      ["ServiceOrderNote", "ServiceOrder", "serviceOrderId"],
      ["ServiceOrderEvent", "ServiceOrder", "serviceOrderId"],
      ["RefreshToken", "User", "userId"],
      ["PasswordResetToken", "User", "userId"],
      ["CustomerSession", "CustomerAccount", "customerAccountId"],
      ["CustomerAccountPasswordResetToken", "CustomerAccount", "customerAccountId"],
      ["PendingCustomerRegistrationToken", "PendingCustomerRegistration", "pendingRegistrationId"],
    ];
    for (const [table, parent, fk] of children) {
      if (parents.get(parent) !== "TENANT_COLUMN") continue;
      const rows = await client.query(`SELECT count(*)::int AS "inheritedOrphans" FROM "${table}" child
        JOIN "${parent}" parent ON parent.id=child."${fk}" WHERE parent."tenantId" IS NULL`);
      result.push({ table, ...rows.rows[0] });
    }
    if (parents.get("CustomerAccount") === "TENANT_COLUMN") {
      const rows = await client.query(`SELECT count(*)::int AS "inheritedOrphans" FROM "CustomerSessionRefreshToken" token
        JOIN "CustomerSession" session ON session.id=token."customerSessionId"
        JOIN "CustomerAccount" account ON account.id=session."customerAccountId" WHERE account."tenantId" IS NULL`);
      result.push({ table: "CustomerSessionRefreshToken", ...rows.rows[0] });
      const chains = await client.query(`SELECT count(*)::int AS "unresolvedCustomerChain"
        FROM "CustomerAccount" account JOIN "Customer" customer ON customer.id=account."customerId"
        WHERE account."tenantId" IS NULL OR customer."tenantId" IS NULL
          OR account."tenantId" IS DISTINCT FROM customer."tenantId"`);
      result.push({ table: "CustomerAccount", ...chains.rows[0] });
    }
    return result;
  } finally { await client.query("ROLLBACK"); }
}

async function main() {
  const mode = process.argv[2];
  if (!["--test", "--development"].includes(mode)) throw new Error("Informe --test ou --development explicitamente.");
  const config = dotenv.parse(readFileSync(mode === "--test" ? ".env.test" : ".env"));
  const url = inventoryTarget(mode, config.DATABASE_URL);
  const client = new Client({ connectionString: url.toString() });
  try {
    await client.connect();
    console.log(JSON.stringify({ host: url.hostname, database: url.pathname.slice(1), tables: await collectTenantInventory(client) }, null, 2));
  } finally { await client.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error("Inventário não concluído. Confira o modo, a base local e a versão do schema; nenhum dado foi alterado."); process.exitCode = 1; });
}
