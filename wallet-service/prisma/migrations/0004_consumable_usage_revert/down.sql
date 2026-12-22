-- Down migration for 0004_consumable_usage_revert

ALTER TABLE "consumable_usages"
  DROP COLUMN IF EXISTS "reverted_at";
