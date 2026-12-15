CREATE TABLE "TrajectoryRun" (
 "id" TEXT NOT NULL PRIMARY KEY, "deviceId" TEXT NOT NULL,
 "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "endedAt" DATETIME,
 "status" TEXT NOT NULL, "definition" TEXT NOT NULL, "summary" TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX "TrajectoryRun_deviceId_startedAt_idx" ON "TrajectoryRun"("deviceId", "startedAt");
CREATE TABLE "TrajectorySample" (
 "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "runId" TEXT NOT NULL, "data" TEXT NOT NULL,
 CONSTRAINT "TrajectorySample_runId_fkey" FOREIGN KEY ("runId") REFERENCES "TrajectoryRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "TrajectorySample_runId_id_idx" ON "TrajectorySample"("runId", "id");
