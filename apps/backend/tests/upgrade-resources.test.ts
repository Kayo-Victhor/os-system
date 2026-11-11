import { expect, it, vi } from "vitest";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withUpgradeResources } from "./helpers/upgrade-resources.js";

it("remove o diretório mesmo se a conexão inicial falhar, sem executar o setup", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "os-system-cleanup-test-"));
  const failure = new Error("Conexão indisponível");
  const admin = { connect: vi.fn().mockRejectedValue(failure), end: vi.fn().mockResolvedValue(undefined) };
  const run = vi.fn();
  let created = false;
  const drop = vi.fn();
  await expect(withUpgradeResources(directory, admin, run, async () => {
    if (created) await drop();
  })).rejects.toBe(failure);
  expect(run).not.toHaveBeenCalled(); expect(drop).not.toHaveBeenCalled();
  expect(admin.end).toHaveBeenCalledOnce();
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("preserva a causa original e relata falhas de cleanup sem impedir a remoção do diretório", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "os-system-cleanup-test-"));
  const setup = new Error("Falha de setup"), cleanup = new Error("Falha de limpeza");
  const admin = { connect: vi.fn().mockRejectedValue(setup), end: vi.fn().mockRejectedValue(cleanup) };
  const error = await withUpgradeResources(directory, admin, vi.fn(), async () => {}).catch(e => e);
  expect(error).toBeInstanceOf(AggregateError);
  expect(error.errors).toEqual([setup, cleanup]);
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
});
