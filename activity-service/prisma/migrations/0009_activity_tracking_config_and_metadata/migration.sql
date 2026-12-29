-- Add optional user-editable title & note on activities and singleton activity_configs table

ALTER TABLE "activities"
  ADD COLUMN IF NOT EXISTS "title" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "note" VARCHAR(280);

CREATE TABLE IF NOT EXISTS "activity_configs" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "version" INTEGER NOT NULL DEFAULT 1,
  "config" JSONB NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "activity_configs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "activity_configs_singleton_chk" CHECK ("id" = 1)
);

INSERT INTO "activity_configs" ("id", "version", "config", "updated_at")
VALUES (
  1,
  1,
  '{
    "walk": {
      "max_speed_kmh": 9,
      "min_distance_m": 100,
      "auto_pause": { "enabled": true, "speed_threshold_mps": 0.5, "seconds": 10 },
      "counts_for_levels": false,
      "counts_for_rank": true,
      "counts_for_streak": true,
      "rank_scope": "walk_only"
    },
    "run": {
      "max_speed_kmh": 43.2,
      "min_distance_m": 100,
      "auto_pause": { "enabled": true, "speed_threshold_mps": 0.8, "seconds": 10 },
      "counts_for_levels": true,
      "counts_for_rank": true,
      "counts_for_streak": true,
      "rank_scope": "run"
    },
    "treadmill": {
      "min_pace_s_per_km": 90,
      "max_pace_s_per_km": 1800,
      "step_length_m": 0.78,
      "max_distance_km": 25,
      "max_duration_s": 14400,
      "daily_coin_cap": 100,
      "flat_coins_per_km": 4,
      "counts_for_levels": false,
      "counts_for_rank": false,
      "counts_for_streak": false
    },
    "gps": {
      "good_max_accuracy_m": 15,
      "weak_max_accuracy_m": 50,
      "lost_after_s": 15
    },
    "battery": {
      "warn_below_pct": 15
    },
    "countdown_s": 3,
    "unlock_hold_ms": 1500
  }'::jsonb,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("id") DO NOTHING;
