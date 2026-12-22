-- Down migration for 0003_room_configs_notices_events_and_lobby_sync

DROP TABLE IF EXISTS "room_idempotency_keys";
DROP TABLE IF EXISTS "room_events";
DROP TABLE IF EXISTS "room_notice_acceptances";
DROP TABLE IF EXISTS "room_configs";

DROP INDEX IF EXISTS "members_room_active_idx";
ALTER TABLE "members"
  DROP COLUMN IF EXISTS "notice_accepted_at",
  DROP COLUMN IF EXISTS "notice_version",
  DROP COLUMN IF EXISTS "disconnected_at",
  DROP COLUMN IF EXISTS "last_seen_at",
  DROP COLUMN IF EXISTS "connected";

DROP INDEX IF EXISTS "rooms_status_last_activity";
ALTER TABLE "rooms"
  DROP COLUMN IF EXISTS "closed_reason",
  DROP COLUMN IF EXISTS "closed_at",
  DROP COLUMN IF EXISTS "last_activity_at",
  DROP COLUMN IF EXISTS "event_version",
  DROP COLUMN IF EXISTS "notice_version",
  DROP COLUMN IF EXISTS "title";
