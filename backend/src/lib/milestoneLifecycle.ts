import { z } from "zod";
import { prisma } from "../db";
import { AppError } from "../middleware/errorHandler";
import { createDeliverableSchema } from "./schemas";
import { sanitizedTextSchema } from "./sanitizeSchema";

export const submitMilestoneSchema = z.object({
  submitTxHash: z.string().trim().min(1).max(128).optional(),
  note: sanitizedTextSchema({ max: 2000 }).optional(),
});

export const createChangeRequestSchema = z.object({
  reason: sanitizedTextSchema({ min: 1, max: 2000 }),
  deliverableId: z.string().trim().min(1).max(128).optional(),
});

export const resubmitMilestoneSchema = z.object({
  note: sanitizedTextSchema({ max: 2000 }).optional(),
  deliverableId: z.string().trim().min(1).max(128).optional(),
  deliverable: createDeliverableSchema.optional(),
});

export interface DeliverablePayload {
  fileName: string;
  fileUrl: string;
  fileSize?: number;
  fileType?: string;
  description?: string;
}

type MilestoneTarget =
  | { kind: "byId"; milestoneId: string }
  | { kind: "byJobIndex"; jobId: string; index: number };

async function loadMilestoneAndJob(target: MilestoneTarget) {
  if (target.kind === "byId") {
    const milestone = await prisma.milestone.findUnique({
      where: { id: target.milestoneId },
      include: { job: { include: { freelancer: true, client: true } } },
    });
    if (!milestone) throw new AppError(404, "Milestone not found");
    return { milestone, job: milestone.job };
  }
  const job = await prisma.job.findUnique({
    where: { id: target.jobId },
    include: { freelancer: true, client: true },
  });
  if (!job) throw new AppError(404, "Job not found");
  const milestone = await prisma.milestone.findFirst({
    where: { jobId: job.id, index: target.index },
  });
  if (!milestone) throw new AppError(404, "Milestone not found");
  return { milestone, job };
}

function assertSubmittableStatus(status: string, actionLabel: string): void {
  if (status === "RELEASED" || status === "REFUNDED") {
    throw new AppError(400, `Cannot ${actionLabel} an already ${status.toLowerCase()} milestone`);
  }
}

async function notifySafely(params: {
  tx: Pick<typeof prisma, "notification">;
  userId: string | undefined;
  jobId: string;
  type: "SUBMITTED" | "REVISION_REQUESTED";
  title: string;
  message: string;
}) {
  if (!params.userId || typeof params.tx.notification?.create !== "function") return;
  await params.tx.notification.create({
    data: {
      userId: params.userId,
      jobId: params.jobId,
      type: params.type,
      title: params.title,
      message: params.message,
    },
  });
}

export async function attachDeliverableAndSubmit(params: {
  target: MilestoneTarget;
  callerAddress: string;
  payload: DeliverablePayload;
}) {
  const { milestone, job } = await loadMilestoneAndJob(params.target);
  if (job.freelancer?.stellarAddress !== params.callerAddress) {
    throw new AppError(
      403,
      "Only the assigned freelancer can attach deliverables to this milestone",
    );
  }
  assertSubmittableStatus(milestone.status, "attach deliverables to");

  const user = await prisma.user.upsert({
    where: { stellarAddress: params.callerAddress },
    create: { stellarAddress: params.callerAddress },
    update: {},
  });

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const deliverable = await tx.deliverable.create({
      data: {
        milestoneId: milestone.id,
        fileName: params.payload.fileName,
        fileUrl: params.payload.fileUrl,
        fileSize: params.payload.fileSize,
        fileType: params.payload.fileType,
        description: params.payload.description,
        uploadedById: user.id,
      },
      include: { uploadedBy: true },
    });

    const nextSubmittedAt =
      milestone.status === "REVISION_REQUESTED" || !milestone.submittedAt
        ? now
        : milestone.submittedAt;

    const updatedMilestone = await tx.milestone.update({
      where: { id: milestone.id },
      data: {
        status: "SUBMITTED",
        submittedAt: nextSubmittedAt,
      },
    });

    if (milestone.status === "REVISION_REQUESTED") {
      await tx.milestoneChangeRequest.updateMany({
        where: { milestoneId: milestone.id, status: "OPEN" },
        data: {
          status: "RESUBMITTED",
          resubmittedDeliverableId: deliverable.id,
          resubmittedAt: now,
        },
      });
    }

    await notifySafely({
      tx,
      userId: job.client?.id,
      jobId: job.id,
      type: "SUBMITTED",
      title: "Milestone submitted for review",
      message: `Milestone #${milestone.index + 1} on "${job.title}" has new deliverable(s) awaiting your review.`,
    });

    return { deliverable, milestone: updatedMilestone };
  });
}

export async function submitMilestoneWork(params: {
  target: MilestoneTarget;
  callerAddress: string;
  submitTxHash?: string;
  note?: string;
}) {
  const { milestone, job } = await loadMilestoneAndJob(params.target);
  if (job.freelancer?.stellarAddress !== params.callerAddress) {
    throw new AppError(403, "Only the assigned freelancer can submit this milestone");
  }
  assertSubmittableStatus(milestone.status, "submit");

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const updatedMilestone = await tx.milestone.update({
      where: { id: milestone.id },
      data: {
        status: "SUBMITTED",
        submittedAt:
          milestone.status === "REVISION_REQUESTED" || !milestone.submittedAt
            ? now
            : milestone.submittedAt,
        ...(params.submitTxHash ? { submitTxHash: params.submitTxHash } : {}),
      },
    });

    if (milestone.status === "REVISION_REQUESTED") {
      await tx.milestoneChangeRequest.updateMany({
        where: { milestoneId: milestone.id, status: "OPEN" },
        data: {
          status: "RESUBMITTED",
          ...(params.note ? { resubmissionNote: params.note } : {}),
          resubmittedAt: now,
        },
      });
    }

    await notifySafely({
      tx,
      userId: job.client?.id,
      jobId: job.id,
      type: "SUBMITTED",
      title: "Milestone submitted for review",
      message: `Milestone #${milestone.index + 1} on "${job.title}" was submitted for your review.`,
    });

    return updatedMilestone;
  });
}

