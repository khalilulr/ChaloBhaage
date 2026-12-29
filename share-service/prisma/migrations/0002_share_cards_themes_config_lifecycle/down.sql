DROP INDEX IF EXISTS "shares_active_dedupe_uq";
DROP INDEX IF EXISTS "shares_owner_idempotency_uq";
DROP INDEX IF EXISTS "shares_expiry_idx";
DROP INDEX IF EXISTS "shares_kind_ref_idx";

ALTER TABLE "shares" DROP CONSTRAINT IF EXISTS "shares_status_check";

ALTER TABLE "shares"
  DROP COLUMN IF EXISTS "updated_at",
  DROP COLUMN IF EXISTS "disabled_reason",
  DROP COLUMN IF EXISTS "disabled_at",
  DROP COLUMN IF EXISTS "expires_at",
  DROP COLUMN IF EXISTS "dedupe_key",
  DROP COLUMN IF EXISTS "request_hash",
  DROP COLUMN IF EXISTS "idempotency_key",
  DROP COLUMN IF EXISTS "route_preview",
  DROP COLUMN IF EXISTS "distance_label",
  DROP COLUMN IF EXISTS "date_label",
  DROP COLUMN IF EXISTS "title",
  DROP COLUMN IF EXISTS "options",
  DROP COLUMN IF EXISTS "theme_colors",
  DROP COLUMN IF EXISTS "theme_id",
  DROP COLUMN IF EXISTS "status";

DROP TABLE IF EXISTS "share_configs";
DROP TABLE IF EXISTS "share_themes";
