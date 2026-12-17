import { afterEach, describe, expect, it, vi } from "vitest";
import { scValToNative } from "@stellar/stellar-sdk";
import { formatAmount, toBaseUnits } from "./assets";
import {
  fromStroops,
  generateSep0007Uri,
  getTransactionHashFromXdr,
  milestonesToScVal,
  networkPassphrase,
  pollTransaction,
  server,
  toStroops,
  transactionResultCode,
  type MilestoneInput,
} from "./stellar";
import { SubmissionError } from "./errors";

describe("milestonesToScVal", () => {
  it("encodes the known input to the exact XDR the contract expects", () => {
    // Pinned byte-for-byte, and identical to the backend's `escrowArgs`
    // golden: `useEscrow.createAndFund` builds its own `escrow.create` call
    // from this helper, so a key that is reordered or no longer a Symbol
    // round-trips fine here and is rejected on-chain, after the fee is spent.
    const KNOWN_MILESTONES_XDR =
      "AAAAEAAAAAEAAAACAAAAEQAAAAEAAAAEAAAADwAAAAZhbW91bnQAAAAAAAoAAAAAAA" +
      "AAAAAAAAAAAAEsAAAADwAAAAhkZWFkbGluZQAAAAUAAAAAAAAAAAAAAA8AAAAIcmVs" +
      "ZWFzZWQAAAAAAAAAAAAAAA8AAAAPcmVsZWFzZWRfYW1vdW50AAAAAAoAAAAAAAAAAA" +
      "AAAAAAAAAAAAAAEQAAAAEAAAAEAAAADwAAAAZhbW91bnQAAAAAAAoAAAAAAAAAAAAA" +
      "AAAAAAK8AAAADwAAAAhkZWFkbGluZQAAAAUAAAAAZVPxAAAAAA8AAAAIcmVsZWFzZW" +
      "QAAAAAAAAAAAAAAA8AAAAPcmVsZWFzZWRfYW1vdW50AAAAAAoAAAAAAAAAAAAAAAAA" +
      "AAAA";

    const input: MilestoneInput[] = [
      { amount: 300n, deadline: 0n },
      { amount: 700n, deadline: 1_700_000_000n },
    ];

    expect(milestonesToScVal(input).toXDR("base64")).toBe(KNOWN_MILESTONES_XDR);
  });

  it("round-trips milestones with the contract's field names", () => {
    const input: MilestoneInput[] = [
      { amount: 300n, deadline: 0n },
      { amount: 700n, deadline: 1_700_000_000n },
    ];

    const decoded = scValToNative(milestonesToScVal(input)) as Array<
      Record<string, unknown>
    >;

    expect(decoded).toHaveLength(2);
    expect(Object.keys(decoded[0]).sort()).toEqual([
      "amount",
      "deadline",
      "released",
      "released_amount",
    ]);
    expect(decoded[0]).toEqual({
      amount: 300n,
      released: false,
      released_amount: 0n,
      deadline: 0n,
    });
    expect(decoded[1]).toEqual({
      amount: 700n,
      released: false,
      released_amount: 0n,
      deadline: 1_700_000_000n,
    });
  });

  it("encodes an empty list as an empty vector", () => {
    expect(scValToNative(milestonesToScVal([]))).toEqual([]);
  });
});

describe("stroop conversion", () => {
  // Issue #45: `toStroops`/`fromStroops` used to reimplement the fixed 1e7
  // case. They now delegate to the single implementation in `lib/assets.ts`,
  // and these assertions pin that they stay identical to it.
  it("matches the shared base-unit helpers across a range of values", () => {
    for (const units of ["0", "1", "1.5", "0.1", "0.3", "123.456789", "2"]) {
      expect(toStroops(units)).toBe(toBaseUnits(units, 7));
    }
    for (const stroops of [0n, 1n, 15_000_000n, 3_000_000n]) {
      expect(fromStroops(stroops)).toBe(formatAmount(stroops, 7));
    }
  });

  it("converts exactly, without a multiply-then-round that a float could skew", () => {
    expect(toStroops("1.5")).toBe(15_000_000n);
    expect(toStroops("0.1")).toBe(1_000_000n);
    expect(fromStroops(15_000_000n)).toBe("1.5");
    expect(fromStroops(toStroops("0.1"))).toBe("0.1");
  });
});

describe("SEP-0007 URI and transaction hash helpers (issue #312)", () => {
  it("generates a valid web+stellar:tx URI", () => {
    const uri = generateSep0007Uri("AAAAtestxdr==", {
      pubkey: "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B",
      callback: "url:https://api.example.com/tx",
    });

    expect(uri).toContain("web+stellar:tx?");
    expect(uri).toContain("xdr=AAAAtestxdr%3D%3D");
    expect(uri).toContain("pubkey=GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B");
    expect(uri).toContain("callback=url%3Ahttps%3A%2F%2Fapi.example.com%2Ftx");
  });

  it("handles non-XDR strings safely in getTransactionHashFromXdr without throwing", () => {
    expect(getTransactionHashFromXdr("not-an-xdr-string")).toBeNull();
    expect(getTransactionHashFromXdr("")).toBeNull();
  });
});

