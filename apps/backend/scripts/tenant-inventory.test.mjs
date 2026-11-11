import assert from "node:assert/strict";
import { test } from "node:test";
import { inventoryTarget, collectTenantInventory } from "./tenant-inventory.mjs";

test("exige seleção explícita e rejeita bases remotas ou nomes apenas contendo test", () => {
  for (const [mode, url] of [
    [undefined, "postgresql://localhost/os_system_test"],
    ["--test", "postgresql://db.example.test/os_system_test"],
    ["--test", "postgresql://localhost/os_system"],
    ["--test", "postgresql://localhost/production_test_backup"],
    ["--development", "postgresql://localhost/os_system_test"],
  ]) assert.throws(() => inventoryTarget(mode, url));
  assert.equal(inventoryTarget("--test", "postgresql://localhost/os_system_test").pathname, "/os_system_test");
  assert.equal(inventoryTarget("--development", "postgresql://localhost/os_system").pathname, "/os_system");
});

test("inventário só consulta dentro de transação read-only e reconhece schema anterior", async () => {
  const commands = [];
  const client = { query: async sql => {
    commands.push(sql);
    if (sql.includes("information_schema")) return { rowCount: 1, rows: [{ column_name: "id" }] };
    return { rows: [{ total: 2 }] };
  } };
  const rows = await collectTenantInventory(client);
  assert.equal(rows.length, 6);
  assert.ok(rows.every(row => row.state === "PRE_FOUNDATION" && row.total === 2));
  assert.equal(commands[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal(commands.at(-1), "ROLLBACK");
  assert.ok(commands.every(sql => /^(SELECT|BEGIN|ROLLBACK)/.test(sql)));
});

test("falha de consulta encerra a transação sem cleanup destrutivo", async () => {
  const commands = [];
  const client = { query: async sql => {
    commands.push(sql);
    if (sql.startsWith("SELECT")) throw new Error("Consulta indisponível");
    return { rows: [] };
  } };
  await assert.rejects(collectTenantInventory(client), /Consulta indisponível/);
  assert.equal(commands.at(-1), "ROLLBACK");
});
