-- The game library: which games are installed, through which launcher, and how each one is started.
-- "Game" stays what players see; every installed copy is a row of its own in "GameInstall".

-- CreateEnum
CREATE TYPE "GameLauncher" AS ENUM ('steam', 'epic', 'ubisoft', 'ea');

-- CreateEnum
CREATE TYPE "InstallStatus" AS ENUM ('ready', 'blocked', 'incomplete', 'missing');

-- CreateEnum
CREATE TYPE "InstallKind" AS ENUM ('game', 'demo', 'addon', 'extra', 'test');

-- CreateEnum
CREATE TYPE "LaunchState" AS ENUM ('queued', 'opening', 'sign_in', 'starting', 'running', 'closed', 'failed');

-- AlterTable
ALTER TABLE "InventoryReport" ADD COLUMN     "collectedAt" TIMESTAMPTZ(3),
ADD COLUMN     "failedStores" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "hash" TEXT,
ADD COLUMN     "missing" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'applied',
ADD COLUMN     "unclaimed" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "volumeId" TEXT;

-- CreateTable
CREATE TABLE "GameVolume" (
    "id" TEXT NOT NULL,
    "label" TEXT,
    "fileSystem" TEXT,
    "sizeBytes" BIGINT,
    "freeBytes" BIGINT,
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GameVolume_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GameVolumeMount" (
    "rigName" TEXT NOT NULL,
    "volumeId" TEXT NOT NULL,
    "letter" TEXT NOT NULL,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GameVolumeMount_pkey" PRIMARY KEY ("rigName","volumeId")
);

