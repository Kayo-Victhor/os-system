/** Fail closed if a service caller omits the already-resolved tenant context.
 * Prisma ignores undefined filters, so required TypeScript arguments alone
 * must not be the final protection against an accidentally unscoped query.
 */
export function requireTenantId(tenantId: string): string {
  if (typeof tenantId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
    throw new Error("Contexto de empresa inválido");
  }
  return tenantId;
}
