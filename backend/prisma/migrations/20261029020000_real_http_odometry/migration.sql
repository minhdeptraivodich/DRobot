-- Explicit opt-in for real HTTP encoder tracking; preserve all prior history/configuration.
ALTER TABLE "RobotHttpSource" ADD COLUMN "odometryEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "RobotHttpSource" ADD COLUMN "odometryStreamId" TEXT;
ALTER TABLE "RobotHttpSource" ADD COLUMN "odometryLastError" TEXT;
