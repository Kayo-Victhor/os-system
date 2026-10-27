-- No data adoption, normalization UPDATE or deletion. Abort atomically on
-- ambiguous legacy identities. Run with coordinated writers (see MULTITENANCY).
-- One DO statement is atomic and leaves Prisma able to persist the original
-- diagnostic on failure (no explicit aborted transaction left on its connection).
DO $$
DECLARE table_name text;
DECLARE invalid boolean;
BEGIN
  LOCK TABLE "User", "CustomerAccount", "PendingCustomerRegistration", "Customer"
    IN SHARE ROW EXCLUSIVE MODE;
  FOREACH table_name IN ARRAY ARRAY['User', 'CustomerAccount', 'PendingCustomerRegistration'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE email <> btrim(email))', table_name) INTO invalid;
    IF invalid THEN
      RAISE EXCEPTION 'Identity preflight: surrounding e-mail whitespace in %. Explicit remediation required.', table_name;
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE "tenantId" IS NOT NULL GROUP BY "tenantId", lower(email) HAVING count(*) > 1)', table_name) INTO invalid;
    IF invalid THEN
      RAISE EXCEPTION 'Identity preflight: duplicate case-insensitive e-mail within tenant in %. Explicit remediation required.', table_name;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM "User" u JOIN "CustomerAccount" a
    ON a."tenantId" = u."tenantId" AND lower(a.email) = lower(u.email)) THEN
    RAISE EXCEPTION 'Identity preflight: User/CustomerAccount collision within tenant. Explicit remediation required.';
  END IF;
  IF EXISTS (SELECT 1 FROM "Customer" WHERE document IS NOT NULL
    AND upper(regexp_replace(document, '[^a-zA-Z0-9]', '', 'g')) = '') THEN
    RAISE EXCEPTION 'Identity preflight: empty normalized document. Explicit remediation required.';
  END IF;
  IF EXISTS (SELECT 1 FROM "Customer" WHERE "tenantId" IS NOT NULL AND document IS NOT NULL
    GROUP BY "tenantId", upper(regexp_replace(document, '[^a-zA-Z0-9]', '', 'g')) HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Identity preflight: duplicate normalized document within tenant. Explicit remediation required.';
  END IF;
-- Expression indexes deliberately maintained in SQL, not Prisma @@unique.
CREATE UNIQUE INDEX "User_tenant_email_ci_key" ON "User" ("tenantId", lower(email));
CREATE UNIQUE INDEX "CustomerAccount_tenant_email_ci_key" ON "CustomerAccount" ("tenantId", lower(email));
CREATE UNIQUE INDEX "PendingCustomerRegistration_tenant_email_ci_key" ON "PendingCustomerRegistration" ("tenantId", lower(email));
CREATE UNIQUE INDEX "Customer_tenant_document_normalized_key" ON "Customer"
  ("tenantId", upper(regexp_replace(document, '[^a-zA-Z0-9]', '', 'g')));

ALTER TABLE "User" ADD CONSTRAINT "User_email_trimmed_check" CHECK (email = btrim(email));
ALTER TABLE "CustomerAccount" ADD CONSTRAINT "CustomerAccount_email_trimmed_check" CHECK (email = btrim(email));
ALTER TABLE "PendingCustomerRegistration" ADD CONSTRAINT "PendingCustomerRegistration_email_trimmed_check" CHECK (email = btrim(email));
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_document_not_empty_check"
  CHECK (document IS NULL OR upper(regexp_replace(document, '[^a-zA-Z0-9]', '', 'g')) <> '');

DROP INDEX "User_email_key";
DROP INDEX "CustomerAccount_email_key";
DROP INDEX "PendingCustomerRegistration_email_key";
DROP INDEX "Customer_document_key";
END $$;
