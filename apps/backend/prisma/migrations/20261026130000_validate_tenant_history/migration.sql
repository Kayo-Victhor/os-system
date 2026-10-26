-- Validate inherited history without assigning or deleting historical data.
-- Orphan orders remain quarantined by explicit application tenant filters.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "ServiceOrderEvent" e
    JOIN "ServiceOrder" o ON o.id = e."serviceOrderId"
    JOIN "User" u ON u.id IN (e."actorId", e."previousTechnicianId", e."newTechnicianId")
    WHERE o."tenantId" IS NOT NULL AND u."tenantId" IS DISTINCT FROM o."tenantId"
  ) OR EXISTS (
    SELECT 1 FROM "ServiceOrderNote" n
    JOIN "ServiceOrder" o ON o.id = n."serviceOrderId"
    JOIN "User" u ON u.id = n."authorId"
    WHERE o."tenantId" IS NOT NULL AND u."tenantId" IS DISTINCT FROM o."tenantId"
  ) THEN
    RAISE EXCEPTION 'Existing cross-tenant history requires explicit remediation';
  END IF;
END $$;
