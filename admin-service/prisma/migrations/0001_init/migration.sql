-- Migration: 0001_init
-- Creates admin-service tables: admins, admin_sessions, admin_audit, outbox, processed_events.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE "AdminRole" AS ENUM ('reviewer', 'support', 'config_admin', 'super_admin');

CREATE TABLE "admins" (
  "id" TEXT NOT NULL,
  "email" CITEXT NOT NULL,
  "password_hash" TEXT NOT NULL,
  "role" "AdminRole" NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "last_login_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "admins_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "admins_email_key" ON "admins"("email");

CREATE TABLE "admin_sessions" (
  "id" TEXT NOT NULL,
  "admin_id" TEXT NOT NULL,
  "refresh_hash" TEXT NOT NULL,
  "family_id" TEXT NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "used_at" TIMESTAMPTZ(6),
  "revoked_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "admin_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "idx_admin_sessions_admin_id" ON "admin_sessions"("admin_id");
CREATE INDEX "idx_admin_sessions_family_id" ON "admin_sessions"("family_id");
CREATE INDEX "idx_admin_sessions_refresh_hash" ON "admin_sessions"("refresh_hash");

ALTER TABLE "admin_sessions"
  ADD CONSTRAINT "admin_sessions_admin_id_fkey"
  FOREIGN KEY ("admin_id") REFERENCES "admins"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "admin_audit" (
  "id" TEXT NOT NULL,
  "admin_id" TEXT,
  "role" TEXT,
  "method" TEXT NOT NULL,
  "route" TEXT NOT NULL,
  "target" TEXT,
  "request_summary" JSONB NOT NULL,
  "status" INTEGER NOT NULL,
  "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "admin_audit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "idx_admin_audit_admin_at" ON "admin_audit"("admin_id", "at");
CREATE INDEX "idx_admin_audit_target_at" ON "admin_audit"("target", "at");
CREATE INDEX "idx_admin_audit_at" ON "admin_audit"("at");

CREATE TABLE "outbox" (
  "id" TEXT NOT NULL,
  "event_type" VARCHAR(100) NOT NULL,
  "routing_key" VARCHAR(200) NOT NULL,
  "payload" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "published_at" TIMESTAMPTZ(6),
  "error" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,

  CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "idx_outbox_published_created" ON "outbox"("published_at", "created_at");

CREATE TABLE "processed_events" (
  "event_id" TEXT NOT NULL,
  "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);
