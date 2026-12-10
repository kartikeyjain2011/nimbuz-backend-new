-- AlterEnum
ALTER TYPE "WaitlistStatus" ADD VALUE 'approved';

-- AlterTable
ALTER TABLE "WaitlistEntry" ADD COLUMN     "approvedAt" TIMESTAMP(3);
