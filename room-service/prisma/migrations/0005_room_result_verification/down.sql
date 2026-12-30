-- Down migration for 0005_room_result_verification

DROP INDEX IF EXISTS "results_activity_id_idx";

ALTER TABLE "results"
  DROP COLUMN IF EXISTS "last_event_at",
  DROP COLUMN IF EXISTS "original_rank";

ALTER TABLE "rooms"
  DROP COLUMN IF EXISTS "results_version";
