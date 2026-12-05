-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 0003 – drop redundant full-table indexes that competed with partial indexes
-- Removing activities_status_idx and activities_created_at_idx ensures Postgres uses
-- the smaller partial indexes (activities_pending, activities_track_retention)
-- without an extra Sort step or full-table index write amplification.
-- ─────────────────────────────────────────────────────────────────────────────

DROP INDEX IF EXISTS "activities_status_idx";
DROP INDEX IF EXISTS "activities_created_at_idx";
