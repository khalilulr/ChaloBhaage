-- Migration 0004: Live race activity_status cache + config-driven race timeout & path limits

ALTER TABLE "results"
  ADD COLUMN "activity_status" TEXT;

UPDATE "room_configs"
SET
  "config" = jsonb_set(
    jsonb_set(
      jsonb_set("config", '{race_timeout_s}', '14400'::jsonb, true),
      '{paths_max_points}',
      '500'::jsonb,
      true
    ),
    '{paths_rate_limit_per_min}',
    '60'::jsonb,
    true
  ),
  "version" = "version" + 1
WHERE "key" = 'default';