describe("SEP-0007 URI compatibility (issue #507)", () => {
  it("includes the active network passphrase and optional wallet metadata", () => {
    const uri = generateSep0007Uri("XDRBODY", {
      pubkey: "GPUBLICKEY",
      callback: "url:https://api.example.com/callback",
      returnUrl: "https://app.example.com/jobs/1",
      msg: "Release milestone",
      originDomain: "app.example.com",
    });
    const params = new URL(uri.replace("web+stellar:", "https://stellar/")).searchParams;

    expect(uri.startsWith("web+stellar:tx?")).toBe(true);
    expect(params.get("xdr")).toBe("XDRBODY");
    expect(params.get("pubkey")).toBe("GPUBLICKEY");
    expect(params.get("network_passphrase")).toBe(networkPassphrase);
    expect(params.get("callback")).toBe("url:https://api.example.com/callback");
    expect(params.get("return_url")).toBe("https://app.example.com/jobs/1");
    expect(params.get("msg")).toBe("Release milestone");
    expect(params.get("origin_domain")).toBe("app.example.com");
  });

  it("defaults the network passphrase and allows explicit overrides", () => {
    const defaultUri = generateSep0007Uri("XDR");
    const defaultParams = new URL(
      defaultUri.replace("web+stellar:", "https://stellar/"),
    ).searchParams;
    expect(defaultParams.get("network_passphrase")).toBe(networkPassphrase);
    const customUri = generateSep0007Uri("XDR", {
      networkPassphrase: "Public Global Stellar Network ; September 2015",
    });
    expect(customUri).toContain("network_passphrase=Public");
  });
});

describe("transaction result code helper (issue #507, #508)", () => {
  it("extracts the result switch name from base64 result XDR", () => {
    expect(transactionResultCode("AAAAAAAAAGT/////AAAAAAAAAAA=")).toBe("txFailed");
    expect(transactionResultCode(null)).toBeNull();
    expect(transactionResultCode("not-xdr")).toBeNull();
  });
});

describe("pollTransaction reliability (issue #507, #508)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries NOT_FOUND with exponential backoff until success", async () => {
    vi.useFakeTimers();
    const getTransaction = vi
      .spyOn(server, "getTransaction")
      .mockResolvedValueOnce({ status: "NOT_FOUND" } as never)
      .mockResolvedValueOnce({ status: "NOT_FOUND" } as never)
      .mockResolvedValueOnce({ status: "SUCCESS" } as never);

    const pending = pollTransaction("HASH", 5, 100, {
      backoffFactor: 2,
      maxDelayMs: 300,
    });
    const settled = pending.then((r) => r.status);

    await vi.advanceTimersByTimeAsync(0);
    expect(getTransaction).toHaveBeenCalledTimes(1);
    expect(typeof pending).toBe("object");

    await vi.advanceTimersByTimeAsync(99);
    expect(getTransaction).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(getTransaction).toHaveBeenCalledTimes(2);

    // Second wait doubled to 200ms.
    await vi.advanceTimersByTimeAsync(199);
    expect(getTransaction).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(getTransaction).toHaveBeenCalledTimes(3);
    await expect(settled).resolves.toBe("SUCCESS");
  });

  it("throws a retryable poll-timeout when the overall deadline is exceeded", async () => {
    vi.useFakeTimers();
    vi.spyOn(server, "getTransaction").mockResolvedValue({ status: "NOT_FOUND" } as never);

    const pending = pollTransaction("HASH", 10, 100, {
      backoffFactor: 2,
      timeoutMs: 250,
    });
    const outcome = pending.then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(300);
    const error = await outcome;
    expect(error).toBeInstanceOf(SubmissionError);
    expect((error as SubmissionError).kind).toBe("poll-timeout");
    expect((error as SubmissionError).retryable).toBe(true);
  });

  it("cancels pending waits with AbortSignal and leaves no timers behind", async () => {
    vi.useFakeTimers();
    vi.spyOn(server, "getTransaction").mockResolvedValue({ status: "NOT_FOUND" } as never);
    const controller = new AbortController();
    const pending = pollTransaction("HASH", 5, 1000, { signal: controller.signal });
    const outcome = pending.then(
      () => null,
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    const error = await outcome;
    expect((error as Error).name).toBe("AbortError");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries transient RPC failures and reports a classified network error if they persist", async () => {
    const getTransaction = vi
      .spyOn(server, "getTransaction")
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValueOnce({ status: "SUCCESS" } as never);
    await expect(
      pollTransaction("HASH", 3, 0, { backoffFactor: 1, maxDelayMs: 0 }),
    ).resolves.toMatchObject({ status: "SUCCESS" });
    expect(getTransaction).toHaveBeenCalledTimes(2);

    vi.spyOn(server, "getTransaction").mockRejectedValue(new Error("413 payload too large"));
    const error = await pollTransaction("HASH", 2, 0, {
      backoffFactor: 1,
      maxDelayMs: 0,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SubmissionError);
    expect((error as SubmissionError).kind).toBe("network");
    expect((error as SubmissionError).hash).toBe("HASH");
  });
});
