-- What the team can do from its console: take a PC out of service, and keep an account from playing. Always with who and why.
ALTER TABLE "Rig" ADD COLUMN "outSince" TIMESTAMPTZ(3), ADD COLUMN "outWhy" TEXT, ADD COLUMN "outBy" TEXT;
ALTER TABLE "User" ADD COLUMN "blockedAt" TIMESTAMPTZ(3), ADD COLUMN "blockedWhy" TEXT, ADD COLUMN "blockedBy" TEXT;

-- A PC becomes free in many ways: a session ends, a turn isn't taken, the stream manager names it. One that is out of service
-- doesn't, whichever way it is. Whoever plays on it plays on, and it rests afterwards.
CREATE FUNCTION "rig_out_of_service"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = 'free' AND NEW."outSince" IS NOT NULL THEN
    NEW."status" := 'offline';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "rig_out_of_service" BEFORE INSERT OR UPDATE ON "Rig" FOR EACH ROW EXECUTE FUNCTION "rig_out_of_service"();

-- And end somebody's session.
ALTER TABLE "PlaySession" DROP CONSTRAINT "PlaySession_endReason";
ALTER TABLE "PlaySession" ADD CONSTRAINT "PlaySession_endReason" CHECK ("endReason" IN ('user', 'quota', 'max_length', 'trial_over', 'game_not_started', 'game_closed', 'store_closed', 'not_owned', 'not_verified', 'seat_broken', 'seat_silent', 'disconnected', 'rig_lost', 'boot_failed', 'never_connected', 'ended_by_team', 'account_deleted', 'sweeper'));
