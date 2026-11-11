-- Keep primary administrator identity consistent alongside the existing
-- tenant requirement and unique partial index per tenant. Invalid existing
-- rows make this migration fail rather than silently promoting any user.
ALTER TABLE "User"
ADD CONSTRAINT "User_primary_admin_requires_admin_role_check"
CHECK ("isPrimaryAdmin" = false OR "role" = 'ADMIN'::"UserRole");
