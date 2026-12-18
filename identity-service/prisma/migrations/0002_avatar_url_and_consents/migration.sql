-- Add nullable avatar_url and consent_area_ranks to users
ALTER TABLE "users"
  ADD COLUMN "avatar_url" TEXT,
  ADD COLUMN "consent_area_ranks" BOOLEAN NOT NULL DEFAULT false;
