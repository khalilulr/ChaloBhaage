-- Migration 0004: Add reverted_at to consumable_usages for compensating rollback audit trail

ALTER TABLE "consumable_usages"
  ADD COLUMN IF NOT EXISTS "reverted_at" TIMESTAMPTZ(6);
