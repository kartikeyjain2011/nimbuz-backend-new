-- The store's launcher said that the signed-in account owns the game. The game itself starts after this, and paid time after that.
ALTER TABLE "GameLaunch" ADD COLUMN "verifiedAt" TIMESTAMPTZ(3);
UPDATE "GameLaunch" SET "verifiedAt" = "ownedAt" WHERE "ownedAt" IS NOT NULL;
