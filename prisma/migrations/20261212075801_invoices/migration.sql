-- AlterTable
ALTER TABLE "MailLog" ADD COLUMN     "attachments" JSONB;

-- CreateTable
CREATE TABLE "Invoice" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "number" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "plan" "PlanId" NOT NULL,
    "kind" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "billedName" TEXT,
    "billedEmail" TEXT,
    "total" INTEGER NOT NULL,
    "taxable" INTEGER NOT NULL,
    "gst" INTEGER NOT NULL,
    "paymentMethod" TEXT,
    "validUntil" TIMESTAMP(3),
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_seq_key" ON "Invoice"("seq");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_number_key" ON "Invoice"("number");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_orderId_key" ON "Invoice"("orderId");

-- CreateIndex
CREATE INDEX "Invoice_userId_idx" ON "Invoice"("userId");
