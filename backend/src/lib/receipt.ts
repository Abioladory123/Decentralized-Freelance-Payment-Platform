/**
 * receipt.ts
 *
 * Assembles the per-escrow receipt issue #77 asks for: what was agreed, what was
 * released, and the transaction behind each step. Kept pure — plain row-shaped
 * inputs and an injected clock — so totals and shaping are unit-testable.
 *
 * Money is summed in the asset's integer base units and rendered once, never as
 * JavaScript floats.
 */

import { formatAmount, formatBaseUnitsForAsset, getAsset, toBaseUnits } from "./assets";

/** A milestone as the receipt needs it (Prisma's row satisfies this). */
export interface ReceiptMilestone {
  index: number;
  description: string | null;
  amount: unknown;
  status: string;
  deadline: Date | null;
  releasedAt: Date | null;
  /** Amount released so far for partial releases (issue #171). */
  releasedAmount: unknown;
  /** Partial release preserved across an arbitrated resolution (#502). */
  preResolutionReleasedAmount?: unknown | null;
}

/** A dispute as the receipt needs it. */
export interface ReceiptDispute {
  id?: string;
  onChainId?: bigint | number | string | null;
  status?: string;
  reason?: string;
  freelancerShare?: unknown | null;
  clientShare?: unknown | null;
  /** Newer shape used by receipt accounting tests. */
  freelancerAmount?: unknown | null;
  clientAmount?: unknown | null;
  /** Exact base-unit shares from the resolution event (#502). */
  clientShareBaseUnits?: bigint | number | string | null;
  freelancerShareBaseUnits?: bigint | number | string | null;
  priorReleasedBaseUnits?: bigint | number | string | null;
  resolutionLedger?: number | null;
  resolutionTxHash?: string | null;
  resolutionEventId?: string | null;
  resolvedAt?: Date | null;
}

/** The off-chain job behind an escrow, as the receipt needs it. */
export interface ReceiptJob {
  id: string;
  title: string;
  description: string;
  status: string;
  asset: string;
  totalAmount: unknown;
  createdAt: Date;
  expiresAt: Date | null;
  client: { stellarAddress: string; displayName: string | null } | null;
  freelancer: { stellarAddress: string; displayName: string | null } | null;
  milestones: ReceiptMilestone[];
  disputes?: ReceiptDispute[] | null;
}

/** An indexed contract event, as the receipt needs it (amount in base units). */
export interface ReceiptEvent {
  id: string;
  action: string;
  amount: unknown;
  txHash: string | null;
  ledger: number;
  createdAt: Date;
}

export interface ReceiptDisputeOutput {
  id?: string;
  onChainId?: string;
  status?: string;
  reason?: string;
  clientShare?: string;
  freelancerShare?: string;
  freelancerAmount?: string;
  clientAmount?: string;
  priorReleased?: string;
  clientShareBaseUnits?: string;
  freelancerShareBaseUnits?: string;
  priorReleasedBaseUnits?: string;
  resolutionLedger?: number | null;
  resolutionTxHash?: string | null;
  resolutionEventId?: string | null;
  resolvedAt?: string | null;
}

export interface EscrowReceipt {
  escrowId: string;
  generatedAt: string;
  job: {
    id: string;
    title: string;
    description: string;
    status: string;
    asset: string;
    totalAmount: string;
    createdAt: string;
    expiresAt: string | null;
    client: { stellarAddress: string; displayName: string | null } | null;
    freelancer: { stellarAddress: string; displayName: string | null } | null;
  };
  milestones: Array<{
    index: number;
    description: string | null;
    amount: string;
    status: string;
    deadline: string | null;
    releasedAt: string | null;
    preResolutionReleasedAmount?: string;
  }>;
  events: Array<{
    id: string;
    action: string;
    amount: string | null;
    txHash: string | null;
    ledger: number;
    createdAt: string;
  }>;
  totals: {
    released: string;
    refunded: string;
    reclaimed?: string;
    disputed: string;
    outstanding: string;
  };
  /** Exact dispute distribution details, present only when disputed (#502). */
  dispute?: ReceiptDisputeOutput;
  /** Dispute list, populated by the newer multi-dispute receipt shape. */
  disputes: ReceiptDisputeOutput[];
}

/** Decimal places for the job's asset, falling back to 7 for an unknown SAC. */
function decimalsFor(asset: string): number {
  try {
    return getAsset(asset).decimals;
  } catch {
    return 7;
  }
}

/** A whole-unit amount normalized through base units, e.g. `2.50` → `2.5`. */
function normalizeAmount(amount: unknown, decimals: number): string {
  return formatAmount(toBaseUnits(String(amount), decimals), decimals);
}

