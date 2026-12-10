-- CreateEnum
CREATE TYPE "WaitlistStatus" AS ENUM ('reserved', 'failed');

-- CreateTable
CREATE TABLE "WaitlistEntry" (
    "id" TEXT NOT NULL,
    "position" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "email" TEXT,
    "plan" "PlanId" NOT NULL,
    "months" INTEGER NOT NULL,
    "status" "WaitlistStatus" NOT NULL,
    "razorpaySubscriptionId" TEXT,
    "paymentId" TEXT,
    "amount" INTEGER,
    "failReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaitlistEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WaitlistEntry_position_key" ON "WaitlistEntry"("position");

-- CreateIndex
CREATE UNIQUE INDEX "WaitlistEntry_userId_key" ON "WaitlistEntry"("userId");

-- AddForeignKey
ALTER TABLE "WaitlistEntry" ADD CONSTRAINT "WaitlistEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
