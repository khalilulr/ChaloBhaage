-- Migration: 0001_init
-- Creates all identity_db tables with constraints, indexes and citext support.

-- Enable citext for case-insensitive email storage
CREATE EXTENSION IF NOT EXISTS citext;

-- ============================================================
-- users
-- ============================================================
CREATE TABLE users (
  id            text        PRIMARY KEY,
  email         citext      UNIQUE,
  email_verified boolean    NOT NULL DEFAULT false,
  display_name  text        NOT NULL,
  auth_provider text        NOT NULL CHECK (auth_provider IN ('google','apple','email')),
  provider_sub  text,
  password_hash text,
  premium       boolean     NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  CONSTRAINT uq_auth_provider_sub UNIQUE (auth_provider, provider_sub)
);

-- ============================================================
-- guests
-- ============================================================
CREATE TABLE guests (
  id          text        PRIMARY KEY,
  device_id   text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  merged_into text        REFERENCES users(id),
  status      text        NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active','merged','expired'))
);

CREATE INDEX idx_guests_device_id ON guests(device_id);

-- ============================================================
-- sessions
-- ============================================================
CREATE TABLE sessions (
  id           text        PRIMARY KEY,
  family_id    text        NOT NULL,
  subject_id   text        NOT NULL,
  subject_type text        NOT NULL CHECK (subject_type IN ('guest','user')),
  refresh_hash text        NOT NULL,
  device_id    text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz,
  revoked_at   timestamptz
);

CREATE INDEX idx_sessions_subject_id ON sessions(subject_id);
CREATE INDEX idx_sessions_family_id  ON sessions(family_id);

-- ============================================================
-- merge_requests
-- ============================================================
CREATE TABLE merge_requests (
  id               text        PRIMARY KEY,
  guest_id         text        NOT NULL,
  user_id          text        NOT NULL,
  pending_services text[]      NOT NULL DEFAULT '{activity,wallet,progression,verification}',
  state            text        NOT NULL DEFAULT 'pending'
                               CHECK (state IN ('pending','complete')),
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- idempotency_keys
-- ============================================================
CREATE TABLE idempotency_keys (
  key         text        NOT NULL,
  scope       text        NOT NULL,
  request_hash text       NOT NULL,
  response    jsonb       NOT NULL,
  status_code integer     NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key, scope)
);

-- ============================================================
-- outbox
-- ============================================================
CREATE TABLE outbox (
  id           text        PRIMARY KEY,
  topic        text        NOT NULL,
  payload      jsonb       NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

-- Index to allow the relay to efficiently query unpublished rows
CREATE INDEX idx_outbox_unpublished ON outbox(created_at) WHERE published_at IS NULL;

-- ============================================================
-- processed_events (idempotency for consumed events)
-- ============================================================
CREATE TABLE processed_events (
  event_id     text        PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);
