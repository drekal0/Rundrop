-- AlterTable
ALTER TABLE "Delivery" ADD COLUMN     "checkedLedger" INTEGER,
ADD COLUMN     "escrowContract" TEXT,
ADD COLUMN     "registered" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "EscrowTransaction" (
    "hash" TEXT NOT NULL,
    "deliveryId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "signer" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'prepared',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EscrowTransaction_pkey" PRIMARY KEY ("hash")
);

-- CreateIndex
CREATE INDEX "EscrowTransaction_deliveryId_createdAt_idx" ON "EscrowTransaction"("deliveryId", "createdAt");

-- AddForeignKey
ALTER TABLE "EscrowTransaction" ADD CONSTRAINT "EscrowTransaction_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "Delivery"("id") ON DELETE CASCADE ON UPDATE CASCADE;
