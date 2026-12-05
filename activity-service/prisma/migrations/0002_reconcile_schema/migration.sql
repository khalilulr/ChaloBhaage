-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 0002 – reconcile activities & activity_outcomes with Step 3 contract
-- Never edit 0001_init once applied; all schema changes go into 0002+.
-- ─────────────────────────────────────────────────────────────────────────────

-- ── activities ────────────────────────────────────────────────────────────────
ALTER TABLE "activities"
  RENAME COLUMN "polyline" TO "route_polyline";

ALTER TABLE "activities"
  ADD COLUMN "dropped_points" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "steps"          INTEGER,
  ADD COLUMN "source"         VARCHAR(64),
  ADD COLUMN "room_id"        TEXT;

-- Partial index for verified, non-deleted summary & room queries if needed
CREATE INDEX "activities_owner_verified"
  ON "activities" ("owner_id", "activity_type")
  WHERE "status" = 'verified' AND "deleted_at" IS NULL;

-- ── activity_outcomes ─────────────────────────────────────────────────────────
ALTER TABLE "activity_outcomes"
  ALTER COLUMN "event_id"   DROP NOT NULL,
  ALTER COLUMN "verified"   DROP NOT NULL,
  ALTER COLUMN "decided_at" DROP NOT NULL;

ALTER TABLE "activity_outcomes"
  ADD COLUMN "coins_awarded" INTEGER,
  ADD COLUMN "level"         INTEGER,
  ADD COLUMN "updated_at"    TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TRIGGER "activity_outcomes_updated_at"
  BEFORE UPDATE ON "activity_outcomes"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
