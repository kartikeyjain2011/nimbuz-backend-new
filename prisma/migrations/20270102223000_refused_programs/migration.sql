-- What a player tried on a PC and Windows refused. The log gets one line per program and session, and its lines can never be changed:
-- how often it was tried by now stands here, beside it (like the addresses in "ClientAddress").
CREATE TABLE "RefusedProgram" (
  "sessionId" TEXT NOT NULL,
  "program" TEXT NOT NULL,
  "place" TEXT NOT NULL,
  "tamper" BOOLEAN NOT NULL,
  "times" INTEGER NOT NULL DEFAULT 1,
  "startedBy" TEXT,
  "firstAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RefusedProgram_pkey" PRIMARY KEY ("sessionId", "program", "place"),
  CONSTRAINT "RefusedProgram_times" CHECK ("times" > 0 AND "lastAt" >= "firstAt"),
  CONSTRAINT "RefusedProgram_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PlaySession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
