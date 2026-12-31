-- The player closed the store or signed out of it: the session ends, and says why.
ALTER TABLE "PlaySession" DROP CONSTRAINT "PlaySession_endReason";
ALTER TABLE "PlaySession" ADD CONSTRAINT "PlaySession_endReason" CHECK ("endReason" IN ('user', 'quota', 'max_length', 'trial_over', 'game_not_started', 'game_closed', 'store_closed', 'not_owned', 'not_verified', 'seat_broken', 'seat_silent', 'disconnected', 'rig_lost', 'boot_failed', 'never_connected', 'account_deleted', 'sweeper'));
-- A launch that was closed may have a reason too, not only one that failed.
ALTER TABLE "GameLaunch" DROP CONSTRAINT "GameLaunch_state";
ALTER TABLE "GameLaunch" ADD CONSTRAINT "GameLaunch_state" CHECK (("state" <> 'running' OR "runningAt" IS NOT NULL) AND ("state" <> 'failed' OR "reason" IS NOT NULL) AND ("reason" IS NULL OR "state" IN ('failed', 'closed')) AND ("state" = 'queued' OR "openedAt" IS NOT NULL));
