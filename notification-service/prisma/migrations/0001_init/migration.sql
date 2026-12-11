-- ChaloBhaage notification-service initial schema (notification_db)

CREATE TABLE "device_tokens" (
  "id" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "platform" TEXT NOT NULL CHECK ("platform" IN ('android', 'ios', 'web')),
  "token" TEXT NOT NULL,
  "disabled_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "device_tokens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "device_tokens_token_key" ON "device_tokens" ("token");
CREATE INDEX "device_tokens_subject_id_idx" ON "device_tokens" ("subject_id");

CREATE TABLE "notification_prefs" (
  "subject_id" TEXT NOT NULL,
  "push_enabled" BOOLEAN NOT NULL DEFAULT true,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "notification_prefs_pkey" PRIMARY KEY ("subject_id")
);

CREATE TABLE "notifications" (
  "id" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "event_id" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'queued' CHECK ("state" IN ('queued', 'sent', 'failed', 'skipped')),
  "attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("attempts" >= 0),
  "last_error" TEXT,
  "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "sent_at" TIMESTAMPTZ(6),

  CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "notifications_subject_id_kind_event_id_key" ON "notifications" ("subject_id", "kind", "event_id");
CREATE INDEX "notifications_state_next_attempt_at_created_at_idx" ON "notifications" ("state", "next_attempt_at", "created_at");
CREATE INDEX "notifications_subject_id_idx" ON "notifications" ("subject_id");

CREATE TABLE "outbox" (
  "id" TEXT NOT NULL,
  "topic" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "published_at" TIMESTAMPTZ(6),

  CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "outbox_unpublished" ON "outbox" ("created_at") WHERE "published_at" IS NULL;

CREATE TABLE "processed_events" (
  "event_id" TEXT NOT NULL,
  "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);
