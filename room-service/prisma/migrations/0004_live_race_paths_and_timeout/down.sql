-- Down migration for 0004_live_race_paths_and_timeout

ALTER TABLE "results"
  DROP COLUMN IF EXISTS "activity_status";

UPDATE "room_configs"
SET
  "config" = ("config" - 'race_timeout_s' - 'paths_max_points' - 'paths_rate_limit_per_min'),
  "version" = GREATEST(1, "version" - 1)
WHERE "key" = 'default';
