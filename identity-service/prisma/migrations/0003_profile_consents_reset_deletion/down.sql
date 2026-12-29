-- Revert 0003_profile_consents_reset_deletion

DROP TABLE IF EXISTS password_reset_tokens;

DROP INDEX IF EXISTS idx_users_deletion_scheduled;

ALTER TABLE users
  DROP COLUMN IF EXISTS height_cm,
  DROP COLUMN IF EXISTS height_unit,
  DROP COLUMN IF EXISTS birth_year,
  DROP COLUMN IF EXISTS terms_accepted_at,
  DROP COLUMN IF EXISTS consent_gps_processing,
  DROP COLUMN IF EXISTS consent_marketing,
  DROP COLUMN IF EXISTS deletion_scheduled_for;
