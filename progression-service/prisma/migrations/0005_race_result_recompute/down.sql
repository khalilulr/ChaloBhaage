-- Down migration for 0005_race_result_recompute

DROP INDEX IF EXISTS "race_activity_states_room_user_idx";
DROP TABLE IF EXISTS "race_activity_states";

DROP INDEX IF EXISTS "race_participations_activity_id_idx";
DROP TABLE IF EXISTS "race_participations";
