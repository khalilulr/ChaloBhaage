-- Migration: 0003_add_avatar_url
-- Adds nullable avatar_url column to users (preserving existing 0002 consent_area_ranks column).

ALTER TABLE "users"
  ADD COLUMN "avatar_url" TEXT;
