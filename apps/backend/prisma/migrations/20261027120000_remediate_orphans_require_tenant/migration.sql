-- APPROVED DESTRUCTIVE POLICY: orphan identities/operations and their invalid
-- dependents are deleted, NEVER adopted by the initial company. Back up and
-- stop all writers before applying in a separately approved real rollout.
-- One statement keeps classification, deletion and NOT NULL atomic, including
-- when Prisma records a failed preflight. No TRUNCATE or trigger disabling.
DO $$
DECLARE table_name text;
DECLARE invalid boolean;
BEGIN
  LOCK TABLE "User", "Customer", "CustomerAccount", "ServiceOrder",
    "PendingCustomerRegistration", "EmailOutbox", "ServiceOrderEvent",
    "ServiceOrderNote", "RefreshToken", "PasswordResetToken", "CustomerSession",
    "CustomerSessionRefreshToken", "CustomerAccountPasswordResetToken",
    "PendingCustomerRegistrationToken" IN ACCESS EXCLUSIVE MODE;

  -- Two individually valid identities cannot be arbitrarily chosen as owner.
  IF EXISTS (SELECT 1 FROM "User" u JOIN "Tenant" t ON t.id=u."tenantId"
    JOIN "CustomerAccount" a ON a."tenantId"=u."tenantId" AND lower(a.email)=lower(u.email)
    JOIN "Customer" c ON c.id=a."customerId" AND c."tenantId"=a."tenantId") THEN
    RAISE EXCEPTION 'Tenant remediation preflight: ambiguous User/CustomerAccount identity; explicit decision required';
  END IF;
  IF EXISTS (SELECT 1 FROM "EmailOutbox" WHERE type::text NOT IN
    ('CUSTOMER_REGISTRATION_VERIFICATION','CUSTOMER_PASSWORD_RESET','INTERNAL_PASSWORD_RESET')) THEN
    RAISE EXCEPTION 'Tenant remediation preflight: unknown outbox type; dependency classification required';
  END IF;

  CREATE TEMP TABLE "_tenant_remediation_ids" (entity text, id text, PRIMARY KEY(entity,id)) ON COMMIT DROP;
  FOREACH table_name IN ARRAY ARRAY['User','Customer','PendingCustomerRegistration'] LOOP
    EXECUTE format('INSERT INTO "_tenant_remediation_ids" SELECT %L, r.id FROM %I r
      WHERE NOT EXISTS (SELECT 1 FROM "Tenant" t WHERE t.id=r."tenantId")', table_name, table_name);
  END LOOP;
  INSERT INTO "_tenant_remediation_ids"
    SELECT 'CustomerAccount', a.id FROM "CustomerAccount" a
    WHERE NOT EXISTS (SELECT 1 FROM "Tenant" t WHERE t.id=a."tenantId")
      OR NOT EXISTS (SELECT 1 FROM "Customer" c WHERE c.id=a."customerId" AND c."tenantId"=a."tenantId");
  INSERT INTO "_tenant_remediation_ids"
    SELECT 'ServiceOrder', o.id FROM "ServiceOrder" o
    WHERE NOT EXISTS (SELECT 1 FROM "Tenant" t WHERE t.id=o."tenantId")
      OR NOT EXISTS (SELECT 1 FROM "Customer" c WHERE c.id=o."customerId" AND c."tenantId"=o."tenantId")
      OR NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id=o."createdById" AND u."tenantId"=o."tenantId");

  INSERT INTO "_tenant_remediation_ids"
    SELECT 'ServiceOrderNote', n.id FROM "ServiceOrderNote" n
    LEFT JOIN "ServiceOrder" o ON o.id=n."serviceOrderId"
    WHERE o.id IS NULL OR EXISTS (SELECT 1 FROM "_tenant_remediation_ids" b WHERE b.entity='ServiceOrder' AND b.id=o.id)
      OR (n."authorId" IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "User" u WHERE u.id=n."authorId" AND u."tenantId"=o."tenantId"));
  INSERT INTO "_tenant_remediation_ids"
    SELECT 'ServiceOrderEvent', e.id FROM "ServiceOrderEvent" e
    LEFT JOIN "ServiceOrder" o ON o.id=e."serviceOrderId"
    WHERE o.id IS NULL OR EXISTS (SELECT 1 FROM "_tenant_remediation_ids" b WHERE b.entity='ServiceOrder' AND b.id=o.id)
      OR (e."actorId" IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "User" u WHERE u.id=e."actorId" AND u."tenantId"=o."tenantId"))
      OR EXISTS (SELECT 1 FROM "User" u WHERE u.id IN (e."previousTechnicianId",e."newTechnicianId")
        AND u."tenantId" IS DISTINCT FROM o."tenantId");

  -- Outbox points to token IDs, not identity IDs. Capture those dependencies
  -- BEFORE deleting security records. Missing tokens alone are normal in sent
  -- history (consumption/retention) and do not invalidate a tenant-owned message.
  INSERT INTO "_tenant_remediation_ids"
    SELECT 'EmailOutbox', o.id FROM "EmailOutbox" o
    WHERE NOT EXISTS (SELECT 1 FROM "Tenant" t WHERE t.id=o."tenantId")
      OR (o.type='INTERNAL_PASSWORD_RESET' AND EXISTS (
        SELECT 1 FROM "PasswordResetToken" r JOIN "User" u ON u.id=r."userId"
        WHERE r.id=o."relatedEntityId" AND (u."tenantId" IS DISTINCT FROM o."tenantId"
          OR EXISTS (SELECT 1 FROM "_tenant_remediation_ids" b WHERE b.entity='User' AND b.id=u.id))))
      OR (o.type='CUSTOMER_PASSWORD_RESET' AND EXISTS (
        SELECT 1 FROM "CustomerAccountPasswordResetToken" r JOIN "CustomerAccount" a ON a.id=r."customerAccountId"
        WHERE r.id=o."relatedEntityId" AND (a."tenantId" IS DISTINCT FROM o."tenantId"
          OR EXISTS (SELECT 1 FROM "_tenant_remediation_ids" b WHERE b.entity='CustomerAccount' AND b.id=a.id))))
      OR (o.type='CUSTOMER_REGISTRATION_VERIFICATION' AND EXISTS (
        SELECT 1 FROM "PendingCustomerRegistrationToken" r JOIN "PendingCustomerRegistration" p ON p.id=r."pendingRegistrationId"
        WHERE r.id=o."relatedEntityId" AND (p."tenantId" IS DISTINCT FROM o."tenantId"
          OR EXISTS (SELECT 1 FROM "_tenant_remediation_ids" b WHERE b.entity='PendingCustomerRegistration' AND b.id=p.id))));

  DELETE FROM "ServiceOrderNote" r USING "_tenant_remediation_ids" b WHERE b.entity='ServiceOrderNote' AND b.id=r.id;
  DELETE FROM "ServiceOrderEvent" r USING "_tenant_remediation_ids" b WHERE b.entity='ServiceOrderEvent' AND b.id=r.id;
  DELETE FROM "ServiceOrder" r USING "_tenant_remediation_ids" b WHERE b.entity='ServiceOrder' AND b.id=r.id;
  -- Invalid optional assignment is removed, not the otherwise valid order.
  -- Raw SQL does not change updatedAt/SLA or invent a business history event.
  UPDATE "ServiceOrder" o SET "technicianId"=NULL WHERE o."technicianId" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id=o."technicianId" AND u."tenantId"=o."tenantId");
  DELETE FROM "EmailOutbox" r USING "_tenant_remediation_ids" b WHERE b.entity='EmailOutbox' AND b.id=r.id;

  DELETE FROM "CustomerSessionRefreshToken" r USING "CustomerSession" s, "_tenant_remediation_ids" b
    WHERE r."customerSessionId"=s.id AND b.entity='CustomerAccount' AND b.id=s."customerAccountId";
  DELETE FROM "CustomerSessionRefreshToken" r WHERE NOT EXISTS (SELECT 1 FROM "CustomerSession" s WHERE s.id=r."customerSessionId");
  DELETE FROM "CustomerSession" r USING "_tenant_remediation_ids" b WHERE b.entity='CustomerAccount' AND b.id=r."customerAccountId";
  DELETE FROM "CustomerSession" r WHERE NOT EXISTS (SELECT 1 FROM "CustomerAccount" a WHERE a.id=r."customerAccountId");
  DELETE FROM "CustomerAccountPasswordResetToken" r USING "_tenant_remediation_ids" b WHERE b.entity='CustomerAccount' AND b.id=r."customerAccountId";
  DELETE FROM "CustomerAccountPasswordResetToken" r WHERE NOT EXISTS (SELECT 1 FROM "CustomerAccount" a WHERE a.id=r."customerAccountId");
  DELETE FROM "CustomerAccount" r USING "_tenant_remediation_ids" b WHERE b.entity='CustomerAccount' AND b.id=r.id;
  DELETE FROM "PendingCustomerRegistrationToken" r USING "_tenant_remediation_ids" b WHERE b.entity='PendingCustomerRegistration' AND b.id=r."pendingRegistrationId";
  DELETE FROM "PendingCustomerRegistrationToken" r WHERE NOT EXISTS (SELECT 1 FROM "PendingCustomerRegistration" p WHERE p.id=r."pendingRegistrationId");
  DELETE FROM "PendingCustomerRegistration" r USING "_tenant_remediation_ids" b WHERE b.entity='PendingCustomerRegistration' AND b.id=r.id;
  DELETE FROM "RefreshToken" r USING "_tenant_remediation_ids" b WHERE b.entity='User' AND b.id=r."userId";
  DELETE FROM "RefreshToken" r WHERE NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id=r."userId");
  DELETE FROM "PasswordResetToken" r USING "_tenant_remediation_ids" b WHERE b.entity='User' AND b.id=r."userId";
  DELETE FROM "PasswordResetToken" r WHERE NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id=r."userId");
  DELETE FROM "Customer" r USING "_tenant_remediation_ids" b WHERE b.entity='Customer' AND b.id=r.id;
  DELETE FROM "User" r USING "_tenant_remediation_ids" b WHERE b.entity='User' AND b.id=r.id;

  FOREACH table_name IN ARRAY ARRAY['User','Customer','CustomerAccount','ServiceOrder','PendingCustomerRegistration','EmailOutbox'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I r WHERE NOT EXISTS (SELECT 1 FROM "Tenant" t WHERE t.id=r."tenantId"))', table_name) INTO invalid;
    IF invalid THEN RAISE EXCEPTION 'Tenant remediation postflight: unresolved tenant in %', table_name; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM "ServiceOrder" o JOIN "Customer" c ON c.id=o."customerId"
    JOIN "User" u ON u.id=o."createdById" LEFT JOIN "User" tech ON tech.id=o."technicianId"
    WHERE c."tenantId" IS DISTINCT FROM o."tenantId" OR u."tenantId" IS DISTINCT FROM o."tenantId"
      OR (tech.id IS NOT NULL AND tech."tenantId" IS DISTINCT FROM o."tenantId"))
    OR EXISTS (SELECT 1 FROM "CustomerAccount" a JOIN "Customer" c ON c.id=a."customerId"
      WHERE a."tenantId" IS DISTINCT FROM c."tenantId") THEN
    RAISE EXCEPTION 'Tenant remediation postflight: unresolved composite reference';
  END IF;
  ALTER TABLE "User" ALTER COLUMN "tenantId" SET NOT NULL;
  ALTER TABLE "Customer" ALTER COLUMN "tenantId" SET NOT NULL;
  ALTER TABLE "CustomerAccount" ALTER COLUMN "tenantId" SET NOT NULL;
  ALTER TABLE "ServiceOrder" ALTER COLUMN "tenantId" SET NOT NULL;
  ALTER TABLE "PendingCustomerRegistration" ALTER COLUMN "tenantId" SET NOT NULL;
  ALTER TABLE "EmailOutbox" ALTER COLUMN "tenantId" SET NOT NULL;
  ALTER TABLE "ServiceOrder" VALIDATE CONSTRAINT "ServiceOrder_requires_tenant_check";
  ALTER TABLE "ServiceOrder" VALIDATE CONSTRAINT "ServiceOrder_tenant_customer_fkey";
  ALTER TABLE "ServiceOrder" VALIDATE CONSTRAINT "ServiceOrder_tenant_creator_fkey";
  ALTER TABLE "ServiceOrder" VALIDATE CONSTRAINT "ServiceOrder_tenant_technician_fkey";
  ALTER TABLE "CustomerAccount" VALIDATE CONSTRAINT "CustomerAccount_tenant_customer_fkey";
END $$;
