-- Revert 0003_add_avatar_url
ALTER TABLE "users"
  DROP COLUMN IF EXISTS "avatar_url";
