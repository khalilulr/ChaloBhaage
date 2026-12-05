-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 0005 – store owner_type (guest | user) from JWT sub_type on activities
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TYPE "OwnerType" AS ENUM ('guest', 'user');

ALTER TABLE "activities"
  ADD COLUMN "owner_type" "OwnerType" NOT NULL DEFAULT 'user';
