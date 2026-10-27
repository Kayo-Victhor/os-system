import { beforeEach, expect, it } from "vitest";
import { createFixtureUser } from "../helpers/fixtures.js";
import { resetDatabase, testPrisma } from "../helpers/test-db.js";

beforeEach(resetDatabase);

it.each([
  "postgresql://localhost:5432/os_system",
  "postgresql://remote.example.test:5432/os_system_test",
  "postgresql://localhost:5432/os_system_test_backup",
])("recusa cleanup fora da base descartável exata (%s)", async invalid => {
  const { user } = await createFixtureUser("ATTENDANT");
  const original = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = invalid;
    await expect(resetDatabase()).rejects.toThrow("Recusando operação destrutiva");
  } finally { process.env.DATABASE_URL = original; }
  expect(await testPrisma.user.findUnique({ where: { id: user.id } })).toEqual(user);
});
