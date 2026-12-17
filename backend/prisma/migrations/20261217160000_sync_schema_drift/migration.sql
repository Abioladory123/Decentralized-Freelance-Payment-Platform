-- CreateEnum
CREATE TYPE "MilestoneUpdateStatus" AS ENUM ('PENDING', 'CONFIRMED', 'FAILED', 'REJECTED');

-- AlterTable
ALTER TABLE "IndexerProcessedEvent" ADD COLUMN     "contractId" TEXT,
ADD COLUMN     "eventIndex" INTEGER,
ADD COLUMN     "topic" TEXT,
ADD COLUMN     "txHash" TEXT;

-- AlterTable
ALTER TABLE "Milestone" ADD COLUMN     "refundedAmount" DECIMAL(36,18) NOT NULL DEFAULT 0,
ADD COLUMN     "refundedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "WebhookDelivery" DROP COLUMN "secret",
ADD COLUMN     "deliveredAt" TIMESTAMP(3),
ADD COLUMN     "deliveryId" TEXT,
ADD COLUMN     "eventId" TEXT,
ADD COLUMN     "leaseExpiresAt" TIMESTAMP(3),
ADD COLUMN     "leaseOwner" TEXT,
ADD COLUMN     "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "status" SET DEFAULT 'PENDING',
ALTER COLUMN "attempts" SET DEFAULT 0;

-- Backfill existing delivery rows before making deliveryId required.
UPDATE "WebhookDelivery" SET "deliveryId" = "id" WHERE "deliveryId" IS NULL;
ALTER TABLE "WebhookDelivery" ALTER COLUMN "deliveryId" SET NOT NULL;

-- Legacy subscriptions without an owner cannot be assigned one; remove them
-- before making userId required.
DELETE FROM "WebhookSubscription" WHERE "userId" IS NULL;

-- AlterTable
ALTER TABLE "WebhookSubscription" ADD COLUMN     "rotatedAt" TIMESTAMP(3),
ALTER COLUMN "userId" SET NOT NULL;

-- CreateTable
CREATE TABLE "MilestoneUpdate" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "milestoneId" TEXT,
    "txHash" TEXT,
    "intentId" TEXT,
    "payload" JSONB NOT NULL,
    "status" "MilestoneUpdateStatus" NOT NULL DEFAULT 'PENDING',
    "failureReason" TEXT,
    "confirmedLedger" INTEGER,
    "confirmedTxHash" TEXT,
    "confirmedEventId" TEXT,
    "requestedByAddress" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "MilestoneUpdate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MilestoneUpdate_txHash_key" ON "MilestoneUpdate"("txHash");

-- CreateIndex
CREATE UNIQUE INDEX "MilestoneUpdate_intentId_key" ON "MilestoneUpdate"("intentId");

-- CreateIndex
CREATE INDEX "MilestoneUpdate_jobId_status_idx" ON "MilestoneUpdate"("jobId", "status");

-- CreateIndex
CREATE INDEX "MilestoneUpdate_milestoneId_idx" ON "MilestoneUpdate"("milestoneId");

-- CreateIndex
CREATE INDEX "IndexerProcessedEvent_txHash_idx" ON "IndexerProcessedEvent"("txHash");

-- CreateIndex
CREATE UNIQUE INDEX "IndexerProcessedEvent_contractId_ledger_txHash_eventIndex_t_key" ON "IndexerProcessedEvent"("contractId", "ledger", "txHash", "eventIndex", "topic");

-- CreateIndex
CREATE UNIQUE INDEX "WebhookDelivery_deliveryId_key" ON "WebhookDelivery"("deliveryId");

-- CreateIndex
CREATE INDEX "WebhookDelivery_status_leaseExpiresAt_idx" ON "WebhookDelivery"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "WebhookDelivery_eventId_idx" ON "WebhookDelivery"("eventId");

-- CreateIndex
CREATE INDEX "WebhookSubscription_userId_isActive_idx" ON "WebhookSubscription"("userId", "isActive");

-- AddForeignKey
ALTER TABLE "MilestoneUpdate" ADD CONSTRAINT "MilestoneUpdate_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MilestoneUpdate" ADD CONSTRAINT "MilestoneUpdate_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "Milestone"("id") ON DELETE SET NULL ON UPDATE CASCADE;
