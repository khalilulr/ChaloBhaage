-- Migration 0005: Post-finish race verification state, original rank audit field, event ordering, and results_version

ALTER TABLE "rooms"
  ADD COLUMN "results_version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "results"
  ADD COLUMN "original_rank" INTEGER,
  ADD COLUMN "last_event_at" TIMESTAMPTZ(6);

UPDATE "results"
SET "original_rank" = "rank"
WHERE "original_rank" IS NULL AND "rank" IS NOT NULL;

CREATE INDEX "results_activity_id_idx"
  ON "results" ("activity_id")
  WHERE "activity_id" IS NOT NULL;
