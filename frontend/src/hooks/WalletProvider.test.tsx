import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WalletProvider } from "./WalletProvider";
import { useWallet } from "./wallet-context";

// Hoisted so the vi.mock factory below can reference them.
const h = vi.hoisted(() => {
  const freighter = {
    id: "freighter",
    name: "Freighter",
    installUrl: "https://www.freighter.app/",
    isAvailable: vi.fn(async () => true),
    connect: vi.fn(async () => "GFREIGHTER"),
    signTransaction: vi.fn(async () => "SIGNED-XDR"),
    signMessage: vi.fn(async () => "SIGNED-MESSAGE"),
    getNetwork: vi.fn(async () => "Test SDF Network ; September 2015"),
    canVerifyNetwork: true,
    subscribe: vi.fn(),
  };
  const lobstr = {
    id: "lobstr",
    name: "LOBSTR",
    installUrl: "https://lobstr.co/signer-extension/",
    isAvailable: vi.fn(async () => false),
    connect: vi.fn(async () => "GLOBSTR"),
    signTransaction: vi.fn(async () => "LOBSTR-XDR"),
    signMessage: vi.fn(async () => "LOBSTR-MESSAGE"),
    canVerifyNetwork: false,
    subscribe: vi.fn(),
  };
  return { freighter, lobstr, wallets: [freighter, lobstr] };
});

vi.mock("../lib/stellar", () => ({
  networkPassphrase: "Test SDF Network ; September 2015",
}));

vi.mock("../lib/wallets", () => ({
  getWallet: (id: string) => h.wallets.find((wallet) => wallet.id === id),
  detectWallets: async () =>
    Promise.all(
      h.wallets.map(async (adapter) => ({
        adapter,
        available: await adapter.isAvailable(),
      })),
    ),
}));

/** Small consumer that exposes context state and actions as buttons. */
function Harness() {
  const {
    publicKey,
    connecting,
    walletId,
    connect,
    disconnect,
    sign,
    signMessage,
    error,
    networkMismatch,
  } = useWallet();
  const [signError, setSignError] = useState("none");
  return (
    <div>
      <p>account:{publicKey ?? "none"}</p>
      <p>wallet:{walletId ?? "none"}</p>
      <p>connecting:{connecting ? "yes" : "no"}</p>
      <p>error:{error ?? "none"}</p>
      <p>networkMismatch:{networkMismatch ? "yes" : "no"}</p>
      <p>signError:{signError}</p>
      <button onClick={() => void connect()}>open picker</button>
      <button onClick={() => void connect("freighter")}>connect freighter</button>
      <button onClick={() => void connect("lobstr")}>connect lobstr</button>
      <button onClick={() => void disconnect()}>disconnect</button>
      <button
        onClick={() =>
          void sign("UNSIGNED").then(
            (x) => alert(x),
            (e: unknown) => setSignError(e instanceof Error ? e.message : String(e)),
          )
        }
      >
        sign
      </button>
      <button onClick={() => void signMessage("hello").then((x) => alert(x), () => {})}>
        sign message
      </button>
    </div>
  );
}

function renderProvider() {
  return render(
    <WalletProvider>
      <Harness />
    </WalletProvider>,
  );
}

