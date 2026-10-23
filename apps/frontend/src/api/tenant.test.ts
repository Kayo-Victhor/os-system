import { describe, expect, it } from "vitest";
import { tenantHeaders, tenantSlugFromPath } from "./tenant.ts";

describe("contexto de empresa pela rota", () => {
  it.each(["/empresa/empresa-a/login", "/empresa/empresa-a/customer/area", "/empresa/empresa-a"])("resolve %s", (path) => {
    expect(tenantSlugFromPath(path)).toBe("empresa-a");
    expect(tenantHeaders(path)).toEqual({ "x-tenant-slug": "empresa-a" });
  });

  it.each(["/login", "/customer/login", "/empresa/", "/empresa/-invalida/login", "/empresa/Empresa/login", "/empresa/%2e%2e/login", `/empresa/${"a".repeat(64)}/login`])("não aplica fallback para %s", (path) => {
    expect(tenantSlugFromPath(path)).toBeNull();
    expect(tenantHeaders(path)).toEqual({});
  });
});
