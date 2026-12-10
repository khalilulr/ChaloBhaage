-- ChaloBhaage config-service initial schema (config_db)
-- Versioned config snapshots, section drafts, audit log, outbox, and processed events

CREATE TABLE "config_versions" (
  "version" INTEGER NOT NULL CHECK ("version" >= 1),
  "published_by" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  "effective_at" TIMESTAMPTZ(6) NOT NULL,
  "announced_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "config_versions_pkey" PRIMARY KEY ("version")
);

CREATE INDEX "config_versions_effective_idx"
  ON "config_versions" ("effective_at" DESC, "version" DESC);

CREATE INDEX "config_versions_unannounced_due"
  ON "config_versions" ("effective_at" ASC, "version" ASC)
  WHERE "announced_at" IS NULL;

CREATE TABLE "config_drafts" (
  "section" TEXT NOT NULL CHECK ("section" IN ('levels', 'settings', 'rank_tiers', 'badges', 'shop_items')),
  "body" JSONB NOT NULL,
  "updated_by" TEXT NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "config_drafts_pkey" PRIMARY KEY ("section")
);

CREATE TABLE "audit_log" (
  "id" TEXT NOT NULL,
  "actor_id" TEXT NOT NULL,
  "actor_role" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "target" TEXT NOT NULL,
  "before" JSONB,
  "after" JSONB,
  "at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "audit_log_at_idx" ON "audit_log" ("at" DESC, "id" DESC);

CREATE TABLE "outbox" (
  "id" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "routing_key" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "error" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "published_at" TIMESTAMPTZ(6),

  CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "outbox_unpublished"
  ON "outbox" ("created_at" ASC, "id" ASC)
  WHERE "published_at" IS NULL;

CREATE TABLE "processed_events" (
  "event_id" TEXT NOT NULL,
  "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);
