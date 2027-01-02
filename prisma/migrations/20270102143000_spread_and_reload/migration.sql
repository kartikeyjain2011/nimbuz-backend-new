-- Which server and which graphics card a PC is on, so that players are spread over them instead of sharing one card while others are idle.
ALTER TABLE "Rig" ADD COLUMN "node" TEXT, ADD COLUMN "card" TEXT;
ALTER TABLE "PlaySession" ADD COLUMN "vmCard" TEXT;

-- "Load the sign-in again" in a store's window: how often the player asked, when they last did, and how often the PC has done it.
-- "reloadsDone" stays empty for a PC whose helper can't do it yet.
ALTER TABLE "GameLaunch" ADD COLUMN "reloadsAsked" INTEGER NOT NULL DEFAULT 0, ADD COLUMN "reloadAskedAt" TIMESTAMPTZ(3), ADD COLUMN "reloadsDone" INTEGER;
