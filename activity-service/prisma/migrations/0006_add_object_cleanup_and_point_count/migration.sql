-- Add point_count to activities for O(1) internal summary reads
ALTER TABLE "activities"
  ADD COLUMN "point_count" INTEGER NOT NULL DEFAULT 0;

-- Failed S3/MinIO deletions queued for background reconciliation
CREATE TABLE "object_cleanup" (
  "id"         TEXT NOT NULL,
  "key"        TEXT NOT NULL,
  "attempts"   INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_error" TEXT,

  CONSTRAINT "object_cleanup_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "object_cleanup_created_at_idx" ON "object_cleanup"("created_at");
