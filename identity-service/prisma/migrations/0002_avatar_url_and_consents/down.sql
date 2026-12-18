-- Revert 0002_avatar_url_and_consents
ALTER TABLE "users"
  DROP COLUMN IF EXISTS "avatar_url",
  DROP COLUMN IF EXISTS "consent_area_ranks";
