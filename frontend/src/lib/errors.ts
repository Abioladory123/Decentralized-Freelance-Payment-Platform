/** Friendly, contract-specific Soroban errors. Keep these codes aligned with the Rust enums. */
export type ContractErrorContract = "escrow" | "dispute" | "reputation";

/** Unknown SDK errors and unrecognized contract codes must not leak raw host/stack details. */
export const UNKNOWN_ERROR_MESSAGE = "Something went wrong. Please try again.";

import {
  ESCROW_ERROR_MESSAGES,
  DISPUTE_ERROR_MESSAGES,
  REPUTATION_ERROR_MESSAGES,
  parseContractErrorCode,
} from "./sdk/errors";

export { parseContractErrorCode };

const CONTRACT_MESSAGES: Record<ContractErrorContract, Readonly<Record<number, string>>> = {
  escrow: ESCROW_ERROR_MESSAGES,
  dispute: DISPUTE_ERROR_MESSAGES,
  reputation: REPUTATION_ERROR_MESSAGES,
};

function rawMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return String(error);
  } catch {
    return "";
  }
}

/** Machine-readable classification for a failed transaction submission. */
export type SubmissionFailureKind =
  | "signing"
  | "rejected"
  | "simulation"
  | "assembly"
  | "network"
  | "try-again-later"
  | "send-error"
  | "transaction-failed"
  | "poll-timeout";

export interface SubmissionErrorDetails {
  retryable?: boolean;
  hash?: string;
  resultCode?: string;
  signedXdr?: string;
  /** Contract discriminant when the failure came from a contract call. */
  contractCode?: number | null;
  cause?: unknown;
}

/**
 * A classified failure from the build → sign → submit → poll pipeline.
 * Callers can distinguish wallet rejections and simulation failures from
 * transient RPC problems and on-chain transaction failures.
 */
export class SubmissionError extends Error {
  readonly kind: SubmissionFailureKind;
  readonly retryable: boolean;
  readonly hash?: string;
  readonly resultCode?: string;
  readonly signedXdr?: string;
  readonly contractCode?: number | null;
  readonly cause?: unknown;

  constructor(
    kind: SubmissionFailureKind,
    message: string,
    details: SubmissionErrorDetails = {},
  ) {
    super(message);
    this.name = "SubmissionError";
    this.kind = kind;
    this.retryable = details.retryable ?? false;
    this.hash = details.hash;
    this.resultCode = details.resultCode;
    this.signedXdr = details.signedXdr;
    this.contractCode = details.contractCode;
    this.cause = details.cause;
  }
}

/** Preserve the contract that rejected a write, including two-step dispute flows. */
export class ContractCallError extends Error {
  readonly contract: ContractErrorContract;

  constructor(error: unknown, contract: ContractErrorContract) {
    super(rawMessage(error));
    this.name = "ContractCallError";
    this.contract = contract;
  }
}

/**
 * Convert raw SDK errors to safe UI copy. Code numbers overlap across
 * contracts, so callers must pass the contract that actually returned it.
 * Never display unrecognized SDK text or stack traces, and never throw.
 */
export function friendlyError(error: unknown, contract: ContractErrorContract = "escrow"): string {
  if (error instanceof SubmissionError) return error.message;
  const raw = rawMessage(error);
  const code = parseContractErrorCode(raw);
  if (code !== null) return CONTRACT_MESSAGES[contract][code] ?? UNKNOWN_ERROR_MESSAGE;

  if (/^wallet not connected$/i.test(raw.trim())) return "Connect your wallet and try again.";
  if (/^(?:network mismatch|signing cancelled):/i.test(raw.trim())) return raw.trim();
  if (
    /\b(?:user|wallet|signer|extension|request)\b.*\b(?:rejected|declined|denied|cancell?ed)\b/i.test(raw) ||
    /\b(?:rejected|declined|denied|cancell?ed)\s+(?:the\s+)?(?:request|transaction|signature|signing|access|message)\b/i.test(raw)
  ) {
    return "The wallet request was cancelled.";
  }
  if (/^(?:failed to fetch|fetch failed|network error)$/i.test(raw.trim())) {
    return "Could not connect. Check your connection and try again.";
  }
  return UNKNOWN_ERROR_MESSAGE;
}

