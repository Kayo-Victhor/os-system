import type { Prisma } from "../generated/prisma/client.js";
import { requireTenantId } from "./tenant-scope.js";

/** Documents are identifiers, not presentation: ignore punctuation and case.
 * Kept identical to the SQL expression index; legacy display values are not rewritten. */
export function normalizeDocument(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

export async function documentExists(tx: Prisma.TransactionClient, tenantId: string, document: string) {
  requireTenantId(tenantId);
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "Customer" WHERE "tenantId" = ${tenantId}
      AND upper(regexp_replace("document", '[^a-zA-Z0-9]', '', 'g')) = ${normalizeDocument(document)}
    LIMIT 1
  `;
  return rows.length > 0;
}
