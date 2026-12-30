-- Looking things up by game, and changing a game, without reading the whole table.
CREATE INDEX "QueueEntry_gameSlug_idx" ON "QueueEntry"("gameSlug");
CREATE INDEX "PlaySession_gameSlug_idx" ON "PlaySession"("gameSlug");
CREATE INDEX "Achievement_gameSlug_idx" ON "Achievement"("gameSlug");