export async function requestMilestoneChanges(params: {
  target: MilestoneTarget;
  callerAddress: string;
  reason: string;
  deliverableId?: string;
}) {
  const { milestone, job } = await loadMilestoneAndJob(params.target);
  if (job.client?.stellarAddress !== params.callerAddress) {
    throw new AppError(403, "Only the job's client can request changes on this milestone");
  }
  if (milestone.status !== "SUBMITTED") {
    throw new AppError(
      409,
      `Changes can only be requested when a milestone is SUBMITTED (current status: ${milestone.status})`,
    );
  }
  if (params.deliverableId) {
    const deliverable = await prisma.deliverable.findFirst({
      where: { id: params.deliverableId, milestoneId: milestone.id },
      select: { id: true },
    });
    if (!deliverable) {
      throw new AppError(400, "Referenced deliverable does not belong to this milestone");
    }
  }

  const clientUser = await prisma.user.upsert({
    where: { stellarAddress: params.callerAddress },
    create: { stellarAddress: params.callerAddress },
    update: {},
  });

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const changeRequest = await tx.milestoneChangeRequest.create({
      data: {
        milestoneId: milestone.id,
        requestedById: clientUser.id,
        reason: params.reason,
        deliverableId: params.deliverableId ?? null,
        status: "OPEN",
      },
    });

    const updatedMilestone = await tx.milestone.update({
      where: { id: milestone.id },
      data: {
        status: "REVISION_REQUESTED",
        revisionRequestedAt: now,
      },
    });

    await notifySafely({
      tx,
      userId: job.freelancer?.id,
      jobId: job.id,
      type: "REVISION_REQUESTED",
      title: "Revision requested on milestone",
      message: `Client requested changes on milestone #${milestone.index + 1} of "${job.title}".`,
    });

    return { changeRequest, milestone: updatedMilestone };
  });
}

export async function resubmitMilestoneWork(params: {
  target: MilestoneTarget;
  callerAddress: string;
  note?: string;
  deliverableId?: string;
  deliverable?: DeliverablePayload;
}) {
  const { milestone, job } = await loadMilestoneAndJob(params.target);
  if (job.freelancer?.stellarAddress !== params.callerAddress) {
    throw new AppError(403, "Only the assigned freelancer can resubmit this milestone");
  }
  if (milestone.status !== "REVISION_REQUESTED") {
    throw new AppError(
      409,
      `Milestone can only be resubmitted from REVISION_REQUESTED (current status: ${milestone.status})`,
    );
  }
  if (params.deliverableId) {
    const existing = await prisma.deliverable.findFirst({
      where: { id: params.deliverableId, milestoneId: milestone.id },
      select: { id: true },
    });
    if (!existing) {
      throw new AppError(400, "Referenced deliverable does not belong to this milestone");
    }
  }

  const freelancerUser = await prisma.user.upsert({
    where: { stellarAddress: params.callerAddress },
    create: { stellarAddress: params.callerAddress },
    update: {},
  });

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    let createdDeliverable = null;
    if (params.deliverable) {
      createdDeliverable = await tx.deliverable.create({
        data: {
          milestoneId: milestone.id,
          fileName: params.deliverable.fileName,
          fileUrl: params.deliverable.fileUrl,
          fileSize: params.deliverable.fileSize,
          fileType: params.deliverable.fileType,
          description: params.deliverable.description,
          uploadedById: freelancerUser.id,
        },
        include: { uploadedBy: true },
      });
    }

    const linkedDeliverableId = createdDeliverable?.id ?? params.deliverableId ?? null;
    await tx.milestoneChangeRequest.updateMany({
      where: { milestoneId: milestone.id, status: "OPEN" },
      data: {
        status: "RESUBMITTED",
        resubmissionNote: params.note ?? null,
        resubmittedDeliverableId: linkedDeliverableId,
        resubmittedAt: now,
      },
    });

    const updatedMilestone = await tx.milestone.update({
      where: { id: milestone.id },
      data: {
        status: "SUBMITTED",
        submittedAt: now,
      },
    });

    await notifySafely({
      tx,
      userId: job.client?.id,
      jobId: job.id,
      type: "SUBMITTED",
      title: "Milestone revision resubmitted",
      message: `Freelancer resubmitted milestone #${milestone.index + 1} on "${job.title}" for your review.`,
    });

    return {
      milestone: updatedMilestone,
      deliverable: createdDeliverable,
    };
  });
}

export async function listMilestoneChangeRequests(params: {
  target: MilestoneTarget;
  callerAddress: string;
  arbitratorPanel: string[];
}) {
  const { milestone, job } = await loadMilestoneAndJob(params.target);
  const isParticipant =
    job.client?.stellarAddress === params.callerAddress ||
    job.freelancer?.stellarAddress === params.callerAddress;
  const isArbitrator = params.arbitratorPanel.some(
    (addr) => addr.toUpperCase() === params.callerAddress.toUpperCase(),
  );
  if (!isParticipant && !isArbitrator) {
    throw new AppError(403, "Access denied: you must be the client, freelancer, or arbitrator");
  }
  return prisma.milestoneChangeRequest.findMany({
    where: { milestoneId: milestone.id },
    orderBy: { createdAt: "desc" },
  });
}
