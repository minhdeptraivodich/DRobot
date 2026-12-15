PRAGMA foreign_keys=OFF;

CREATE TABLE "new_SensorReading" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "deviceId" TEXT NOT NULL,
    "temperature" REAL NOT NULL,
    "humidity" REAL NOT NULL,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receivedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL DEFAULT 'device'
);

INSERT INTO "new_SensorReading" ("id", "deviceId", "temperature", "humidity", "timestamp", "receivedAt", "source")
SELECT "id", "deviceId", "temperature", "humidity", "timestamp", "timestamp", "source" FROM "SensorReading";

DROP TABLE "SensorReading";
ALTER TABLE "new_SensorReading" RENAME TO "SensorReading";
CREATE INDEX "SensorReading_deviceId_timestamp_idx" ON "SensorReading"("deviceId", "timestamp");
CREATE INDEX "SensorReading_deviceId_receivedAt_idx" ON "SensorReading"("deviceId", "receivedAt");
CREATE INDEX "SensorReading_timestamp_idx" ON "SensorReading"("timestamp");

PRAGMA foreign_keys=ON;
