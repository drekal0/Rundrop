-- CreateTable
CREATE TABLE "Worker" (
    "name" TEXT NOT NULL,
    "lease" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSuccess" TIMESTAMP(3),
    "failures" INTEGER NOT NULL DEFAULT 0,
    "runs" INTEGER NOT NULL DEFAULT 0,
    "cursor" TEXT NOT NULL DEFAULT '',
    "latestLedger" INTEGER,

    CONSTRAINT "Worker_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "ChainEvent" (
    "contract" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "deliveryId" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "due" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ChainEvent_pkey" PRIMARY KEY ("contract","eventId")
);

-- CreateIndex
CREATE INDEX "ChainEvent_contract_state_due_idx" ON "ChainEvent"("contract", "state", "due");

