-- Add milestone submission/revision lifecycle (#531, #532),
-- immutable dispute resolution decision records (#533),
-- and account erasure tracking (#538).

ALTER TYPE "MilestoneStatus" ADD VALUE IF NOT EXISTS 'SUBMITTED';
ALTER TYPE "MilestoneStatus" ADD VALUE IF NOT EXISTS 'REVISION_REQUESTED';

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'SUBMITTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'REVISION_REQUESTED';

CREATE TYPE "ChangeRequestStatus" AS ENUM ('OPEN', 'RESUBMITTED', 'RESOLVED', 'CANCELLED');

ALTER TABLE "User"
  ADD COLUMN "erasedAt" TIMESTAMP(3);

ALTER TABLE "Milestone"
  ADD COLUMN "submittedAt" TIMESTAMP(3),
  ADD COLUMN "submitTxHash" TEXT,
  ADD COLUMN "revisionRequestedAt" TIMESTAMP(3);

ALTER TABLE "DisputeResolutionAttempt"
  ADD COLUMN "rationale" TEXT;

CREATE TABLE "MilestoneChangeRequest" (
  "id" TEXT NOT NULL,
  "milestoneId" TEXT NOT NULL,
  "requestedById" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "deliverableId" TEXT,
  "status" "ChangeRequestStatus" NOT NULL DEFAULT 'OPEN',
  "resubmissionNote" TEXT,
  "resubmittedDeliverableId" TEXT,
  "resubmittedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "MilestoneChangeRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MilestoneChangeRequest_milestoneId_createdAt_idx" ON "MilestoneChangeRequest"("milestoneId", "createdAt");
CREATE INDEX "MilestoneChangeRequest_milestoneId_status_idx" ON "MilestoneChangeRequest"("milestoneId", "status");

ALTER TABLE "MilestoneChangeRequest"
  ADD CONSTRAINT "MilestoneChangeRequest_milestoneId_fkey"
  FOREIGN KEY ("milestoneId") REFERENCES "Milestone"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MilestoneChangeRequest"
  ADD CONSTRAINT "MilestoneChangeRequest_requestedById_fkey"
  FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "DisputeResolution" (
  "id" TEXT NOT NULL,
  "disputeId" TEXT NOT NULL,
  "contractDisputeId" BIGINT,
  "txHash" TEXT,
  "eventId" TEXT,
  "ledger" INTEGER,
  "clientShareBase" TEXT NOT NULL,
  "freelancerShareBase" TEXT NOT NULL,
  "clientShare" DECIMAL(36,18) NOT NULL,
  "freelancerShare" DECIMAL(36,18) NOT NULL,
  "priorReleasedBase" TEXT NOT NULL DEFAULT '0',
  "resolvedByAddress" TEXT,
  "approvers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "approvalThreshold" INTEGER,
  "rationale" TEXT,
  "evidenceSnapshot" JSONB,
  "resolvedAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "DisputeResolution_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DisputeResolution_disputeId_key" ON "DisputeResolution"("disputeId");
CREATE UNIQUE INDEX "DisputeResolution_txHash_key" ON "DisputeResolution"("txHash");
CREATE UNIQUE INDEX "DisputeResolution_eventId_key" ON "DisputeResolution"("eventId");
CREATE INDEX "DisputeResolution_contractDisputeId_idx" ON "DisputeResolution"("contractDisputeId");

ALTER TABLE "DisputeResolution"
  ADD CONSTRAINT "DisputeResolution_disputeId_fkey"
  FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AccountErasureAudit" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "erasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "summary" JSONB NOT NULL,

  CONSTRAINT "AccountErasureAudit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AccountErasureAudit_userId_idx" ON "AccountErasureAudit"("userId");
CREATE INDEX "AccountErasureAudit_erasedAt_idx" ON "AccountErasureAudit"("erasedAt");
