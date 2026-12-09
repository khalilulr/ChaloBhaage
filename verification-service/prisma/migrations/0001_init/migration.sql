-- ChaloBhaage verification-service initial schema (PostgreSQL 16)
-- Exact schema from Section 5 including partial indexes and CHECK constraints.

CREATE TABLE assessments (
  id text PRIMARY KEY,
  activity_id text NOT NULL UNIQUE,
  owner_id text NOT NULL,
  owner_type text NOT NULL CHECK (owner_type IN ('guest','user')),
  activity_type text NOT NULL CHECK (activity_type IN ('run','walk','treadmill')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  distance_m integer NOT NULL,
  duration_s integer NOT NULL,
  avg_pace_s_per_km integer,
  room_id text,
  risk_score numeric(5,2) NOT NULL,
  risk_level text NOT NULL CHECK (risk_level IN ('low','medium','high')),
  signals jsonb NOT NULL,
  analysis jsonb NOT NULL,
  track_fingerprint text,
  config_version integer NOT NULL,
  model_version text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('verified','flagged')),
  review_state text NOT NULL DEFAULT 'none' CHECK (review_state IN ('none','open','decided')),
  final_outcome text CHECK (final_outcome IN ('cleared','confirmed_suspicious')),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX assessments_owner_started ON assessments (owner_id, started_at DESC);
CREATE INDEX assessments_open_reviews ON assessments (created_at) WHERE review_state = 'open';
CREATE INDEX assessments_fingerprint ON assessments (track_fingerprint) WHERE track_fingerprint IS NOT NULL;
CREATE INDEX assessments_owner_time_range ON assessments (owner_id, started_at, ended_at);

CREATE TABLE reviews (
  id text PRIMARY KEY,
  assessment_id text NOT NULL REFERENCES assessments(id),
  reviewer_id text,
  outcome text NOT NULL CHECK (outcome IN ('cleared','confirmed_suspicious','need_info')),
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE appeals (
  id text PRIMARY KEY,
  activity_id text NOT NULL UNIQUE,
  assessment_id text NOT NULL REFERENCES assessments(id),
  user_id text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','upheld','overturned')),
  decided_by text,
  decision_note text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX appeals_user ON appeals (user_id);
CREATE INDEX appeals_open ON appeals (created_at) WHERE status = 'open';

CREATE TABLE suspicion_counters (
  user_id text PRIMARY KEY,
  confirmed_count integer NOT NULL DEFAULT 0 CHECK (confirmed_count >= 0),
  last_confirmed_at timestamptz,
  blocked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ADDITION: audit log of block state changes
CREATE TABLE levels_block_events (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  blocked boolean NOT NULL,
  blocked_until timestamptz,
  reason text NOT NULL CHECK (reason IN ('limit_reached','expired','appeal_overturned','manual_unblock','review_cleared')),
  actor_id text,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_baselines (
  user_id text,
  type text CHECK (type IN ('run','walk','treadmill')),
  runs_count integer NOT NULL DEFAULT 0,
  avg_pace_s_per_km integer,
  best_5k_s integer,
  weekly_km numeric(6,2),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, type)
);

CREATE TABLE outbox (
  id text PRIMARY KEY,
  topic text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

CREATE INDEX outbox_unpublished ON outbox (created_at) WHERE published_at IS NULL;

CREATE TABLE processed_events (
  event_id text PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);
