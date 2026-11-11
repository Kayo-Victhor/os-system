-- Shared locks do not refresh RepeatableRead snapshots. A real row version on
-- each parent forces an older concurrent snapshot to abort with SQLSTATE 40001.
-- Tenant values and ownership are unchanged; existing history guards remain.
CREATE OR REPLACE FUNCTION enforce_service_order_history_tenant() RETURNS trigger AS $$
DECLARE
  order_tenant TEXT;
  user_tenant TEXT;
  author_id TEXT;
  referenced_ids TEXT[];
  referenced_id TEXT;
BEGIN
  UPDATE "ServiceOrder" SET "tenantId" = "tenantId"
    WHERE id = NEW."serviceOrderId" RETURNING "tenantId" INTO order_tenant;
  IF order_tenant IS NULL THEN
    RAISE EXCEPTION 'Historical order requires tenant' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'ServiceOrderNote' THEN
    author_id := NEW."authorId";
    referenced_ids := ARRAY[author_id];
  ELSE
    author_id := NEW."actorId";
    referenced_ids := ARRAY[author_id, NEW."previousTechnicianId", NEW."newTechnicianId"];
  END IF;
  -- Stable ordering and deduplication avoid inversions among history users.
  FOR referenced_id IN SELECT DISTINCT id FROM unnest(referenced_ids) AS ids(id)
    WHERE id IS NOT NULL ORDER BY id
  LOOP
    UPDATE "User" SET "tenantId" = "tenantId"
      WHERE id = referenced_id RETURNING "tenantId" INTO user_tenant;
    IF NOT FOUND THEN
      -- Only technician snapshots can outlive the referenced user.
      IF referenced_id = author_id THEN
        RAISE EXCEPTION 'History author does not exist' USING ERRCODE = '23514';
      END IF;
    ELSIF user_tenant IS DISTINCT FROM order_tenant THEN
      RAISE EXCEPTION 'History user tenant mismatch' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
