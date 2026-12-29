-- Migration: 0003_profile_consents_reset_deletion
-- Adds profile attributes, user consents, grace-period deletion timestamp, and password reset tokens.
-- Safe after 0002_avatar_url_and_consents (uses IF NOT EXISTS for shared consent_area_ranks column).

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS height_cm               double precision,
  ADD COLUMN IF NOT EXISTS height_unit             text CHECK (height_unit IS NULL OR height_unit IN ('cm', 'ft')),
  ADD COLUMN IF NOT EXISTS birth_year              integer,
  ADD COLUMN IF NOT EXISTS terms_accepted_at       timestamptz,
  ADD COLUMN IF NOT EXISTS consent_gps_processing  boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS consent_area_ranks      boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS consent_marketing       boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deletion_scheduled_for  timestamptz;

CREATE INDEX IF NOT EXISTS idx_users_deletion_scheduled
  ON users(deletion_scheduled_for)
  WHERE deletion_scheduled_for IS NOT NULL;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id         text        PRIMARY KEY,
  user_id    text        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text        NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id ON password_reset_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires_at ON password_reset_tokens(expires_at);
