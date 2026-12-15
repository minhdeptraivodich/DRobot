-- Add optional PI motor telemetry without changing any saved samples/sessions.
ALTER TABLE "RobotSensorSnapshot" ADD COLUMN "pwmLeft" INTEGER;
ALTER TABLE "RobotSensorSnapshot" ADD COLUMN "pwmRight" INTEGER;
ALTER TABLE "RobotSensorSnapshot" ADD COLUMN "balanceTrim" REAL;
ALTER TABLE "RobotSensorSnapshot" ADD COLUMN "balanceEnabled" BOOLEAN;
