-- Additive: do not modify/delete existing environmental, encoder, pose or auth data.
CREATE TABLE "RobotHttpSource" (
  "deviceId" TEXT NOT NULL PRIMARY KEY, "host" TEXT NOT NULL,
  "port" INTEGER NOT NULL DEFAULT 80, "intervalMs" INTEGER NOT NULL DEFAULT 500,
  "enabled" BOOLEAN NOT NULL DEFAULT true, "gasThreshold" INTEGER NOT NULL DEFAULT 1600,
  "gasActive" BOOLEAN NOT NULL DEFAULT false, "gasHighSamples" INTEGER NOT NULL DEFAULT 0,
  "lastReadingAt" DATETIME, "lastTelemetryAt" DATETIME, "lastError" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "RobotHttpSource_host_port_key" ON "RobotHttpSource"("host", "port");
CREATE TABLE "RobotSensorSnapshot" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "deviceId" TEXT NOT NULL,
  "receivedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "dhtOk" BOOLEAN NOT NULL, "temperature" REAL, "humidity" REAL,
  "mq2Sampled" BOOLEAN NOT NULL, "mq2Raw" INTEGER, "mq2AdcVoltage" REAL, "mq2AoVoltage" REAL,
  "gasThreshold" INTEGER NOT NULL, "gasActive" BOOLEAN NOT NULL, "gasHighSamples" INTEGER NOT NULL,
  "batteryEnabled" BOOLEAN NOT NULL, "batteryValid" BOOLEAN NOT NULL,
  "batteryVoltage" REAL, "batteryPercent" REAL,
  "encoderLeft" REAL NOT NULL, "encoderRight" REAL NOT NULL,
  "deltaLeft" REAL NOT NULL, "deltaRight" REAL NOT NULL, "sampleState" TEXT NOT NULL,
  "direction" TEXT, "pwm" INTEGER, "wifiRssi" INTEGER, "uptimeMs" REAL NOT NULL,
  CONSTRAINT "RobotSensorSnapshot_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "RobotHttpSource"("deviceId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "RobotSensorSnapshot_deviceId_id_idx" ON "RobotSensorSnapshot"("deviceId", "id");
CREATE INDEX "RobotSensorSnapshot_receivedAt_idx" ON "RobotSensorSnapshot"("receivedAt");
