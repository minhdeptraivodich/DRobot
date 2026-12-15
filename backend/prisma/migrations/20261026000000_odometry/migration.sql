-- Additive only: existing environmental readings and authentication sessions are untouched.
CREATE TABLE "RobotDevice" (
  "deviceId" TEXT NOT NULL PRIMARY KEY, "config" TEXT NOT NULL,
  "activeSessionId" TEXT, "activeStreamId" TEXT
);
CREATE TABLE "EncoderStream" (
  "id" TEXT NOT NULL PRIMARY KEY, "deviceId" TEXT NOT NULL,
  "externalId" TEXT NOT NULL, "source" TEXT NOT NULL,
  "lastSequence" REAL NOT NULL DEFAULT -1, "lastTimestamp" DATETIME, "retiredAt" DATETIME
);
CREATE UNIQUE INDEX "EncoderStream_deviceId_externalId_key" ON "EncoderStream"("deviceId", "externalId");
CREATE TABLE "RobotSession" (
  "id" TEXT NOT NULL PRIMARY KEY, "deviceId" TEXT NOT NULL, "source" TEXT NOT NULL,
  "config" TEXT NOT NULL, "reason" TEXT NOT NULL,
  "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "endedAt" DATETIME
);
CREATE INDEX "RobotSession_deviceId_startedAt_idx" ON "RobotSession"("deviceId", "startedAt");
CREATE TABLE "EncoderSample" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "deviceId" TEXT NOT NULL, "streamId" TEXT NOT NULL, "sessionId" TEXT NOT NULL,
  "sequence" REAL NOT NULL, "encoderLeft" REAL NOT NULL, "encoderRight" REAL NOT NULL,
  "timestamp" DATETIME NOT NULL, "receivedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EncoderSample_streamId_fkey" FOREIGN KEY ("streamId") REFERENCES "EncoderStream"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EncoderSample_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "RobotSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "EncoderSample_streamId_sequence_key" ON "EncoderSample"("streamId", "sequence");
CREATE INDEX "EncoderSample_sessionId_id_idx" ON "EncoderSample"("sessionId", "id");
CREATE INDEX "EncoderSample_deviceId_id_idx" ON "EncoderSample"("deviceId", "id");
CREATE TABLE "RobotPose" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "sampleId" INTEGER NOT NULL,
  "x" REAL NOT NULL, "y" REAL NOT NULL, "theta" REAL NOT NULL, "distance" REAL NOT NULL,
  "deltaLeft" REAL NOT NULL, "deltaRight" REAL NOT NULL,
  "speedLeft" REAL NOT NULL, "speedRight" REAL NOT NULL,
  "linearVelocity" REAL NOT NULL, "angularVelocity" REAL NOT NULL,
  "integrated" BOOLEAN NOT NULL, "breakBefore" BOOLEAN NOT NULL, "reason" TEXT NOT NULL,
  CONSTRAINT "RobotPose_sampleId_fkey" FOREIGN KEY ("sampleId") REFERENCES "EncoderSample"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "RobotPose_sampleId_key" ON "RobotPose"("sampleId");
