-- Facts that sit on the play log: which game, a key so the same notice is stored once,
-- the Windows program the rig reported, and CPU / GPU samples taken while a session owns a machine.

ALTER TABLE "PlayEvent" ADD COLUMN "gameSlug" TEXT;
ALTER TABLE "PlayEvent" ADD COLUMN "sourceId" TEXT;

CREATE UNIQUE INDEX "PlayEvent_sourceId_key" ON "PlayEvent"("sourceId");
CREATE INDEX "PlayEvent_gameSlug_at_idx" ON "PlayEvent"("gameSlug", "at");

ALTER TABLE "Game" ADD COLUMN "executable" TEXT;

CREATE TABLE "HostSample" (
    "id" TEXT NOT NULL DEFAULT gen_random_uuid(),
    "sessionId" TEXT,
    "userId" TEXT,
    "vmName" TEXT NOT NULL,
    "gameSlug" TEXT,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reportedAt" TIMESTAMPTZ(3),
    "cpuPercent" DOUBLE PRECISION,
    "gpuPercent" DOUBLE PRECISION,
    "gpuMemMiB" INTEGER,
    "source" TEXT NOT NULL,

    CONSTRAINT "HostSample_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "HostSample_sessionId_at_idx" ON "HostSample"("sessionId", "at");
