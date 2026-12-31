-- PCs that the stream manager looks after (stream-manager/): when it last named each of them.
ALTER TABLE "Rig" ADD COLUMN "seenAt" TIMESTAMPTZ(3);
ALTER TABLE "Rig" DROP CONSTRAINT "Rig_provider";
ALTER TABLE "Rig" ADD CONSTRAINT "Rig_provider" CHECK ("provider" IN ('managed', 'kubevirt', 'fixed', 'simulated'));

-- What every installation needs before anyone can play. Whatever is there already stays as it is.
INSERT INTO "Region" ("id", "name", "country", "flag", "capacity") VALUES
  ('mumbai', 'Mumbai', 'IN', '🇮🇳', 120), ('chennai', 'Chennai', 'IN', '🇮🇳', 60), ('dubai', 'Dubai', 'AE', '🇦🇪', 60), ('singapore', 'Singapore', 'SG', '🇸🇬', 80)
ON CONFLICT DO NOTHING;
INSERT INTO "Achievement" ("id", "title", "description", "icon", "tier", "goal", "xp") VALUES
  ('first-steps', 'First Steps', 'Play your first game', '🏆', 'Gold', 1, 200), ('marathon-player', 'Marathon Player', 'Play 100+ hours total', '🎮', 'Silver', 100, 1500),
  ('explorer', 'Explorer', 'Play 10 different games', '🔥', 'Plat', 10, 1000), ('on-fire', 'On Fire', 'Keep a 7-day streak', '⚡', 'Bronze', 7, 500)
ON CONFLICT DO NOTHING;
