-- AlterTable
ALTER TABLE "PlaySession" ADD COLUMN     "endReason" TEXT,
ADD COLUMN     "runningAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "PlaySession_userId_runningAt_idx" ON "PlaySession"("userId", "runningAt");
