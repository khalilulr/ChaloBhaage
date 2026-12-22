-- Migration 0004: Streak user timezone, daily closeout tracking, idempotent freeze audit uses, and activity day sources

ALTER TABLE "streaks"
  ADD COLUMN IF NOT EXISTS "timezone" TEXT NOT NULL DEFAULT 'UTC',
  ADD COLUMN IF NOT EXISTS "last_closed_local_date" TEXT;

CREATE TABLE IF NOT EXISTS "streak_freeze_uses" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "date" TEXT NOT NULL,
  "timezone" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "wallet_usage_id" TEXT,
  "response_snapshot" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "streak_freeze_uses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "streak_freeze_uses_idempotency_key_key" UNIQUE ("idempotency_key")
);

CREATE INDEX IF NOT EXISTS "streak_freeze_uses_user_id_date_idx"
  ON "streak_freeze_uses" ("user_id", "date");

CREATE INDEX IF NOT EXISTS "streak_freeze_uses_user_id_created_at_idx"
  ON "streak_freeze_uses" ("user_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "activity_day_sources" (
  "activity_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "activity_type" TEXT NOT NULL,
  "started_at" TIMESTAMPTZ(6) NOT NULL,
  "utc_day" TEXT NOT NULL,
  "local_day" TEXT NOT NULL,
  "timezone" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'verified',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "activity_day_sources_pkey" PRIMARY KEY ("activity_id"),
  CONSTRAINT "activity_day_sources_status_check" CHECK ("status" IN ('verified', 'rejected'))
);

CREATE INDEX IF NOT EXISTS "activity_day_sources_user_id_status_local_day_idx"
  ON "activity_day_sources" ("user_id", "status", "local_day");
