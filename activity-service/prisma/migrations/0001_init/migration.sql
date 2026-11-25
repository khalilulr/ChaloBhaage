-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 0001 – initial schema for activity-service
-- PostgreSQL 16
-- ─────────────────────────────────────────────────────────────────────────────

-- Enums
CREATE TYPE "ActivityType"   AS ENUM ('run', 'walk', 'treadmill');
CREATE TYPE "ActivityStatus" AS ENUM ('pending', 'verified', 'needs_review', 'rejected');

-- ── activities ────────────────────────────────────────────────────────────────
CREATE TABLE "activities" (
  "id"                  TEXT            NOT NULL,
  "owner_id"            TEXT            NOT NULL,
  "client_run_id"       TEXT            NOT NULL,
  "activity_type"       "ActivityType"  NOT NULL,
  "status"              "ActivityStatus" NOT NULL DEFAULT 'pending',
  "started_at"          TIMESTAMPTZ     NOT NULL,
  "ended_at"            TIMESTAMPTZ     NOT NULL,
  "duration_s"          INTEGER         NOT NULL,
  "distance_m"          DOUBLE PRECISION,
  "reported_distance_m" DOUBLE PRECISION,
  "elevation_gain_m"    DOUBLE PRECISION,
  "avg_pace_s_per_km"   DOUBLE PRECISION,
  "polyline"            TEXT,
  "track_ref"           TEXT,
  "estimated_coins"     INTEGER         NOT NULL DEFAULT 0,
  "device_model"        VARCHAR(120),
  "app_version"         VARCHAR(40),
  "created_at"          TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
  "updated_at"          TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
  "deleted_at"          TIMESTAMPTZ,

  CONSTRAINT "activities_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "activities_client_run_id_key" UNIQUE ("client_run_id")
);

-- Standard index on status (Prisma expresses this)
CREATE INDEX "activities_status_idx" ON "activities" ("status");
CREATE INDEX "activities_created_at_idx" ON "activities" ("created_at");

-- Partial indexes – Prisma Migrate cannot express WHERE clauses, so raw SQL only:
-- Main list query: list a user's non-deleted activities newest-first
CREATE INDEX "activities_owner_started"
  ON "activities" ("owner_id", "started_at" DESC, "id" DESC)
  WHERE "deleted_at" IS NULL;

-- Reaper: find stuck-pending activities (created > N hours ago but still pending)
CREATE INDEX "activities_pending"
  ON "activities" ("created_at")
  WHERE "status" = 'pending';

-- Retention job: find activities with track files for cleanup
CREATE INDEX "activities_track_retention"
  ON "activities" ("created_at")
  WHERE "track_ref" IS NOT NULL;

-- ── splits ────────────────────────────────────────────────────────────────────
CREATE TABLE "splits" (
  "id"          SERIAL          NOT NULL,
  "activity_id" TEXT            NOT NULL,
  "km_index"    INTEGER         NOT NULL,
  "split_s"     INTEGER         NOT NULL,

  CONSTRAINT "splits_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "splits_activity_id_km_index_key" UNIQUE ("activity_id", "km_index"),
  CONSTRAINT "splits_activity_id_fkey" FOREIGN KEY ("activity_id")
    REFERENCES "activities" ("id") ON DELETE CASCADE
);

-- ── activity_outcomes ─────────────────────────────────────────────────────────
CREATE TABLE "activity_outcomes" (
  "id"          SERIAL      NOT NULL,
  "activity_id" TEXT        NOT NULL,
  "event_id"    TEXT        NOT NULL,
  "verified"    BOOLEAN     NOT NULL,
  "reason"      TEXT,
  "decided_at"  TIMESTAMPTZ NOT NULL,
  "created_at"  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT "activity_outcomes_pkey"         PRIMARY KEY ("id"),
  CONSTRAINT "activity_outcomes_activity_key" UNIQUE ("activity_id"),
  CONSTRAINT "activity_outcomes_event_key"    UNIQUE ("event_id"),
  CONSTRAINT "activity_outcomes_activity_fkey" FOREIGN KEY ("activity_id")
    REFERENCES "activities" ("id") ON DELETE CASCADE
);

-- ── idempotency_records ───────────────────────────────────────────────────────
CREATE TABLE "idempotency_records" (
  "key"           VARCHAR(128) NOT NULL,
  "status_code"   INTEGER      NOT NULL,
  "response_body" JSONB        NOT NULL,
  "created_at"    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  "expires_at"    TIMESTAMPTZ  NOT NULL,

  CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "idempotency_records_expires_at_idx" ON "idempotency_records" ("expires_at");

-- ── outbox ────────────────────────────────────────────────────────────────────
CREATE TABLE "outbox" (
  "id"           TEXT          NOT NULL,
  "event_type"   VARCHAR(100)  NOT NULL,
  "routing_key"  VARCHAR(200)  NOT NULL,
  "payload"      JSONB         NOT NULL,
  "created_at"   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  "published_at" TIMESTAMPTZ,
  "error"        TEXT,
  "attempts"     INTEGER       NOT NULL DEFAULT 0,

  CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "outbox_created_at_idx" ON "outbox" ("created_at");

-- Relay query: fetch only unpublished rows
CREATE INDEX "outbox_unpublished"
  ON "outbox" ("created_at")
  WHERE "published_at" IS NULL;

-- ── processed_events ──────────────────────────────────────────────────────────
CREATE TABLE "processed_events" (
  "event_id"     TEXT        NOT NULL,
  "processed_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);

-- ── updated_at trigger ────────────────────────────────────────────────────────
-- Keeps activities.updated_at current without relying on Prisma @updatedAt in raw SQL paths
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE TRIGGER "activities_updated_at"
  BEFORE UPDATE ON "activities"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
