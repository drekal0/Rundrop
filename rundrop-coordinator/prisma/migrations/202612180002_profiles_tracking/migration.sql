-- CreateEnum
CREATE TYPE "Stage" AS ENUM ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED');

-- AlterTable
ALTER TABLE "Account" ADD COLUMN     "challenge" TEXT,
ADD COLUMN     "challengeExpiry" TIMESTAMP(3),
ADD COLUMN     "name" TEXT,
ADD COLUMN     "phone" TEXT;

-- AlterTable
ALTER TABLE "Delivery" ADD COLUMN     "deliveredAt" TIMESTAMP(3),
ADD COLUMN     "departedAt" TIMESTAMP(3),
ADD COLUMN     "dropoff" TEXT,
ADD COLUMN     "pickedUpAt" TIMESTAMP(3),
ADD COLUMN     "pickup" TEXT,
ADD COLUMN     "stage" "Stage" NOT NULL DEFAULT 'ASSIGNED';

