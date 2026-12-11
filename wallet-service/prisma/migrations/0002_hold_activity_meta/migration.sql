-- Add optional activity metadata to holds so appeal.resolved (which omits type/pace/owner_type)
-- can write the exact ledger reason and update pace_baselines on hold release.
ALTER TABLE "holds"
  ADD COLUMN "owner_type" TEXT NOT NULL DEFAULT 'user' CHECK ("owner_type" IN ('guest', 'user')),
  ADD COLUMN "activity_type" TEXT CHECK ("activity_type" IN ('run', 'walk', 'treadmill')),
  ADD COLUMN "avg_pace_s_per_km" NUMERIC(8, 2);
