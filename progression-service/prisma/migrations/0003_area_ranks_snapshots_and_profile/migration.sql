-- Add area ranks, snapshots, scope config, ranking index table, and 10k personal best tracking

ALTER TABLE "ratings"
  ADD COLUMN "achieved_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();

ALTER TABLE "user_stats"
  ADD COLUMN "best_km_activity_id" TEXT,
  ADD COLUMN "best_10k_s" INTEGER,
  ADD COLUMN "best_10k_achieved_at" TIMESTAMPTZ(6),
  ADD COLUMN "best_10k_activity_id" TEXT,
  ADD COLUMN "best_10k_walk_s" INTEGER,
  ADD COLUMN "best_10k_walk_achieved_at" TIMESTAMPTZ(6);

CREATE TABLE "user_area" (
  "user_id" TEXT NOT NULL,
  "consent_enabled" BOOLEAN NOT NULL DEFAULT false,
  "city" TEXT,
  "state" TEXT,
  "country" TEXT,
  "display_name" TEXT,
  "avatar_url" TEXT,
  "area_updated_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "user_area_pkey" PRIMARY KEY ("user_id")
);

CREATE INDEX "idx_user_area_consent_geo" ON "user_area"("consent_enabled", "country", "state", "city");

CREATE TABLE "area_scopes" (
  "scope" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "display_order" INTEGER NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "area_scopes_pkey" PRIMARY KEY ("scope")
);

CREATE INDEX "idx_area_scopes_enabled_order" ON "area_scopes"("enabled", "display_order");

INSERT INTO "area_scopes" ("scope", "label", "display_order", "enabled") VALUES
  ('city', 'City', 1, true),
  ('state', 'State', 2, true),
  ('country', 'Country', 3, true),
  ('distance_10k', '10K Distance', 4, true)
ON CONFLICT ("scope") DO NOTHING;

CREATE TABLE "leaderboard_rankings" (
  "mode" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "scope_key" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "elo" INTEGER NOT NULL,
  "sort_score" INTEGER NOT NULL,
  "metric_value" INTEGER,
  "tier" TEXT NOT NULL,
  "achieved_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "leaderboard_rankings_pkey" PRIMARY KEY ("mode", "scope", "scope_key", "user_id")
);

CREATE INDEX "idx_leaderboard_rankings_mode_scope_key_elo"
  ON "leaderboard_rankings"("mode", "scope", "scope_key", "elo" DESC, "achieved_at" ASC, "user_id" ASC);

CREATE INDEX "idx_leaderboard_rankings_mode_scope_key_sort"
  ON "leaderboard_rankings"("mode", "scope", "scope_key", "sort_score" DESC, "achieved_at" ASC, "user_id" ASC);

CREATE INDEX "idx_leaderboard_rankings_user"
  ON "leaderboard_rankings"("user_id");

CREATE TABLE "area_rank_snapshots" (
  "user_id" TEXT NOT NULL,
  "mode" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "scope_key" TEXT NOT NULL,
  "rank" INTEGER NOT NULL,
  "total" INTEGER NOT NULL,
  "snapshot_date" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "area_rank_snapshots_pkey" PRIMARY KEY ("user_id", "mode", "scope", "scope_key", "snapshot_date")
);

CREATE INDEX "idx_area_rank_snapshots_lookup"
  ON "area_rank_snapshots"("user_id", "mode", "scope", "scope_key", "snapshot_date" DESC);
