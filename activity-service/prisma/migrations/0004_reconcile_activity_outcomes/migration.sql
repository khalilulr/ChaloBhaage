-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 0004 – reconcile activity_outcomes strictly with spec
-- Spec columns: activity_id (PK, FK), coins_awarded, level_cleared, new_level, updated_at
-- Drops Step 1/3 placeholder columns: id, event_id, verified, reason, decided_at, level, created_at
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "activity_outcomes"
  DROP CONSTRAINT IF EXISTS "activity_outcomes_pkey",
  DROP CONSTRAINT IF EXISTS "activity_outcomes_activity_key",
  DROP CONSTRAINT IF EXISTS "activity_outcomes_event_key";

ALTER TABLE "activity_outcomes"
  DROP COLUMN IF EXISTS "id",
  DROP COLUMN IF EXISTS "event_id",
  DROP COLUMN IF EXISTS "verified",
  DROP COLUMN IF EXISTS "reason",
  DROP COLUMN IF EXISTS "decided_at",
  DROP COLUMN IF EXISTS "level",
  DROP COLUMN IF EXISTS "created_at";

ALTER TABLE "activity_outcomes"
  ADD COLUMN IF NOT EXISTS "level_cleared" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "new_level"     INTEGER;

ALTER TABLE "activity_outcomes"
  ADD CONSTRAINT "activity_outcomes_pkey" PRIMARY KEY ("activity_id");
