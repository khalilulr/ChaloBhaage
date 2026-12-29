-- ADDITION: Add terminal 'left' status for partial activities saved when a runner leaves a live race early.
ALTER TYPE "ActivityStatus" ADD VALUE IF NOT EXISTS 'left';
