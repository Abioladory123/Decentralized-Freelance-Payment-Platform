-- AlterTable
ALTER TABLE "Job" ADD COLUMN "verifiedBy" TEXT,
ADD COLUMN "verifiedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "JobVerificationAudit" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "actorAddress" TEXT NOT NULL,
    "previousIsVerified" BOOLEAN NOT NULL,
    "previousVerificationSource" TEXT,
    "newIsVerified" BOOLEAN NOT NULL,
    "newVerificationSource" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JobVerificationAudit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "JobVerificationAudit_jobId_createdAt_idx" ON "JobVerificationAudit"("jobId", "createdAt");

-- CreateIndex
CREATE INDEX "JobVerificationAudit_actorAddress_idx" ON "JobVerificationAudit"("actorAddress");

-- AddForeignKey
ALTER TABLE "JobVerificationAudit" ADD CONSTRAINT "JobVerificationAudit_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE CASCADE;
