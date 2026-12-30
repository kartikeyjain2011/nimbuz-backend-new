-- The store's own launcher says whether the signed-in account owns the game. That is remembered, so the next time the
-- website knows before a machine is started.
ALTER TABLE "OwnershipCheck" DROP CONSTRAINT "OwnershipCheck_how";
ALTER TABLE "OwnershipCheck" ADD CONSTRAINT "OwnershipCheck_how" CHECK ("how" IN ('library', 'free', 'launcher'));

-- a store whose launcher told us everything the account owns, and when: what isn't in OwnershipCheck then isn't owned
CREATE TABLE "StoreVisit" (
    "userId" TEXT NOT NULL,
    "launcher" "GameLauncher" NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StoreVisit_pkey" PRIMARY KEY ("userId", "launcher")
);
ALTER TABLE "StoreVisit" ADD CONSTRAINT "StoreVisit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "GameLaunch" ADD COLUMN "libraryAt" TIMESTAMPTZ(3);

ALTER TABLE "PlaySession" DROP CONSTRAINT "PlaySession_endReason";
ALTER TABLE "PlaySession" ADD CONSTRAINT "PlaySession_endReason" CHECK ("endReason" IN ('user', 'quota', 'max_length', 'trial_over', 'game_not_started', 'game_closed', 'not_owned', 'not_verified', 'seat_broken', 'seat_silent', 'disconnected', 'rig_lost', 'boot_failed', 'never_connected', 'account_deleted', 'sweeper'));

-- everyone who has already played a game through its launcher has proved it
INSERT INTO "OwnershipCheck" ("userId", "launcher", "productId", "how", "checkedAt")
SELECT s."userId", i."launcher", i."productId", 'launcher', max(l."ownedAt") FROM "GameLaunch" l JOIN "PlaySession" s ON s."id" = l."sessionId" JOIN "GameInstall" i ON i."id" = l."installId"
WHERE l."ownedAt" IS NOT NULL GROUP BY 1, 2, 3 ON CONFLICT DO NOTHING;
