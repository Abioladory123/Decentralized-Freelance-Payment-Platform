import type { Prisma } from "@prisma/client";

export interface ImmutableResolutionInput {
  disputeId: string;
  contractDisputeId?: bigint | null;
  txHash?: string | null;
  eventId?: string | null;
  ledger?: number | null;
  clientShareBase: string;
  freelancerShareBase: string;
  clientShare: string | Prisma.Decimal;
  freelancerShare: string | Prisma.Decimal;
  priorReleasedBase?: string;
  resolvedByAddress?: string | null;
  approvers?: string[];
  approvalThreshold?: number | null;
  rationale?: string | null;
  resolvedAt: Date;
}

/**
 * Persists an immutable, append-only DisputeResolution record (#533).
 *
 * Once a dispute has a resolution row, subsequent calls (from duplicate event
 * replay, concurrent confirm + indexer, or retries) return the existing record
 * without mutating shares, transaction provenance, approvers, or rationale.
 */
export async function recordImmutableDisputeResolution(
  store: {
    disputeResolution?: {
      findUnique?: (args: { where: { disputeId: string } }) => Promise<any>;
      create?: (args: any) => Promise<any>;
    };
    disputeEvidence?: {
      findMany?: (args: any) => Promise<any[]>;
    };
    disputeApproval?: {
      findMany?: (args: any) => Promise<any[]>;
    };
  },
  input: ImmutableResolutionInput,
): Promise<any | null> {
  const model = store.disputeResolution;
  if (!model || typeof model.findUnique !== "function" || typeof model.create !== "function") {
    return null;
  }

  const existing = await model.findUnique({ where: { disputeId: input.disputeId } });
  if (existing) {
    return existing;
  }

  let evidenceSnapshot: unknown[] = [];
  if (typeof store.disputeEvidence?.findMany === "function") {
    try {
      const rows = await store.disputeEvidence.findMany({
        where: { disputeId: input.disputeId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          authorId: true,
          note: true,
          fileName: true,
          fileType: true,
          checksum: true,
          createdAt: true,
        },
      });
      evidenceSnapshot = rows.map((row) => ({
        id: row.id,
        authorId: row.authorId,
        note: row.note ?? null,
        fileName: row.fileName ?? null,
        fileType: row.fileType ?? null,
        checksum: row.checksum ?? null,
        createdAt:
          row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      }));
    } catch {
      evidenceSnapshot = [];
    }
  }

  let approvers = input.approvers ?? [];
  if (approvers.length === 0 && typeof store.disputeApproval?.findMany === "function") {
    try {
      const rows = await store.disputeApproval.findMany({
        where: { disputeId: input.disputeId },
        orderBy: { approvedAt: "asc" },
        select: { arbitrator: true },
      });
      approvers = [...new Set(rows.map((r) => String(r.arbitrator)))];
    } catch {
      approvers = [];
    }
  }

  try {
    return await model.create({
      data: {
        disputeId: input.disputeId,
        contractDisputeId: input.contractDisputeId ?? null,
        txHash: input.txHash ?? null,
        eventId: input.eventId ?? null,
        ledger: input.ledger ?? null,
        clientShareBase: input.clientShareBase,
        freelancerShareBase: input.freelancerShareBase,
        clientShare: input.clientShare,
        freelancerShare: input.freelancerShare,
        priorReleasedBase: input.priorReleasedBase ?? "0",
        resolvedByAddress: input.resolvedByAddress ?? null,
        approvers,
        approvalThreshold: input.approvalThreshold ?? null,
        rationale: input.rationale ?? null,
        evidenceSnapshot,
        resolvedAt: input.resolvedAt,
      },
    });
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "P2002") {
      return model.findUnique({ where: { disputeId: input.disputeId } });
    }
    throw err;
  }
}
