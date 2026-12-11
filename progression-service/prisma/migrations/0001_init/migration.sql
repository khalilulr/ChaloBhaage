-- ChaloBhaage progression-service initial schema (progression_db)

CREATE TABLE "user_levels" (
  "user_id" TEXT NOT NULL,
  "current_level" INTEGER NOT NULL DEFAULT 1 CHECK ("current_level" >= 1),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "user_levels_pkey" PRIMARY KEY ("user_id")
);

CREATE TABLE "level_records" (
  "user_id" TEXT NOT NULL,
  "level_number" INTEGER NOT NULL CHECK ("level_number" >= 1),
  "state" TEXT NOT NULL CHECK ("state" IN ('cleared', 'skipped')),
  "activity_id" TEXT,
  "skip_id" TEXT,
  "config_version" INTEGER NOT NULL CHECK ("config_version" >= 1),
  "at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "level_records_pkey" PRIMARY KEY ("user_id", "level_number")
);

CREATE INDEX "level_records_user_id_state_idx" ON "level_records" ("user_id", "state");
CREATE UNIQUE INDEX "level_records_activity_id_unique" ON "level_records" ("activity_id") WHERE "activity_id" IS NOT NULL;

CREATE TABLE "skips" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "from_level" INTEGER NOT NULL CHECK ("from_level" >= 1),
  "to_level" INTEGER NOT NULL CHECK ("to_level" > "from_level"),
  "cost" INTEGER NOT NULL CHECK ("cost" >= 0),
  "state" TEXT NOT NULL CHECK ("state" IN ('pending', 'debited', 'done', 'failed', 'refunded')),
  "idempotency_key" TEXT NOT NULL,
  "config_version" INTEGER NOT NULL CHECK ("config_version" >= 1),
  "wallet_ledger_id" TEXT,
  "error_code" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "skips_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "skips_idempotency_key_key" ON "skips" ("idempotency_key");
CREATE INDEX "skips_state_updated_at_idx" ON "skips" ("state", "updated_at");
CREATE INDEX "skips_user_id_created_at_idx" ON "skips" ("user_id", "created_at" DESC);

CREATE TABLE "ratings" (
  "user_id" TEXT NOT NULL,
  "type" TEXT NOT NULL CHECK ("type" IN ('run', 'walk')),
  "rating" INTEGER NOT NULL,
  "tier" TEXT NOT NULL,
  "config_version" INTEGER NOT NULL DEFAULT 1,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "ratings_pkey" PRIMARY KEY ("user_id", "type")
);

CREATE INDEX "ratings_leaderboard" ON "ratings" ("type", "rating" DESC, "user_id" ASC);

CREATE TABLE "rating_events" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "type" TEXT NOT NULL CHECK ("type" IN ('run', 'walk')),
  "source" TEXT NOT NULL CHECK ("source" IN ('activity', 'race')),
  "ref_id" TEXT NOT NULL,
  "delta" INTEGER NOT NULL,
  "rating_before" INTEGER NOT NULL,
  "rating_after" INTEGER NOT NULL,
  "config_version" INTEGER NOT NULL CHECK ("config_version" >= 1),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "rating_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "rating_events_user_id_type_source_ref_id_key" ON "rating_events" ("user_id", "type", "source", "ref_id");

CREATE TABLE "user_badges" (
  "user_id" TEXT NOT NULL,
  "badge_id" TEXT NOT NULL,
  "earned_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "featured" BOOLEAN NOT NULL DEFAULT false,
  "config_version" INTEGER NOT NULL DEFAULT 1,

  CONSTRAINT "user_badges_pkey" PRIMARY KEY ("user_id", "badge_id")
);

CREATE INDEX "user_badges_user_id_featured_idx" ON "user_badges" ("user_id", "featured");

CREATE TABLE "user_stats" (
  "user_id" TEXT NOT NULL,
  "total_km" DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK ("total_km" >= 0),
  "runs" INTEGER NOT NULL DEFAULT 0 CHECK ("runs" >= 0),
  "walks" INTEGER NOT NULL DEFAULT 0 CHECK ("walks" >= 0),
  "longest_run_m" DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK ("longest_run_m" >= 0),
  "best_km_s" INTEGER CHECK ("best_km_s" IS NULL OR "best_km_s" >= 0),
  "races_finished" INTEGER NOT NULL DEFAULT 0 CHECK ("races_finished" >= 0),
  "race_wins" INTEGER NOT NULL DEFAULT 0 CHECK ("race_wins" >= 0),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "user_stats_pkey" PRIMARY KEY ("user_id")
);

CREATE TABLE "streaks" (
  "user_id" TEXT NOT NULL,
  "current_days" INTEGER NOT NULL DEFAULT 0 CHECK ("current_days" >= 0),
  "longest_days" INTEGER NOT NULL DEFAULT 0 CHECK ("longest_days" >= 0),
  "last_active_date" TEXT,
  "freezes_available" INTEGER NOT NULL DEFAULT 0 CHECK ("freezes_available" >= 0),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "streaks_pkey" PRIMARY KEY ("user_id")
);

CREATE TABLE "streak_freeze_days" (
  "user_id" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "streak_freeze_days_pkey" PRIMARY KEY ("user_id", "day")
);

CREATE TABLE "premium_cache" (
  "user_id" TEXT NOT NULL,
  "premium" BOOLEAN NOT NULL DEFAULT false,
  "premium_until" TIMESTAMPTZ(6),
  "occurred_at" TIMESTAMPTZ(6) NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "premium_cache_pkey" PRIMARY KEY ("user_id")
);

CREATE TABLE "levels_block_cache" (
  "user_id" TEXT NOT NULL,
  "blocked" BOOLEAN NOT NULL DEFAULT false,
  "blocked_until" TIMESTAMPTZ(6),
  "occurred_at" TIMESTAMPTZ(6) NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "levels_block_cache_pkey" PRIMARY KEY ("user_id")
);

CREATE TABLE "config_snapshots" (
  "version" INTEGER NOT NULL,
  "snapshot" JSONB NOT NULL,
  "effective_at" TIMESTAMPTZ(6),
  "fetched_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "config_snapshots_pkey" PRIMARY KEY ("version")
);

CREATE TABLE "outbox" (
  "id" TEXT NOT NULL,
  "topic" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "published_at" TIMESTAMPTZ(6),

  CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "outbox_unpublished" ON "outbox" ("created_at") WHERE "published_at" IS NULL;

CREATE TABLE "processed_events" (
  "event_id" TEXT NOT NULL,
  "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);
