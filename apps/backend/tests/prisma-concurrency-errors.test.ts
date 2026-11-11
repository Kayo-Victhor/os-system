import { describe, expect, it } from "vitest";
import { mapPrismaError } from "../src/lib/prisma-errors.js";

describe("conflitos transitórios de banco", () => {
  it("mapeia P2034 para 409 sem expor SQL e sem retry implícito", () => {
    expect(mapPrismaError({ name: "PrismaClientKnownRequestError", code: "P2034", message: "SQL interno" }))
      .toEqual({ status: 409, body: { error: "A operação entrou em conflito com outra alteração. Tente novamente." } });
  });
  it("não confunde erro desconhecido com conflito recuperável", () => {
    expect(mapPrismaError(new Error("falha desconhecida"))).toBeNull();
    expect(mapPrismaError({ name: "PrismaClientKnownRequestError", code: "P2010" })).toBeNull();
    expect(mapPrismaError({ name: "PrismaClientKnownRequestError", code: "P2039", meta: { driverAdapterError: { cause: { originalCode: "23514" } } } })).toBeNull();
  });
  it.each([
    { code: "P2039", meta: { driverAdapterError: { cause: { originalCode: "40P01" } } } },
    { code: "P2010", meta: { code: "40P01" } },
    { code: "P2010", meta: { code: "40001" } },
  ])("trata SQLSTATE transitório sem expor o erro bruto ($code)", error => {
    expect(mapPrismaError({ name: "PrismaClientKnownRequestError", ...error })?.status).toBe(409);
  });
});
