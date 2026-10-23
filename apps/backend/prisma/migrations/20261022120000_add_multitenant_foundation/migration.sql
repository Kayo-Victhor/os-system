-- Expand the schema without making current writes tenant-aware yet. The fixed
-- identifier is shared with the idempotent seed and represents only the
-- company that owns records created before the multi-tenant transition.
CREATE TYPE "TenantStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

CREATE TABLE "Tenant" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "status" "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Tenant_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Tenant_slug_key" ON "Tenant"("slug");

INSERT INTO "Tenant" ("id", "name", "slug", "status", "createdAt", "updatedAt")
VALUES (
    '00000000-0000-4000-8000-000000000001',
    'OS System',
    'os-system',
    'ACTIVE',
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
);

ALTER TABLE "User" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "Customer" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "CustomerAccount" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "ServiceOrder" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "PendingCustomerRegistration" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "EmailOutbox" ADD COLUMN "tenantId" TEXT;

UPDATE "User" SET "tenantId" = '00000000-0000-4000-8000-000000000001';
UPDATE "Customer" SET "tenantId" = '00000000-0000-4000-8000-000000000001';
UPDATE "CustomerAccount" SET "tenantId" = '00000000-0000-4000-8000-000000000001';
UPDATE "ServiceOrder" SET "tenantId" = '00000000-0000-4000-8000-000000000001';
UPDATE "PendingCustomerRegistration" SET "tenantId" = '00000000-0000-4000-8000-000000000001';
UPDATE "EmailOutbox" SET "tenantId" = '00000000-0000-4000-8000-000000000001';

CREATE INDEX "User_tenantId_role_idx" ON "User"("tenantId", "role");
CREATE INDEX "Customer_tenantId_createdAt_idx" ON "Customer"("tenantId", "createdAt" DESC);
CREATE INDEX "CustomerAccount_tenantId_idx" ON "CustomerAccount"("tenantId");
CREATE INDEX "ServiceOrder_tenantId_createdAt_idx" ON "ServiceOrder"("tenantId", "createdAt" DESC);
CREATE INDEX "PendingCustomerRegistration_tenantId_expiresAt_idx"
ON "PendingCustomerRegistration"("tenantId", "expiresAt");
CREATE INDEX "EmailOutbox_tenantId_status_availableAt_idx"
ON "EmailOutbox"("tenantId", "status", "availableAt");

ALTER TABLE "User"
ADD CONSTRAINT "User_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Customer"
ADD CONSTRAINT "Customer_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerAccount"
ADD CONSTRAINT "CustomerAccount_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ServiceOrder"
ADD CONSTRAINT "ServiceOrder_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PendingCustomerRegistration"
ADD CONSTRAINT "PendingCustomerRegistration_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmailOutbox"
ADD CONSTRAINT "EmailOutbox_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

DROP INDEX "User_single_primary_admin_idx";

ALTER TABLE "User"
ADD CONSTRAINT "User_primary_admin_requires_tenant_check"
CHECK ("isPrimaryAdmin" = false OR "tenantId" IS NOT NULL);

CREATE UNIQUE INDEX "User_single_primary_admin_per_tenant_idx"
ON "User"("tenantId")
WHERE "isPrimaryAdmin" = true;

-- Tenant is backend-only. RLS and revoked Data API grants are defense in depth;
-- application-level tenant isolation will be implemented in later blocks.
ALTER TABLE public."Tenant" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL PRIVILEGES ON TABLE public."Tenant" FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL PRIVILEGES ON TABLE public."Tenant" FROM authenticated;
    END IF;
END $$;
