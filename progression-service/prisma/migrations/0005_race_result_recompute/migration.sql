-- Migration 0005: Race participation snapshots & activity state links for post-finish Elo/win reversal & restore

CREATE TABLE IF NOT EXISTS "race_participations" (
  "room_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "member_id" TEXT NOT NULL,
  "activity_id" TEXT,
  "mode" TEXT NOT NULL,
  "rank" INTEGER NOT NULL,
  "tied" BOOLEAN NOT NULL DEFAULT false,
  "pre_rating" INTEGER NOT NULL,
  "applied_delta" INTEGER NOT NULL DEFAULT 0,
  "applied_finished" BOOLEAN NOT NULL DEFAULT false,
  "applied_win" BOOLEAN NOT NULL DEFAULT false,
  "status" TEXT NOT NULL DEFAULT 'valid',
  "last_event_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "race_participations_pkey" PRIMARY KEY ("room_id", "user_id"),
  CONSTRAINT "race_participations_status_check" CHECK ("status" IN ('valid', 'disqualified'))
);

CREATE INDEX IF NOT EXISTS "race_participations_activity_id_idx"
  ON "race_participations" ("activity_id")
  WHERE "activity_id" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "race_activity_states" (
  "activity_id" TEXT NOT NULL,
  "room_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "last_event_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "race_activity_states_pkey" PRIMARY KEY ("activity_id"),
  CONSTRAINT "race_activity_states_status_check" CHECK ("status" IN ('verified', 'rejected', 'deleted'))
);

CREATE INDEX IF NOT EXISTS "race_activity_states_room_user_idx"
  ON "race_activity_states" ("room_id", "user_id");