-- CreateTable
CREATE TABLE "GameInstall" (
    "id" TEXT NOT NULL,
    "volumeId" TEXT NOT NULL,
    "gameSlug" TEXT,
    "launcher" "GameLauncher" NOT NULL,
    "productId" TEXT NOT NULL,
    "namespace" TEXT NOT NULL DEFAULT '',
    "appName" TEXT NOT NULL DEFAULT '',
    "title" TEXT NOT NULL,
    "kind" "InstallKind" NOT NULL DEFAULT 'game',
    "launchLink" TEXT,
    "path" TEXT NOT NULL,
    "program" TEXT,
    "version" TEXT,
    "sizeBytes" BIGINT,
    "status" "InstallStatus" NOT NULL,
    "problem" TEXT,
    "needs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "matchedBy" TEXT,
    "review" TEXT,
    "similar" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "missingSince" TIMESTAMPTZ(3),
    "lastLaunchedAt" TIMESTAMPTZ(3),
    "seenProgram" TEXT,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GameInstall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GameLaunch" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "installId" TEXT NOT NULL,
    "rigName" TEXT NOT NULL,
    "state" "LaunchState" NOT NULL DEFAULT 'queued',
    "reason" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "openedAt" TIMESTAMPTZ(3),
    "reopenedAt" TIMESTAMPTZ(3),
    "signInSince" TIMESTAMPTZ(3),
    "signInSeconds" INTEGER NOT NULL DEFAULT 0,
    "runningAt" TIMESTAMPTZ(3),
    "program" TEXT,
    "otherProgram" TEXT,
    "otherTitle" TEXT,
    "reportedAt" TIMESTAMPTZ(3),
    "cleanedAt" TIMESTAMPTZ(3),
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GameLaunch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GameVolumeMount_volumeId_idx" ON "GameVolumeMount"("volumeId");

-- CreateIndex
CREATE INDEX "GameInstall_gameSlug_status_idx" ON "GameInstall"("gameSlug", "status");

-- CreateIndex
CREATE INDEX "GameInstall_to_review" ON "GameInstall"("review") WHERE (review IS NOT NULL);

-- CreateIndex
CREATE UNIQUE INDEX "GameInstall_volumeId_launcher_namespace_productId_key" ON "GameInstall"("volumeId", "launcher", "namespace", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "GameLaunch_sessionId_key" ON "GameLaunch"("sessionId");

-- CreateIndex
CREATE INDEX "GameLaunch_open" ON "GameLaunch"("rigName") WHERE ("cleanedAt" IS NULL);

-- CreateIndex
CREATE INDEX "GameLaunch_installId_idx" ON "GameLaunch"("installId");

-- CreateIndex
CREATE INDEX "InventoryReport_volumeId_receivedAt_idx" ON "InventoryReport"("volumeId", "receivedAt");

-- AddForeignKey
ALTER TABLE "InventoryReport" ADD CONSTRAINT "InventoryReport_volumeId_fkey" FOREIGN KEY ("volumeId") REFERENCES "GameVolume"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameVolumeMount" ADD CONSTRAINT "GameVolumeMount_volumeId_fkey" FOREIGN KEY ("volumeId") REFERENCES "GameVolume"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameInstall" ADD CONSTRAINT "GameInstall_volumeId_fkey" FOREIGN KEY ("volumeId") REFERENCES "GameVolume"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameInstall" ADD CONSTRAINT "GameInstall_gameSlug_fkey" FOREIGN KEY ("gameSlug") REFERENCES "Game"("slug") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameLaunch" ADD CONSTRAINT "GameLaunch_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PlaySession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameLaunch" ADD CONSTRAINT "GameLaunch_installId_fkey" FOREIGN KEY ("installId") REFERENCES "GameInstall"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- ─── What can't be true ──────────────────────────────────────────────────────

ALTER TABLE "InventoryReport" ADD CONSTRAINT "InventoryReport_status" CHECK ("status" IN ('applied', 'held', 'outdated'));

ALTER TABLE "GameVolumeMount" ADD CONSTRAINT "GameVolumeMount_letter" CHECK ("letter" ~ '^[A-Z]$');

ALTER TABLE "GameInstall"
  -- a link is exactly what its launcher expects, with ids and nothing else in it
  ADD CONSTRAINT "GameInstall_launchLink" CHECK ("launchLink" IS NULL OR "launchLink" = CASE "launcher"
    WHEN 'steam' THEN 'steam://rungameid/' || "productId"
    WHEN 'epic' THEN 'com.epicgames.launcher://apps/' || "namespace" || '%3A' || "productId" || '%3A' || "appName" || '?action=launch&silent=true'
    WHEN 'ubisoft' THEN 'uplay://launch/' || "productId" || '/0'
    WHEN 'ea' THEN 'origin2://game/launch?offerIds=' || "productId" END),
  ADD CONSTRAINT "GameInstall_ids" CHECK (CASE WHEN "launcher" = 'epic' THEN "productId" ~ '^[A-Za-z0-9_-]{1,64}$' AND "namespace" ~ '^[A-Za-z0-9_-]{1,64}$' AND "appName" ~ '^[A-Za-z0-9_-]{1,64}$' ELSE "productId" ~ '^[1-9][0-9]{0,11}$' AND "namespace" = '' END),
  -- folders on the library: no drive letter, no way out
  ADD CONSTRAINT "GameInstall_path" CHECK ("path" !~ '[:*?"<>|]|^\\|\\$|(^|\\)\.\.?(\\|$)' AND ("program" IS NULL OR "program" !~ '[:*?"<>|]|^\\|\\$|(^|\\)\.\.?(\\|$)')),
  ADD CONSTRAINT "GameInstall_ready" CHECK ("status" <> 'ready' OR ("launchLink" IS NOT NULL AND "kind" IN ('game', 'demo'))),
  ADD CONSTRAINT "GameInstall_missing" CHECK (("status" = 'missing') = ("missingSince" IS NOT NULL)),
  ADD CONSTRAINT "GameInstall_values" CHECK ("sizeBytes" >= 0 AND ("review" IS NULL OR "review" IN ('conflict', 'same_family')) AND ("matchedBy" IS NULL OR "matchedBy" IN ('steam_id', 'title', 'new', 'person')) AND "needs" <@ ARRAY['ea', 'ubisoft', 'rockstar']);

ALTER TABLE "GameLaunch"
  ADD CONSTRAINT "GameLaunch_attempt" CHECK ("attempt" BETWEEN 1 AND 20 AND "signInSeconds" >= 0),
  ADD CONSTRAINT "GameLaunch_state" CHECK (("state" <> 'running' OR "runningAt" IS NOT NULL) AND ("state" = 'failed') = ("reason" IS NOT NULL) AND ("state" = 'queued' OR "openedAt" IS NOT NULL)),
  ADD CONSTRAINT "GameLaunch_order" CHECK ("openedAt" >= "requestedAt" AND "runningAt" >= "openedAt" AND "cleanedAt" >= "requestedAt");

-- the list of games the website shows
CREATE INDEX "Game_installed_idx" ON "Game"("installed") WHERE "installed";
