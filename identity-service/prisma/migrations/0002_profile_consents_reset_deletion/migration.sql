-- Migration: 0002_profile_consents_reset_deletion
-- Adds profile attributes, user consents, grace-period deletion timestamp, and password reset tokens.

ALTER TABLE users
  ADD COLUMN height_cm               double precision,
  ADD COLUMN height_unit             text CHECK (height_unit IS NULL OR height_unit IN ('cm', 'ft')),
  ADD COLUMN birth_year              integer,
  ADD COLUMN terms_accepted_at       timestamptz,
  ADD COLUMN consent_gps_processing  boolean NOT NULL DEFAULT false,
  ADD COLUMN consent_area_ranks      boolean NOT NULL DEFAULT false,
  ADD COLUMN consent_marketing       boolean NOT NULL DEFAULT false,
  ADD COLUMN deletion_scheduled_for  timestamptz;

CREATE INDEX idx_users_deletion_scheduled
  ON users(deletion_scheduled_for)
  WHERE deletion_scheduled_for IS NOT NULL;

CREATE TABLE password_reset_tokens (
  id         text        PRIMARY KEY,
  user_id    text        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text        NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_password_reset_tokens_user_id ON password_reset_tokens(user_id);
CREATE INDEX idx_password_reset_tokens_expires_at ON password_reset_tokens(expires_at);
