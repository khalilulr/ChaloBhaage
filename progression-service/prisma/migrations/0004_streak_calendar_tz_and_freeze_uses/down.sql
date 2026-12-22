-- Down migration for 0004_streak_calendar_tz_and_freeze_uses

DROP TABLE IF EXISTS "activity_day_sources";
DROP TABLE IF EXISTS "streak_freeze_uses";

ALTER TABLE "streaks"
  DROP COLUMN IF EXISTS "last_closed_local_date",
  DROP COLUMN IF EXISTS "timezone";
