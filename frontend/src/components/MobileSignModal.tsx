/**
 * MobileSignModal.tsx
 *
 * Fallback signing modal supporting SEP-0007 (web+stellar: URI scheme) and QR codes (issue #312).
 * Enables users on mobile or desktop to sign transactions using mobile wallets (LOBSTR, Solar, etc.)
 * and polls the Stellar ledger for confirmation.
 *
 * Polling is a small explicit state machine (waiting → pending → success /
 * failed / timeout / error) with cancellation on unmount, surfaced RPC errors
 * and result codes, a manual retry for confirmation and a copyable tx hash.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { xdr as stellarXdr } from "@stellar/stellar-sdk";
import QrCode from "./QrCode";
import { generateSep0007Uri, getTransactionHashFromXdr, pollTransaction } from "../lib/stellar";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useOptionalWallet } from "../hooks/wallet-context";
import { copyText } from "../lib/clipboard";

interface MobileSignModalProps {
  xdr: string;
  onClose: () => void;
  onConfirmed?: (hash: string) => void;
}

type SignStatus = "waiting" | "pending" | "success" | "failed" | "timeout" | "error";

const POLL_TIMEOUT_MS = 2 * 60 * 1000;

function decodeResultCode(result: unknown): string | null {
  if (!result) return null;
  try {
    let decoded: unknown = result;
    if (typeof result === "string") {
      decoded = stellarXdr.TransactionResult.fromXDR(result, "base64");
    }
    const holder = decoded as {
      result?: () => { switch?: () => { name?: string } };
    };
    if (typeof holder?.result !== "function") return null;
    const code = holder.result().switch?.().name;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

function failureCode(response: unknown): string | null {
  if (!response || typeof response !== "object") return null;
  const holder = response as Record<string, unknown>;
  if (typeof holder.resultCode === "string") return holder.resultCode;
  if (typeof holder.resultXdr === "string") {
    return decodeResultCode(holder.resultXdr);
  }
  if (holder.resultXdr) return decodeResultCode(holder.resultXdr);
  return null;
}

export default function MobileSignModal({ xdr, onClose, onConfirmed }: MobileSignModalProps) {
  const modalRef = useRef<HTMLDivElement>(null);
  const wallet = useOptionalWallet();
  const [status, setStatus] = useState<SignStatus>("waiting");
  const [statusText, setStatusText] = useState("Waiting for mobile wallet signature…");
  const [confirmedHash, setConfirmedHash] = useState<string | null>(null);
  const [failureDetail, setFailureDetail] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState(false);
  const onConfirmedRef = useRef(onConfirmed);
  const onCloseRef = useRef(onClose);
  onConfirmedRef.current = onConfirmed;
  onCloseRef.current = onClose;

  useFocusTrap({
    containerRef: modalRef,
    isOpen: true,
    onEscape: onClose,
  });

  const uri = generateSep0007Uri(xdr, {
    pubkey: wallet?.publicKey ?? undefined,
  });
  const txHash = getTransactionHashFromXdr(xdr);

  useEffect(() => {
    if (!txHash) {
      setStatus("error");
      setStatusText("Could not determine the transaction hash from this transaction.");
      return;
    }

    const controller = new AbortController();
    let active = true;
    setConfirmedHash(null);
    setFailureDetail(null);
    setCopied(false);
    setStatus("waiting");
    setStatusText("Waiting for mobile wallet signature…");

    pollTransaction(txHash, 40, 2000, {
      backoffFactor: 1.5,
      maxDelayMs: 10000,
      timeoutMs: POLL_TIMEOUT_MS,
      signal: controller.signal,
    })
      .then((res) => {
        if (!active) return;
        if (res.status === "SUCCESS") {
          setStatus("success");
          setConfirmedHash(txHash);
          setStatusText("Transaction confirmed on ledger!");
          onConfirmedRef.current?.(txHash);
          return;
        }
        if (res.status === "FAILED") {
          const code = failureCode(res);
          setStatus("failed");
          setFailureDetail(code ? `Result code: ${code}` : null);
          setStatusText(
            code
              ? `Transaction failed on-chain (${code}).`
              : "Transaction failed on-chain.",
          );
          return;
        }
        if (res.status === "NOT_FOUND") {
          setStatus("pending");
          setStatusText("Transaction is still pending on the network.");
          return;
        }
        setStatus("pending");
        setStatusText("Transaction sent; waiting for ledger confirmation…");
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        if (error instanceof Error && error.name === "AbortError") return;
        const kind =
          error && typeof error === "object" && "kind" in error
            ? (error as { kind?: string }).kind
            : undefined;
        const message =
          error instanceof Error ? error.message : String(error);
        if (kind === "poll-timeout" || /not confirmed|timed out/i.test(message)) {
          setStatus("timeout");
          setFailureDetail("The network did not confirm this transaction in time.");
          setStatusText(
            "Confirmation timed out. Check your wallet transaction history before retrying.",
          );
          return;
        }
        setStatus("error");
        setFailureDetail(message);
        setStatusText(`Could not check transaction confirmation: ${message}`);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [txHash, attempt]);

  const retryPolling = useCallback(() => {
    if (!txHash) return;
    setAttempt((value) => value + 1);
  }, [txHash]);

  const copyHash = useCallback(async () => {
    if (!txHash) return;
    const ok = await copyText(txHash);
    setCopied(ok);
  }, [txHash]);

  const isTerminalFailure =
    status === "failed" || status === "timeout" || status === "error";

  return (
    <div
      ref={modalRef}
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mobile-sign-title"
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: "rgba(0, 0, 0, 0.6)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: "1rem",
      }}
    >
      <div
        className="modal-card"
        style={{
          background: "var(--card-bg, #1e293b)",
          color: "var(--text, #f8fafc)",
          borderRadius: "0.75rem",
          padding: "1.5rem",
          maxWidth: "420px",
          width: "100%",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.5)",
          textAlign: "center",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
          <h3 id="mobile-sign-title" style={{ margin: 0, fontSize: "1.25rem" }}>
            Sign on Mobile (SEP-0007)
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            style={{
              background: "none",
              border: "none",
              fontSize: "1.25rem",
              cursor: "pointer",
              color: "inherit",
            }}
          >
            ✕
          </button>
        </div>

        <p style={{ fontSize: "0.9rem", color: "var(--text-muted, #94a3b8)", marginBottom: "1.25rem" }}>
          Scan the QR code with a Stellar mobile wallet (e.g., LOBSTR, Solar) or tap below to open your mobile wallet.
        </p>

        <div
          style={{
            display: "flex",
            justifyContent: "center",
            padding: "1rem",
            background: "#ffffff",
            borderRadius: "0.5rem",
            margin: "0 auto 1.25rem auto",
            width: "fit-content",
          }}
        >
          <QrCode value={uri} label="SEP-0007 Transaction Signing QR" size={180} />
        </div>

        {txHash && (
          <div style={{ marginBottom: "0.75rem", fontSize: "0.8rem" }}>
            <span style={{ wordBreak: "break-all" }}>Transaction hash: {txHash}</span>{" "}
            <button type="button" onClick={() => void copyHash()}>
              {copied ? "Copied" : "Copy transaction hash"}
            </button>
          </div>
        )}

        <div style={{ marginBottom: "1.25rem" }}>
          <a
            href={uri}
            className="button"
            style={{
              display: "inline-block",
              width: "100%",
              padding: "0.6rem 1rem",
              textAlign: "center",
              borderRadius: "0.5rem",
              background: "#3b82f6",
              color: "#ffffff",
              textDecoration: "none",
              fontWeight: 500,
              boxSizing: "border-box",
            }}
          >
            Open in Mobile Wallet
          </a>
        </div>

        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          style={{
            fontSize: "0.85rem",
            padding: "0.5rem",
            borderRadius: "0.375rem",
            background:
              status === "success"
                ? "rgba(34, 197, 94, 0.2)"
                : isTerminalFailure
                  ? "rgba(239, 68, 68, 0.2)"
                  : "rgba(148, 163, 184, 0.1)",
            color: status === "success" ? "#4ade80" : isTerminalFailure ? "#f87171" : "inherit",
          }}
        >
          {status === "success" ? "✓ " : status === "failed" || status === "timeout" || status === "error" ? "⚠ " : "⏳ "}
          {statusText}
          {failureDetail && (
            <div style={{ marginTop: "0.35rem", fontSize: "0.78rem" }}>{failureDetail}</div>
          )}
          {status === "success" && confirmedHash && (
            <div style={{ marginTop: "0.35rem", fontSize: "0.78rem" }}>
              Confirmed in transaction {confirmedHash}.
            </div>
          )}
        </div>

        {isTerminalFailure && (
          <button
            type="button"
            onClick={retryPolling}
            style={{
              marginTop: "0.75rem",
              padding: "0.5rem 0.9rem",
              borderRadius: "0.375rem",
              border: "1px solid currentColor",
              background: "transparent",
              color: "inherit",
              cursor: "pointer",
            }}
          >
            Retry confirmation check
          </button>
        )}
      </div>
    </div>
  );
}