function parseBaseValue(value: unknown, decimals: number): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  const str = String(value).trim();
  if (/^-?\d+$/.test(str)) {
    try {
      return BigInt(str);
    } catch {
      return null;
    }
  }
  try {
    return toBaseUnits(str, decimals);
  } catch {
    return null;
  }
}

/**
 * Build the receipt for one escrow from its off-chain job and its indexed
 * events. Events are returned oldest-first, which is the order a receipt reads
 * in.
 */
export function buildEscrowReceipt(
  escrowId: bigint | number | string,
  job: ReceiptJob,
  events: ReceiptEvent[],
  generatedAt: Date = new Date(),
  disputesArg?: ReceiptDispute[],
): EscrowReceipt {
  const decimals = decimalsFor(job.asset);
  const extendedShape =
    disputesArg !== undefined ||
    String(job.status ?? "").toUpperCase() === "DISPUTED" ||
    String(job.status ?? "").toUpperCase() === "CANCELLED";

  let releasedBase = 0n;
  let refundedBase = 0n;
  for (const milestone of job.milestones) {
    const status = String(milestone.status ?? "").toUpperCase();
    if (status === "RECLAIMED" || status === "REFUNDED") {
      refundedBase += toBaseUnits(String(milestone.amount), decimals);
      continue;
    }
    const releasedAmountStr = milestone.releasedAmount
      ? String(milestone.releasedAmount)
      : status === "RELEASED"
        ? String(milestone.amount)
        : "0";
    releasedBase += toBaseUnits(releasedAmountStr, decimals);
  }

  const totalBase = toBaseUnits(String(job.totalAmount), decimals);

  // New dispute list argument (exact amounts in base units) takes precedence.
  const listDisputes = disputesArg ?? job.disputes ?? [];
  const disputeOutputs: ReceiptDisputeOutput[] = [];
  let disputedTotal = 0n;

  for (const dispute of listDisputes) {
    if (!dispute) continue;
    const freelancerBase =
      parseBaseValue(
        dispute.freelancerShareBaseUnits ?? dispute.freelancerAmount ?? dispute.freelancerShare,
        decimals,
      ) ?? 0n;
    const clientBase =
      parseBaseValue(
        dispute.clientShareBaseUnits ?? dispute.clientAmount ?? dispute.clientShare,
        decimals,
      ) ?? 0n;
    if (disputesArg !== undefined) {
      releasedBase += freelancerBase;
      refundedBase += clientBase;
      disputedTotal += freelancerBase + clientBase;
    }
    disputeOutputs.push({
      ...(dispute.id ? { id: dispute.id } : {}),
      ...(dispute.onChainId !== null && dispute.onChainId !== undefined
        ? { onChainId: String(dispute.onChainId) }
        : {}),
      ...(dispute.status ? { status: dispute.status } : {}),
      ...(dispute.reason !== undefined ? { reason: dispute.reason } : {}),
      ...(disputesArg !== undefined || dispute.freelancerAmount !== undefined
        ? { freelancerAmount: formatAmount(freelancerBase, decimals) }
        : { freelancerShare: formatAmount(freelancerBase, decimals) }),
      ...(disputesArg !== undefined || dispute.clientAmount !== undefined
        ? { clientAmount: formatAmount(clientBase, decimals) }
        : { clientShare: formatAmount(clientBaseIn(dispute, decimals, clientBase), decimals) }),
      clientShare: formatAmount(clientBase, decimals),
      freelancerShare: formatAmount(freelancerBase, decimals),
    });
  }

  // Legacy singular dispute accounting (job.disputes on the job row).
  const legacyDispute =
    disputesArg === undefined
      ? job.disputes?.find(
          (d) => d.status === undefined || d.status === "RESOLVED",
        ) ?? job.disputes?.[0]
      : undefined;
  let disputeDetail: ReceiptDisputeOutput | undefined;
  let outstandingBase = totalBase > releasedBase + refundedBase
    ? totalBase - releasedBase - refundedBase
    : 0n;

  if (legacyDispute) {
    const clientShareBase =
      parseBaseValue(legacyDispute.clientShareBaseUnits ?? legacyDispute.clientShare, decimals) ??
      0n;
    const freelancerShareBase =
      parseBaseValue(
        legacyDispute.freelancerShareBaseUnits ?? legacyDispute.freelancerShare,
        decimals,
      ) ?? 0n;

    let priorBase: bigint;
    if (legacyDispute.priorReleasedBaseUnits !== null && legacyDispute.priorReleasedBaseUnits !== undefined) {
      priorBase = parseBaseValue(legacyDispute.priorReleasedBaseUnits, decimals) ?? 0n;
    } else {
      let milestonePrior = 0n;
      let hasPriorField = false;
      for (const milestone of job.milestones) {
        if (
          milestone.preResolutionReleasedAmount !== null &&
          milestone.preResolutionReleasedAmount !== undefined
        ) {
          hasPriorField = true;
          milestonePrior += toBaseUnits(String(milestone.preResolutionReleasedAmount), decimals);
        }
      }
      if (hasPriorField) {
        priorBase = milestonePrior;
      } else {
        const distributed = clientShareBase + freelancerShareBase;
        priorBase = totalBase > distributed ? totalBase - distributed : 0n;
      }
    }

    releasedBase = priorBase + freelancerShareBase;
    refundedBase += clientShareBase;
    const distributedTotal = priorBase + clientShareBase + freelancerShareBase;
    outstandingBase = totalBase > distributedTotal ? totalBase - distributedTotal : 0n;

    disputeDetail = {
      ...(legacyDispute.id ? { id: legacyDispute.id } : {}),
      ...(legacyDispute.onChainId !== null && legacyDispute.onChainId !== undefined
        ? { onChainId: String(legacyDispute.onChainId) }
        : {}),
      ...(legacyDispute.status ? { status: legacyDispute.status } : {}),
      clientShare: formatAmount(clientShareBase, decimals),
      freelancerShare: formatAmount(freelancerShareBase, decimals),
      priorReleased: formatAmount(priorBase, decimals),
      clientShareBaseUnits: clientShareBase.toString(),
      freelancerShareBaseUnits: freelancerShareBase.toString(),
      priorReleasedBaseUnits: priorBase.toString(),
      resolutionLedger: legacyDispute.resolutionLedger ?? null,
      resolutionTxHash: legacyDispute.resolutionTxHash ?? null,
      resolutionEventId: legacyDispute.resolutionEventId ?? null,
      resolvedAt: legacyDispute.resolvedAt ? legacyDispute.resolvedAt.toISOString() : null,
    };
  }

  const disputedBase = disputedTotal > 0n ? disputedTotal : totalBase;

  const receipt: any = {
    escrowId: String(escrowId),
    generatedAt: generatedAt.toISOString(),
    job: {
      id: job.id,
      title: job.title,
      description: job.description,
      status: job.status,
      asset: job.asset,
      totalAmount: formatAmount(totalBase, decimals),
      createdAt: job.createdAt.toISOString(),
      expiresAt: job.expiresAt ? job.expiresAt.toISOString() : null,
      client: job.client,
      freelancer: job.freelancer,
    },
    milestones: job.milestones.map((milestone) => ({
      index: milestone.index,
      description: milestone.description,
      amount: normalizeAmount(milestone.amount, decimals),
      status: milestone.status,
      deadline: milestone.deadline ? milestone.deadline.toISOString() : null,
      releasedAt: milestone.releasedAt ? milestone.releasedAt.toISOString() : null,
      ...(milestone.preResolutionReleasedAmount !== null &&
      milestone.preResolutionReleasedAmount !== undefined
        ? {
            preResolutionReleasedAmount: normalizeAmount(
              milestone.preResolutionReleasedAmount,
              decimals,
            ),
          }
        : {}),
    })),
    events: [...events]
      .sort((a, b) => a.ledger - b.ledger)
      .map((event) => ({
        id: event.id,
        action: event.action,
        amount:
          event.amount === null || event.amount === undefined
            ? null
            : formatBaseUnitsForAsset(String(event.amount), job.asset),
        txHash: event.txHash,
        ledger: event.ledger,
        createdAt: event.createdAt.toISOString(),
      })),
    totals: extendedShape
      ? {
          released: formatAmount(releasedBase, decimals),
          refunded: formatAmount(refundedBase, decimals),
          disputed: formatAmount(disputedBase, decimals),
          outstanding: formatAmount(outstandingBase, decimals),
        }
      : {
          released: formatAmount(releasedBase, decimals),
          outstanding: formatAmount(outstandingBase, decimals),
        },
  };

  if (disputeDetail) receipt.dispute = disputeDetail;
  if (extendedShape) {
    receipt.disputes = disputeOutputs;
    const legacy = disputeDetail ? [disputeDetail] : [];
    if (receipt.disputes.length === 0) receipt.disputes = legacy;
  }
  return receipt as EscrowReceipt;
}

function clientBaseIn(
  dispute: ReceiptDispute,
  decimals: number,
  fallback: bigint,
): bigint {
  return (
    parseBaseValue(
      dispute.clientShareBaseUnits ?? dispute.clientAmount ?? dispute.clientShare,
      decimals,
    ) ?? fallback
  );
}
