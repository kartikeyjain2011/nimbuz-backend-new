-- One game per session: its own reason for the end, and what was seen of the sign-in, the licence and other games.
ALTER TABLE "PlaySession" DROP CONSTRAINT "PlaySession_endReason";
ALTER TABLE "PlaySession" ADD CONSTRAINT "PlaySession_endReason" CHECK ("endReason" IN ('user', 'quota', 'max_length', 'trial_over', 'game_not_started', 'game_closed', 'disconnected', 'rig_lost', 'boot_failed', 'never_connected', 'account_deleted', 'sweeper'));

ALTER TABLE "GameLaunch"
  ADD COLUMN "signedInAt" TIMESTAMPTZ(3),
  ADD COLUMN "ownedAt" TIMESTAMPTZ(3),
  ADD COLUMN "closedAt" TIMESTAMPTZ(3),
  ADD COLUMN "blocked" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "blockedTitle" TEXT;
ALTER TABLE "GameLaunch" ADD CONSTRAINT "GameLaunch_blocked" CHECK ("blocked" >= 0);
