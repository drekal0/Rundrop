-- CreateTable
CREATE TABLE "WalletProof" (
    "digest" TEXT NOT NULL,
    "wallet" TEXT NOT NULL,
    "registration" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WalletProof_pkey" PRIMARY KEY ("digest")
);

-- CreateIndex
CREATE INDEX "WalletProof_expiresAt_idx" ON "WalletProof"("expiresAt");

