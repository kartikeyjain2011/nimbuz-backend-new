-- CreateEnum
CREATE TYPE "TrialStatus" AS ENUM ('unused', 'active', 'used', 'expired');

-- AlterEnum
ALTER TYPE "PlanId" ADD VALUE 'trial';

-- AlterTable
ALTER TABLE "PlaySession" ADD COLUMN     "trialPassId" TEXT;

-- AlterTable
ALTER TABLE "QueueEntry" ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'main',
ADD COLUMN     "trialPassId" TEXT;

-- CreateTable
CREATE TABLE "TrialPass" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" "TrialStatus" NOT NULL DEFAULT 'unused',
    "minutes" INTEGER NOT NULL DEFAULT 10,
    "sessionId" TEXT,
    "usedSeconds" INTEGER NOT NULL DEFAULT 0,
    "purchasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "TrialPass_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TrialPass_orderId_key" ON "TrialPass"("orderId");

-- CreateIndex
CREATE INDEX "TrialPass_userId_status_idx" ON "TrialPass"("userId", "status");

-- CreateIndex
CREATE INDEX "QueueEntry_regionId_kind_status_idx" ON "QueueEntry"("regionId", "kind", "status");

-- AddForeignKey
ALTER TABLE "TrialPass" ADD CONSTRAINT "TrialPass_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
