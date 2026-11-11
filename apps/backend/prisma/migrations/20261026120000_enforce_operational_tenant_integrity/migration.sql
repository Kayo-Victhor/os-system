-- Preserve historical nullable rows without assigning an owner. NOT VALID
-- checks enforce all future inserts/updates; historical remediation remains
-- explicit. Composite FKs reject existing cross-company non-null references
-- rather than silently moving or deleting business data.
CREATE UNIQUE INDEX "User_tenantId_id_key" ON "User"("tenantId", "id");
CREATE UNIQUE INDEX "Customer_tenantId_id_key" ON "Customer"("tenantId", "id");
CREATE INDEX "ServiceOrder_tenantId_technicianId_idx" ON "ServiceOrder"("tenantId", "technicianId");
CREATE INDEX "ServiceOrder_tenantId_customerId_idx" ON "ServiceOrder"("tenantId", "customerId");

ALTER TABLE "ServiceOrder" ADD CONSTRAINT "ServiceOrder_requires_tenant_check"
CHECK ("tenantId" IS NOT NULL) NOT VALID;

-- Original single-column FKs retain their existing deletion actions, notably
-- SET NULL for a removed technician and CASCADE for a removed customer account.
-- NO ACTION checks the final state after those actions without nulling tenantId.
ALTER TABLE "ServiceOrder" ADD CONSTRAINT "ServiceOrder_tenant_customer_fkey"
FOREIGN KEY ("tenantId", "customerId") REFERENCES "Customer"("tenantId", "id");
ALTER TABLE "ServiceOrder" ADD CONSTRAINT "ServiceOrder_tenant_creator_fkey"
FOREIGN KEY ("tenantId", "createdById") REFERENCES "User"("tenantId", "id");
ALTER TABLE "ServiceOrder" ADD CONSTRAINT "ServiceOrder_tenant_technician_fkey"
FOREIGN KEY ("tenantId", "technicianId") REFERENCES "User"("tenantId", "id");
ALTER TABLE "CustomerAccount" ADD CONSTRAINT "CustomerAccount_tenant_customer_fkey"
FOREIGN KEY ("tenantId", "customerId") REFERENCES "Customer"("tenantId", "id");

-- Events/notes inherit tenant from the order: no duplicated tenant column.
-- Shared row locks serialize checks with changes of parent/author tenant.
CREATE FUNCTION enforce_service_order_history_tenant() RETURNS trigger AS $$
DECLARE
  order_tenant TEXT;
  user_tenant TEXT;
  author_id TEXT;
  technician_id TEXT;
BEGIN
  SELECT "tenantId" INTO order_tenant FROM "ServiceOrder"
    WHERE "id" = NEW."serviceOrderId" FOR SHARE;
  IF order_tenant IS NULL THEN
    RAISE EXCEPTION 'Historical order requires tenant' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'ServiceOrderNote' THEN
    author_id := NEW."authorId";
  ELSE
    author_id := NEW."actorId";
  END IF;
  IF author_id IS NOT NULL THEN
    SELECT "tenantId" INTO user_tenant FROM "User" WHERE "id" = author_id FOR SHARE;
    IF user_tenant IS DISTINCT FROM order_tenant THEN
      RAISE EXCEPTION 'History author tenant mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'ServiceOrderEvent' THEN
    FOREACH technician_id IN ARRAY ARRAY[NEW."previousTechnicianId", NEW."newTechnicianId"] LOOP
      IF technician_id IS NOT NULL THEN
        SELECT "tenantId" INTO user_tenant FROM "User" WHERE "id" = technician_id FOR SHARE;
        -- Snapshots may outlive deleted technicians; existing users must match.
        IF FOUND AND user_tenant IS DISTINCT FROM order_tenant THEN
          RAISE EXCEPTION 'History technician tenant mismatch' USING ERRCODE = '23514';
        END IF;
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ServiceOrderEvent_tenant_guard"
BEFORE INSERT OR UPDATE ON "ServiceOrderEvent"
FOR EACH ROW EXECUTE FUNCTION enforce_service_order_history_tenant();
CREATE TRIGGER "ServiceOrderNote_tenant_guard"
BEFORE INSERT OR UPDATE ON "ServiceOrderNote"
FOR EACH ROW EXECUTE FUNCTION enforce_service_order_history_tenant();

-- Protect the inherited relation from changes made through either parent.
CREATE FUNCTION prevent_history_tenant_change() RETURNS trigger AS $$
BEGIN
  IF NEW."tenantId" IS NOT DISTINCT FROM OLD."tenantId" THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'ServiceOrder' THEN
    IF EXISTS (SELECT 1 FROM "ServiceOrderEvent" WHERE "serviceOrderId" = OLD.id)
      OR EXISTS (SELECT 1 FROM "ServiceOrderNote" WHERE "serviceOrderId" = OLD.id) THEN
      RAISE EXCEPTION 'Order with history cannot change tenant' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM "ServiceOrderEvent" e JOIN "ServiceOrder" o ON o.id = e."serviceOrderId"
      WHERE (e."actorId" = OLD.id OR e."previousTechnicianId" = OLD.id OR e."newTechnicianId" = OLD.id)
        AND o."tenantId" IS DISTINCT FROM NEW."tenantId"
    ) OR EXISTS (
      SELECT 1 FROM "ServiceOrderNote" n JOIN "ServiceOrder" o ON o.id = n."serviceOrderId"
      WHERE n."authorId" = OLD.id AND o."tenantId" IS DISTINCT FROM NEW."tenantId"
    ) THEN
      RAISE EXCEPTION 'History author cannot change tenant' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ServiceOrder_history_tenant_guard"
BEFORE UPDATE OF "tenantId" ON "ServiceOrder"
FOR EACH ROW EXECUTE FUNCTION prevent_history_tenant_change();
CREATE TRIGGER "User_history_tenant_guard"
BEFORE UPDATE OF "tenantId" ON "User"
FOR EACH ROW EXECUTE FUNCTION prevent_history_tenant_change();
