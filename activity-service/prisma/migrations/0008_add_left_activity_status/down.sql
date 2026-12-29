-- Down migration for 0008_add_left_activity_status
DROP INDEX IF EXISTS "activities_pending";
DROP INDEX IF EXISTS "activities_owner_verified";
ALTER TABLE "activities" ALTER COLUMN "status" DROP DEFAULT;

ALTER TYPE "ActivityStatus" RENAME TO "ActivityStatus_old";
CREATE TYPE "ActivityStatus" AS ENUM ('pending', 'verified', 'needs_review', 'rejected');

ALTER TABLE "activities"
  ALTER COLUMN "status" TYPE "ActivityStatus" USING (
    CASE WHEN "status"::text = 'left' THEN 'rejected'::"ActivityStatus" ELSE "status"::text::"ActivityStatus" END
  );

ALTER TABLE "activities" ALTER COLUMN "status" SET DEFAULT 'pending'::"ActivityStatus";
DROP TYPE "ActivityStatus_old";

CREATE INDEX "activities_pending"
  ON "activities" ("created_at")
  WHERE "status" = 'pending';

CREATE INDEX "activities_owner_verified"
  ON "activities" ("owner_id", "activity_type")
  WHERE "status" = 'verified' AND "deleted_at" IS NULL;