// ---------------------------------------------------------------------------
// Read failures
// ---------------------------------------------------------------------------

/**
 * Why a public read failed, at the level of detail a page can act on:
 *
 * - `not-found`   – the contract answered "no such record", or the id/address in
 *                   the URL cannot exist at all. The link is the problem.
 * - `unavailable` – there was no answer to read: RPC/network failure, a missing
 *                   contract id, or an unreadable read-only source account. The
 *                   link is fine; retrying or fixing configuration helps.
 * - `unknown`     – the contract rejected the call for another reason (e.g. it
 *                   is not initialized); show a safe generic message.
 */
export type ReadFailureKind = "not-found" | "unavailable" | "unknown";

/** A read-only contract call that failed, carrying a machine-readable kind. */
export class ContractReadError extends Error {
  readonly kind: ReadFailureKind;

  constructor(kind: ReadFailureKind, message: string) {
    super(message);
    this.name = "ContractReadError";
    this.kind = kind;
  }
}

/** Failures that mean "no usable answer from the network", not "bad record". */
const UNAVAILABLE_PATTERNS = [
  /failed to fetch/i,
  /fetch failed/i,
  /load failed/i,
  /network ?error/i,
  /timed? ?out|timeout/i,
  /econnrefused|econnreset|enotfound|eai_again|socket hang up/i,
  /connection (?:refused|closed|reset)/i,
  /http (?:408|429|5\d\d)/i,
  /not configured/i,
  // A malformed contract id comes from a bad VITE_*_CONTRACT_ID, not a bad link.
  /invalid contract id/i,
];

/** Failures that mean the id/address the caller asked for cannot exist. */
const INVALID_INPUT_PATTERNS = [
  /unsupported address type/i,
  /invalid address/i,
  /invalid strkey/i,
  /invalid public key/i,
];

/**
 * Classify a failed read without hiding it: contract codes win, then SDK input
 * validation, then transport failures; anything else stays `unknown` so its
 * message is surfaced verbatim.
 */
export function classifyReadFailure(
  error: unknown,
  contract: ContractErrorContract = "escrow",
): ReadFailureKind {
  if (error instanceof ContractReadError) return error.kind;
  const raw = rawMessage(error);

  const code = parseContractErrorCode(raw);
  if (code === 1) return "not-found";
  // NotInitialized means this deployment cannot answer reads yet.
  if (code === (contract === "escrow" ? 12 : 3)) return "unavailable";
  if (code !== null) return "unknown";

  if (INVALID_INPUT_PATTERNS.some((re) => re.test(raw))) return "not-found";
  if (UNAVAILABLE_PATTERNS.some((re) => re.test(raw))) return "unavailable";
  return "unknown";
}

/** Normalize anything a read threw into a `ContractReadError`. */
export function asReadError(
  error: unknown,
  contract: ContractErrorContract = "escrow",
): ContractReadError {
  if (error instanceof ContractReadError) return error;
  return new ContractReadError(classifyReadFailure(error, contract), friendlyError(error, contract));
}

/**
 * User-facing copy for a read failure. `subject` is what could not be read,
 * e.g. "job #12" or "this reputation".
 */
export function describeReadFailure(
  kind: ReadFailureKind,
  subject: string,
): string {
  switch (kind) {
    case "not-found":
      return `Couldn't find ${subject}. It may not exist on this network — check the link.`;
    case "unavailable":
      return `Couldn't reach Stellar to read ${subject}. This is a network or configuration problem, not a bad link — try again.`;
    default:
      return `Reading ${subject} failed for an unexpected reason.`;
  }
}
