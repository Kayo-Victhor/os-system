import { rm } from "node:fs/promises";

/** Keep the setup error first, but attempt every independent cleanup step. */
export async function withUpgradeResources(
  directory: string,
  admin: { connect(): Promise<unknown>; end(): Promise<unknown> },
  run: () => Promise<void>,
  cleanupDatabase: () => Promise<void>,
) {
  const errors: unknown[] = [];
  try {
    await admin.connect();
    await run();
  } catch (error) { errors.push(error); }
  for (const cleanup of [cleanupDatabase, () => admin.end(), () => rm(directory, { recursive: true, force: true })]) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Falha de upgrade e/ou limpeza; a primeira causa foi preservada");
}
