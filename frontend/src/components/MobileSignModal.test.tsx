import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen, cleanup, act, waitFor, fireEvent } from "@testing-library/react";
import MobileSignModal from "./MobileSignModal";
import * as stellar from "../lib/stellar";
import { SubmissionError } from "../lib/errors";

vi.mock("../lib/stellar", () => ({
  generateSep0007Uri: (xdr: string) => `web+stellar:tx?xdr=${encodeURIComponent(xdr)}`,
  getTransactionHashFromXdr: () => "mocked-hash-12345",
  pollTransaction: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MobileSignModal (issue #312, #260)", () => {
  it("renders mobile signing modal with SEP-0007 link and QR code", () => {
    vi.mocked(stellar.pollTransaction).mockImplementation(() => new Promise(() => {}));
    const onClose = vi.fn();

    render(<MobileSignModal xdr="test-unsigned-xdr" onClose={onClose} />);

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("Sign on Mobile (SEP-0007)")).toBeTruthy();
    expect(screen.getByLabelText(/QR code for SEP-0007 Transaction Signing QR/i)).toBeTruthy();

    const link = screen.getByRole("link", { name: "Open in Mobile Wallet" }) as HTMLAnchorElement;
    expect(link.href).toBe("web+stellar:tx?xdr=test-unsigned-xdr");
  });

  it("calls onClose when close button is clicked", () => {
    vi.mocked(stellar.pollTransaction).mockImplementation(() => new Promise(() => {}));
    const onClose = vi.fn();

    render(<MobileSignModal xdr="test-unsigned-xdr" onClose={onClose} />);

    const closeBtn = screen.getByRole("button", { name: "Close modal" });
    act(() => {
      closeBtn.click();
    });

    expect(onClose).toHaveBeenCalled();
  });

  it("closes when Escape key is pressed", () => {
    vi.mocked(stellar.pollTransaction).mockImplementation(() => new Promise(() => {}));
    const onClose = vi.fn();

    render(<MobileSignModal xdr="test-unsigned-xdr" onClose={onClose} />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("traps focus within the modal", () => {
    vi.mocked(stellar.pollTransaction).mockImplementation(() => new Promise(() => {}));
    render(<MobileSignModal xdr="test-unsigned-xdr" onClose={vi.fn()} />);

    const closeBtn = screen.getByRole("button", { name: "Close modal" });
    const link = screen.getByRole("link", { name: "Open in Mobile Wallet" });

    // Initial focus on close button
    expect(document.activeElement).toBe(closeBtn);

    link.focus();
    expect(document.activeElement).toBe(link);

    // Tab on last focusable wraps to close button
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab on close button wraps to link
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(link);
  });

  it("polls for transaction confirmation and triggers onConfirmed on success, announcing via aria-live", async () => {
    type PollResult = Awaited<ReturnType<typeof stellar.pollTransaction>>;
    let resolvePoll: (val: PollResult) => void = () => {};
    vi.mocked(stellar.pollTransaction).mockImplementation(
      () => new Promise((resolve) => (resolvePoll = resolve)),
    );

    const onConfirmed = vi.fn();
    const onClose = vi.fn();

    render(
      <MobileSignModal
        xdr="test-unsigned-xdr"
        onClose={onClose}
        onConfirmed={onConfirmed}
      />,
    );

    const statusRegion = screen.getByRole("status");
    expect(statusRegion).toBeDefined();
    expect(statusRegion.getAttribute("aria-live")).toBe("polite");
    expect(screen.getByText(/Waiting for mobile wallet signature/i)).toBeTruthy();

    act(() => {
      resolvePoll({ status: "SUCCESS" } as PollResult);
    });

    await waitFor(() => {
      expect(screen.getByText(/Transaction confirmed on ledger!/i)).toBeTruthy();
    });

    expect(onConfirmed).toHaveBeenCalledWith("mocked-hash-12345");
  });

  it("surfaces on-chain failure result codes and lets the user retry polling", async () => {
    type PollResult = Awaited<ReturnType<typeof stellar.pollTransaction>>;
    vi.mocked(stellar.pollTransaction)
      .mockResolvedValueOnce({
        status: "FAILED",
        resultXdr: "AAAAAAAAAGT/////AAAAAAAAAAA=",
      } as unknown as PollResult)
      .mockResolvedValueOnce({ status: "SUCCESS" } as PollResult);

    render(<MobileSignModal xdr="test-unsigned-xdr" onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(/Transaction failed on-chain \(txFailed\)/i)).toBeTruthy();
    });
    expect(screen.getByRole("status").textContent).toContain("txFailed");

    fireEvent.click(screen.getByRole("button", { name: /Retry confirmation check/i }));
    await waitFor(() => {
      expect(screen.getByText(/Transaction confirmed on ledger!/i)).toBeTruthy();
    });
    expect(stellar.pollTransaction).toHaveBeenCalledTimes(2);
  });

  it("shows a timeout state with failure guidance and retry instead of swallowing it", async () => {
    vi.mocked(stellar.pollTransaction).mockRejectedValueOnce(
      new SubmissionError("poll-timeout", "did not confirm in time", {
        retryable: true,
        hash: "mocked-hash-12345",
      }),
    );

    render(<MobileSignModal xdr="test-unsigned-xdr" onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(/Confirmation timed out/i)).toBeTruthy();
    });
    const status = screen.getByRole("status");
    expect(status.textContent).toMatch(/wallet transaction history/i);
    expect(screen.getByRole("button", { name: /Retry confirmation check/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy transaction hash/i })).toBeTruthy();
  });

  it("surfaces RPC errors from polling", async () => {
    vi.mocked(stellar.pollTransaction).mockRejectedValueOnce(new Error("RPC 503 overloaded"));

    render(<MobileSignModal xdr="test-unsigned-xdr" onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("RPC 503 overloaded");
    });
    expect(screen.getByRole("button", { name: /Retry confirmation check/i })).toBeTruthy();
  });

  it("aborts polling on unmount and passes polling options", async () => {
    let receivedSignal: AbortSignal | undefined;
    vi.mocked(stellar.pollTransaction).mockImplementation(
      (_hash, _attempts, _delay, options) => {
        receivedSignal = options?.signal;
        return new Promise(() => {});
      },
    );

    const { unmount } = render(<MobileSignModal xdr="test-unsigned-xdr" onClose={vi.fn()} />);
    expect(stellar.pollTransaction).toHaveBeenCalledWith(
      "mocked-hash-12345",
      40,
      2000,
      expect.objectContaining({
        backoffFactor: 1.5,
        timeoutMs: expect.any(Number),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(receivedSignal?.aborted).toBe(false);
    unmount();
    expect(receivedSignal?.aborted).toBe(true);
  });
});