beforeEach(() => {
  h.freighter.isAvailable.mockReset();
  h.freighter.isAvailable.mockResolvedValue(true);
  h.freighter.connect.mockReset();
  h.freighter.connect.mockResolvedValue("GFREIGHTER");
  h.freighter.signTransaction.mockReset();
  h.freighter.signTransaction.mockResolvedValue("SIGNED-XDR");
  h.freighter.signMessage.mockReset();
  h.freighter.signMessage.mockResolvedValue("SIGNED-MESSAGE");
  h.freighter.getNetwork.mockReset();
  h.freighter.getNetwork.mockResolvedValue("Test SDF Network ; September 2015");
  h.freighter.subscribe.mockReset();
  h.freighter.subscribe.mockReturnValue(() => {});
  h.lobstr.isAvailable.mockReset();
  h.lobstr.isAvailable.mockResolvedValue(false);
  h.lobstr.connect.mockReset();
  h.lobstr.connect.mockResolvedValue("GLOBSTR");
  h.lobstr.signTransaction.mockReset();
  h.lobstr.signTransaction.mockResolvedValue("LOBSTR-XDR");
  h.lobstr.subscribe.mockReset();
  h.lobstr.subscribe.mockReturnValue(() => {});
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("WalletProvider", () => {
  it("opens the picker when connecting without a wallet and connects the chosen one", async () => {
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "open picker" }));
    await screen.findByRole("dialog", { name: "Connect a wallet" });

    // The installed wallet is a connect button; the missing one links to install.
    await screen.findByRole("button", { name: "Connect Freighter" });
    expect(screen.getByRole("link", { name: "Install LOBSTR" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Connect Freighter" }));

    await screen.findByText("account:GFREIGHTER");
    expect(screen.getByText("wallet:freighter")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(h.freighter.connect).toHaveBeenCalledTimes(1);
  });

  it("closes the picker without connecting when dismissed", async () => {
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "open picker" }));
    await screen.findByRole("dialog", { name: "Connect a wallet" });
    fireEvent.click(screen.getByRole("button", { name: "Close wallet picker" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("account:none")).toBeTruthy();
    expect(h.freighter.connect).not.toHaveBeenCalled();
  });

  it("connects a wallet directly when an id is given", async () => {
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "connect freighter" }));

    await screen.findByText("account:GFREIGHTER");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("reports an install hint when the selected wallet is missing", async () => {
    h.freighter.isAvailable.mockResolvedValue(false);
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "connect freighter" }));

    await screen.findByText(/Freighter is not installed/);
    expect(screen.getByText("account:none")).toBeTruthy();
  });

  it("routes signing through the connected adapter with the network passphrase", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "connect freighter" }));
    await screen.findByText("account:GFREIGHTER");

    fireEvent.click(screen.getByRole("button", { name: "sign" }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("SIGNED-XDR"));
    expect(h.freighter.signTransaction).toHaveBeenCalledWith("UNSIGNED", {
      networkPassphrase: "Test SDF Network ; September 2015",
      address: "GFREIGHTER",
    });

    fireEvent.click(screen.getByRole("button", { name: "sign message" }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("SIGNED-MESSAGE"));
    expect(h.freighter.signMessage).toHaveBeenCalledWith("hello", "GFREIGHTER");
    alertSpy.mockRestore();
  });

  it("revokes the backend session and clears stored tokens on disconnect", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "connect freighter" }));
    await screen.findByText("account:GFREIGHTER");
    sessionStorage.setItem("auth_token_GFREIGHTER", "jwt-token-1");

    fireEvent.click(screen.getByRole("button", { name: "disconnect" }));

    await screen.findByText("account:none");
    expect(sessionStorage.getItem("auth_token_GFREIGHTER")).toBeNull();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/users/logout"),
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ Authorization: "Bearer jwt-token-1" }),
        }),
      ),
    );
  });

  it("purges the previous account session and re-checks network on account switch", async () => {
    let handlers: {
      onAccountChanged: (address: string | null) => void;
      onDisconnect: () => void;
      onNetworkChanged?: (passphrase: string) => void;
    } | null = null;
    h.freighter.subscribe.mockImplementation((next) => {
      handlers = next;
      return () => {};
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "connect freighter" }));
    await screen.findByText("account:GFREIGHTER");
    sessionStorage.setItem("auth_token_GFREIGHTER", "old-account-token");
    await waitFor(() => expect(handlers).not.toBeNull());

    act(() => {
      handlers?.onAccountChanged("GNEWACCOUNT");
    });

    await screen.findByText("account:GNEWACCOUNT");
    expect(sessionStorage.getItem("auth_token_GFREIGHTER")).toBeNull();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/users/logout"),
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer old-account-token" }),
        }),
      ),
    );
    expect(h.freighter.getNetwork).toHaveBeenCalled();
  });

  it("disconnects when the wallet extension reports a disconnect event", async () => {
    let handler: (() => void) | null = null;
    h.freighter.subscribe.mockImplementation((next) => {
      handler = next.onDisconnect;
      return () => {};
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "connect freighter" }));
    await screen.findByText("account:GFREIGHTER");
    await waitFor(() => expect(handler).not.toBeNull());

    act(() => {
      handler?.();
    });

    await screen.findByText("account:none");
    expect(screen.getByText("wallet:none")).toBeTruthy();
  });

  it("blocks Freighter signing when the wallet is on the wrong network", async () => {
    h.freighter.getNetwork.mockResolvedValue("Public Global Stellar Network ; September 2015");
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "connect freighter" }));
    await screen.findByText("account:GFREIGHTER");
    await screen.findByText("networkMismatch:yes");

    fireEvent.click(screen.getByRole("button", { name: "sign" }));
    await screen.findByText(/Network mismatch/);
    expect(h.freighter.signTransaction).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("requires explicit confirmation before LOBSTR signing because it cannot verify its network", async () => {
    h.lobstr.isAvailable.mockResolvedValue(true);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "connect lobstr" }));
    await screen.findByText("account:GLOBSTR");

    fireEvent.click(screen.getByRole("button", { name: "sign" }));
    await screen.findByText(/Signing cancelled/);
    expect(confirmSpy).toHaveBeenCalled();
    expect(h.lobstr.signTransaction).not.toHaveBeenCalled();

    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "sign" }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("LOBSTR-XDR"));
    expect(h.lobstr.signTransaction).toHaveBeenCalled();
  });
});
