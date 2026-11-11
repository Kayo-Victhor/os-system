import { Client } from "pg";
import { setTimeout as delay } from "node:timers/promises";

export function localTestUrl() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    || url.pathname !== "/os_system_test") {
    throw new Error("Estes testes exigem exclusivamente PostgreSQL local/os_system_test");
  }
  return url;
}

export async function connectTestClient() {
  const client = new Client({ connectionString: localTestUrl().toString() });
  await client.connect();
  await client.query("SET statement_timeout = '8s'");
  return client;
}

// A polling interval is not the synchronization mechanism: the barrier is an
// observed wait edge between these exact backend PIDs, not elapsed time.
export async function waitForBlock(observer: Client, waiter: number, blocker: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await observer.query<{ blocked: boolean }>(
      "SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked", [waiter, blocker],
    );
    if (result.rows[0]?.blocked) return;
    await delay(10);
  }
  throw new Error("Não foi observado o bloqueio PostgreSQL esperado");
}

export async function pid(client: Client) {
  return Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
}

export async function waitForQueryBlock(observer: Client, blocker: number, queryPart: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await observer.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND $1::int = ANY(pg_blocking_pids(pid))
        AND strpos(query, $2) > 0`, [blocker, queryPart]);
    if (result.rows[0]) return result.rows[0].pid;
    await delay(10);
  }
  throw new Error("Não foi observada a requisição bloqueada esperada");
}

export function outcome<T>(promise: Promise<T>) {
  return promise.then(value => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error: error as { code: string; message: string } }));
}
