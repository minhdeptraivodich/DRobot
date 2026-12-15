-- Nullable metadata only. Preserve all existing sensor, encoder and pose history.
ALTER TABLE "RobotSensorSnapshot" ADD COLUMN "bootId" TEXT;
ALTER TABLE "RobotSensorSnapshot" ADD COLUMN "encoderEpoch" REAL;
ALTER TABLE "RobotSensorSnapshot" ADD COLUMN "controlProtocol" INTEGER;
ALTER TABLE "RobotSensorSnapshot" ADD COLUMN "controlSeq" REAL;
