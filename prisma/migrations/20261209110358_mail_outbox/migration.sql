-- CreateEnum
CREATE TYPE "MailStatus" AS ENUM ('pending', 'queued', 'sent', 'dead');

-- AlterTable
ALTER TABLE "MailLog" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "html" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "sentAt" TIMESTAMP(3),
ADD COLUMN     "status" "MailStatus" NOT NULL DEFAULT 'sent',
ADD COLUMN     "text" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateIndex
CREATE INDEX "MailLog_status_nextAttemptAt_idx" ON "MailLog"("status", "nextAttemptAt");
