-- A single Stellar transaction may fund multiple deliveries.
ALTER TABLE "EscrowTransaction" DROP CONSTRAINT "EscrowTransaction_pkey",
  ADD CONSTRAINT "EscrowTransaction_pkey" PRIMARY KEY ("hash", "deliveryId");
