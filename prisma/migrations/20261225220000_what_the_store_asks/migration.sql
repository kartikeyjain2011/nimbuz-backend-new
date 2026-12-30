-- The store is waiting for the player: to accept an agreement, to choose something. The page says so, and the time to start waits.
ALTER TABLE "GameLaunch" ADD COLUMN "asks" TEXT;
