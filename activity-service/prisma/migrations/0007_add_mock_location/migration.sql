-- ADDITION: Persist optional client mock_location flag (default false) for verification-service signals and GET /internal/activities/{id}.
ALTER TABLE "activities" ADD COLUMN "mock_location" BOOLEAN NOT NULL DEFAULT false;
