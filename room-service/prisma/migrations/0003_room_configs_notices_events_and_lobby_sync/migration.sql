-- Migration 0003: Admin-managed room_configs, notice acceptances, idempotency keys,
-- versioned realtime room_events, and lobby presence/idle close tracking.

ALTER TABLE "rooms"
  ADD COLUMN IF NOT EXISTS "title" TEXT,
  ADD COLUMN IF NOT EXISTS "notice_version" TEXT,
  ADD COLUMN IF NOT EXISTS "event_version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "last_activity_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "closed_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "closed_reason" TEXT;

CREATE INDEX IF NOT EXISTS "rooms_status_last_activity" ON "rooms" ("status", "last_activity_at");

ALTER TABLE "members"
  ADD COLUMN IF NOT EXISTS "connected" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "disconnected_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "notice_version" TEXT,
  ADD COLUMN IF NOT EXISTS "notice_accepted_at" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "members_room_active_idx" ON "members" ("room_id", "left_at", "removed");

CREATE TABLE IF NOT EXISTS "room_configs" (
  "key" TEXT NOT NULL,
  "config" JSONB NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "updated_by" TEXT,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "room_configs_pkey" PRIMARY KEY ("key")
);

CREATE TABLE IF NOT EXISTS "room_notice_acceptances" (
  "id" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "accepted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "room_notice_acceptances_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "room_notice_acceptances_subject_version_key"
  ON "room_notice_acceptances" ("subject_id", "version");
CREATE INDEX IF NOT EXISTS "room_notice_acceptances_subject_idx"
  ON "room_notice_acceptances" ("subject_id");

CREATE TABLE IF NOT EXISTS "room_events" (
  "id" TEXT NOT NULL,
  "room_id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "type" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "room_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "room_events_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX IF NOT EXISTS "room_events_room_version_key"
  ON "room_events" ("room_id", "version");
CREATE INDEX IF NOT EXISTS "room_events_room_version_idx"
  ON "room_events" ("room_id", "version");

CREATE TABLE IF NOT EXISTS "room_idempotency_keys" (
  "scope" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "request_hash" TEXT NOT NULL,
  "room_id" TEXT NOT NULL,
  "response_json" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "room_idempotency_keys_pkey" PRIMARY KEY ("scope", "subject_id", "idempotency_key")
);

CREATE INDEX IF NOT EXISTS "room_idempotency_keys_room_idx"
  ON "room_idempotency_keys" ("room_id");

INSERT INTO "room_configs" ("key", "config", "version", "updated_by", "updated_at")
VALUES (
  'default',
  '{
    "slots": { "min": 2, "max": 20, "default": 6 },
    "race_types": [
      {
        "type": "distance",
        "unit": "km",
        "presets": [1, 3, 5, 10],
        "custom": { "min": 1, "max": 100, "step": 1, "default": 7 },
        "default_target": 5
      },
      {
        "type": "timed",
        "unit": "min",
        "presets": [10, 20, 30, 60],
        "custom": { "min": 5, "max": 240, "step": 5, "default": 45 },
        "default_target": 20
      }
    ],
    "runner_name": { "min": 1, "max": 24 },
    "code_length": 8,
    "notice": {
      "version": "v1",
      "title": "Fair-Play Notice v1",
      "body": "Live rooms share your real-time progress with other participants. Guest participants restrict the room to results-only mode."
    },
    "live_mode_text": "Live positions update in real time for all signed-in runners in your room.",
    "results_only_mode_text": "A guest runner is in this room, so live positions are disabled and final results only will be shown.",
    "require_full_to_start": true,
    "countdown_seconds": 5,
    "presence_timeout_s": 30,
    "lobby_idle_timeout_s": 1800,
    "finished_retention_days": 30
  }'::jsonb,
  1,
  'seed_migration_0003',
  now()
)
ON CONFLICT ("key") DO NOTHING;
