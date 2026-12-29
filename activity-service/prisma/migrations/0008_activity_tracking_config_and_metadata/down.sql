-- Revert 0008_activity_tracking_config_and_metadata

DROP TABLE IF EXISTS "activity_configs";

ALTER TABLE "activities"
  DROP COLUMN IF EXISTS "note",
  DROP COLUMN IF EXISTS "title";
