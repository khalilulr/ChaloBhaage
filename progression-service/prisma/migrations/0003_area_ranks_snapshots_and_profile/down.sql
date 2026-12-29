-- Revert 0003_area_ranks_snapshots_and_profile

DROP TABLE IF EXISTS "area_rank_snapshots";
DROP TABLE IF EXISTS "leaderboard_rankings";
DROP TABLE IF EXISTS "area_scopes";
DROP TABLE IF EXISTS "user_area";

ALTER TABLE "user_stats"
  DROP COLUMN IF EXISTS "best_km_activity_id",
  DROP COLUMN IF EXISTS "best_10k_s",
  DROP COLUMN IF EXISTS "best_10k_achieved_at",
  DROP COLUMN IF EXISTS "best_10k_activity_id",
  DROP COLUMN IF EXISTS "best_10k_walk_s",
  DROP COLUMN IF EXISTS "best_10k_walk_achieved_at";

ALTER TABLE "ratings"
  DROP COLUMN IF EXISTS "achieved_at";
