-- ChaloBhaage room-service initial schema (room_db)
-- Tables: rooms, members, results, outbox, processed_events

CREATE TABLE "rooms" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "host_member_id" TEXT,
  "mode" TEXT NOT NULL CHECK ("mode" IN ('timed', 'distance')),
  "target_value" INTEGER NOT NULL CHECK ("target_value" >= 1),
  "slots" INTEGER NOT NULL CHECK ("slots" >= 2 AND "slots" <= 20),
  "status" TEXT NOT NULL DEFAULT 'lobby' CHECK ("status" IN ('lobby', 'countdown', 'live', 'finished', 'cancelled')),
  "live_mode" TEXT CHECK ("live_mode" IS NULL OR "live_mode" IN ('live', 'results_only')),
  "go_at" TIMESTAMPTZ(6),
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "finished_at" TIMESTAMPTZ(6),

  CONSTRAINT "rooms_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "rooms_code_key" ON "rooms" ("code");
CREATE INDEX "rooms_status_created" ON "rooms" ("status", "created_at");

CREATE TABLE "members" (
  "id" TEXT NOT NULL,
  "room_id" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "subject_type" TEXT NOT NULL CHECK ("subject_type" IN ('guest', 'user')),
  "name" TEXT NOT NULL CHECK (char_length("name") >= 1 AND char_length("name") <= 24),
  "color" TEXT NOT NULL,
  "premium" BOOLEAN NOT NULL DEFAULT false,
  "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "left_at" TIMESTAMPTZ(6),
  "removed" BOOLEAN NOT NULL DEFAULT false,

  CONSTRAINT "members_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "members_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE INDEX "members_room_id_idx" ON "members" ("room_id");
CREATE INDEX "members_subject_id_idx" ON "members" ("subject_id");
CREATE UNIQUE INDEX "members_room_id_name_ci_active_idx"
  ON "members" ("room_id", LOWER("name"))
  WHERE "left_at" IS NULL AND "removed" = false;
CREATE UNIQUE INDEX "members_room_id_subject_active_idx"
  ON "members" ("room_id", "subject_id")
  WHERE "left_at" IS NULL AND "removed" = false;

CREATE TABLE "results" (
  "room_id" TEXT NOT NULL,
  "member_id" TEXT NOT NULL,
  "distance_m" DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK ("distance_m" >= 0),
  "finish_s" INTEGER CHECK ("finish_s" IS NULL OR "finish_s" >= 0),
  "rank" INTEGER CHECK ("rank" IS NULL OR "rank" >= 1),
  "tied" BOOLEAN NOT NULL DEFAULT false,
  "activity_id" TEXT,
  "left_early" BOOLEAN NOT NULL DEFAULT false,

  CONSTRAINT "results_pkey" PRIMARY KEY ("room_id", "member_id"),
  CONSTRAINT "results_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "results_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "members"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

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
