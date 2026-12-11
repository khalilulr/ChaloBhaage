-- Allow multiple anonymized ('Deleted user', subject_id = '') rows per room
-- while preserving uniqueness for active non-deleted participants.

DROP INDEX IF EXISTS "members_room_id_name_ci_active_idx";
DROP INDEX IF EXISTS "members_room_id_subject_active_idx";

CREATE UNIQUE INDEX "members_room_id_name_ci_active_idx"
  ON "members" ("room_id", LOWER("name"))
  WHERE "left_at" IS NULL AND "removed" = false AND "subject_id" <> '';

CREATE UNIQUE INDEX "members_room_id_subject_active_idx"
  ON "members" ("room_id", "subject_id")
  WHERE "left_at" IS NULL AND "removed" = false AND "subject_id" <> '';
