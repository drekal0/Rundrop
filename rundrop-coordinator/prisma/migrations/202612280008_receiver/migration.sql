-- AlterTable
ALTER TABLE "Delivery" ADD COLUMN     "codeState" TEXT NOT NULL DEFAULT 'legacy',
ADD COLUMN     "receiverName" TEXT,
ADD COLUMN     "receiverType" TEXT;

-- CreateTable
CREATE TABLE "PendingCode" (
    "deliveryId" TEXT NOT NULL,
    "salt" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "due" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PendingCode_pkey" PRIMARY KEY ("deliveryId")
);

-- CreateIndex
CREATE INDEX "PendingCode_due_idx" ON "PendingCode"("due");

-- AddForeignKey
ALTER TABLE "PendingCode" ADD CONSTRAINT "PendingCode_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "Delivery"("id") ON DELETE CASCADE ON UPDATE CASCADE;

