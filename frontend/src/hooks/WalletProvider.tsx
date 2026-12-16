/**
 * WalletProvider.tsx
 *
 * Provides the connected wallet state to the app, using the adapters in
 * `lib/wallets.ts`. See `wallet-context.ts` for the context object and the
 * `useWallet` hook.
 *
 * Calling `connect()` without a wallet id opens `WalletPicker` and resolves with
 * the chosen wallet's public key, so every "Connect" button in the app gets the
 * picker for free. Passing an id connects that wallet directly.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { networkPassphrase } from "../lib/stellar";
import { getWallet, type WalletAdapter, type WalletId } from "../lib/wallets";
import { logoutAndClearAuth } from "../lib/api";
import WalletPicker from "../components/WalletPicker";
import { WalletContext } from "./wallet-context";

const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

const NETWORK_MISMATCH_MESSAGE =
  "Network mismatch: switch your wallet to the network this app uses before signing.";
const UNVERIFIED_NETWORK_MESSAGE =
  "Signing cancelled: confirm your wallet network before signing.";

export function WalletProvider({ children }: { children: ReactNode }) {
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [walletId, setWalletId] = useState<WalletId | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [networkMismatch, setNetworkMismatch] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Mirrors publicKey for event listeners without forcing them to resubscribe.
  const publicKeyRef = useRef<string | null>(null);
  // Resolver for the `connect()` call that opened the picker.
  const pickerResolver = useRef<((key: string | null) => void) | null>(null);

  /** Warn when the wallet is configured for a different network than the app. */
  const checkNetworkMatch = useCallback(async (id: WalletId | null) => {
    const adapter = id ? getWallet(id) : undefined;
    if (!adapter?.getNetwork || adapter.canVerifyNetwork === false) {
      // Wallets that don't expose their network can't be checked here.
      setNetworkMismatch(false);
      return;
    }
    try {
      const walletPassphrase = await adapter.getNetwork();
      setNetworkMismatch(walletPassphrase !== networkPassphrase);
    } catch {
      // If we can't get the network, assume there's no mismatch; signing will
      // require explicit confirmation instead of trusting this result.
      setNetworkMismatch(false);
    }
  }, []);

  /** Reject signing when the wallet is necessarily on the wrong network. */
  const ensureNetworkIsSafe = useCallback(
    async (adapter: WalletAdapter): Promise<void> => {
      if (adapter.canVerifyNetwork && adapter.getNetwork) {
        try {
          const walletPassphrase = await adapter.getNetwork();
          if (walletPassphrase !== networkPassphrase) {
            setNetworkMismatch(true);
            throw new Error(NETWORK_MISMATCH_MESSAGE);
          }
          setNetworkMismatch(false);
          return;
        } catch (e) {
          if (e instanceof Error && e.message === NETWORK_MISMATCH_MESSAGE) {
            throw e;
          }
          // The adapter could not report its network (e.g. older extension):
          // fall through to explicit confirmation rather than signing blindly.
          setNetworkMismatch(false);
        }
      }

      const confirmed =
        typeof window !== "undefined" &&
        typeof window.confirm === "function" &&
        window.confirm(
          `${adapter.name} cannot verify which Stellar network it is set to. ` +
            "Confirm that your wallet is set to the same network as this app before signing.",
        );
      if (!confirmed) throw new Error(UNVERIFIED_NETWORK_MESSAGE);
    },
    [],
  );

  /** Connect a specific wallet adapter and store the resulting account. */
  const connectWallet = useCallback(
    async (id: WalletId): Promise<string | null> => {
      setConnecting(true);
      setError(null);
      try {
        const adapter = getWallet(id);
        if (!adapter) throw new Error(`Unsupported wallet: ${id}`);
        if (!(await adapter.isAvailable())) {
          throw new Error(
            `${adapter.name} is not installed. Install it from ${adapter.installUrl}`,
          );
        }
        const key = await adapter.connect();
        if (publicKeyRef.current && publicKeyRef.current !== key) {
          // Account/wallet switch: revoke the previous session and purge caches.
          await logoutAndClearAuth();
        }
        publicKeyRef.current = key;
        setPublicKey(key);
        setWalletId(id);
        await checkNetworkMatch(id);
        return key;
      } catch (e) {
        setError(errorMessage(e));
        return null;
      } finally {
        setConnecting(false);
      }
    },
    [checkNetworkMatch],
  );

  const connect = useCallback(
    (id?: WalletId): Promise<string | null> => {
      if (id) return connectWallet(id);
      // A previous picker request is superseded by this one.
      pickerResolver.current?.(null);
      setPickerOpen(true);
      return new Promise<string | null>((resolve) => {
        pickerResolver.current = resolve;
      });
    },
    [connectWallet],
  );

  const selectWallet = useCallback(
    (id: WalletId) => {
      const resolve = pickerResolver.current;
      pickerResolver.current = null;
      setPickerOpen(false);
      void connectWallet(id).then((key) => resolve?.(key));
    },
    [connectWallet],
  );

  const closePicker = useCallback(() => {
    setPickerOpen(false);
    const resolve = pickerResolver.current;
    pickerResolver.current = null;
    resolve?.(null);
  }, []);

  const disconnect = useCallback(async () => {
    publicKeyRef.current = null;
    setPublicKey(null);
    setWalletId(null);
    setError(null);
    setNetworkMismatch(false);
    // Clears memory + sessionStorage tokens and pending 401 prompts synchronously,
    // then awaits best-effort backend revocation of the captured tokens.
    await logoutAndClearAuth();
  }, []);

  const handleAccountChanged = useCallback(
    async (nextKey: string | null, id: WalletId | null) => {
      if (!nextKey) {
        await disconnect();
        return;
      }
      if (nextKey === publicKeyRef.current) {
        await checkNetworkMatch(id);
        return;
      }
      // Purge the old account's session before adopting the new address.
      const revocation = logoutAndClearAuth();
      publicKeyRef.current = nextKey;
      setPublicKey(nextKey);
      setWalletId(id);
      setError(null);
      await Promise.allSettled([revocation, checkNetworkMatch(id)]);
    },
    [disconnect, checkNetworkMatch],
  );

  const sign = useCallback(
    async (xdr: string) => {
      const adapter = walletId ? getWallet(walletId) : undefined;
      if (!adapter) throw new Error("Connect a wallet first");
      await ensureNetworkIsSafe(adapter);
      return adapter.signTransaction(xdr, {
        networkPassphrase,
        address: publicKeyRef.current ?? undefined,
      });
    },
    [walletId, ensureNetworkIsSafe],
  );

  const signMessage = useCallback(
    async (message: string) => {
      const adapter = walletId ? getWallet(walletId) : undefined;
      if (!adapter) throw new Error("Connect a wallet first");
      if (!adapter.signMessage) {
        throw new Error(`${adapter.name} can't sign messages`);
      }
      return adapter.signMessage(message, publicKeyRef.current ?? undefined);
    },
    [walletId],
  );

  // Subscribe to wallet account/network/disconnect events when exposed.
  useEffect(() => {
    if (!publicKey || !walletId) return;
    const adapter = getWallet(walletId);
    if (!adapter?.subscribe) return;
    try {
      return adapter.subscribe({
        onAccountChanged: (nextKey) => {
          void handleAccountChanged(nextKey, walletId);
        },
        onDisconnect: () => {
          void disconnect();
        },
        onNetworkChanged: (passphrase) => {
          setNetworkMismatch(passphrase !== networkPassphrase);
        },
      });
    } catch {
      return undefined;
    }
  }, [publicKey, walletId, handleAccountChanged, disconnect]);

  // Re-check the network when the user switches it in the wallet and comes back.
  useEffect(() => {
    if (!publicKey) return;

    const handleFocus = () => {
      void checkNetworkMatch(walletId);
    };

    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [publicKey, walletId, checkNetworkMatch]);

  const value = useMemo(
    () => ({
      publicKey,
      connecting,
      error,
      networkMismatch,
      walletId,
      connect,
      disconnect,
      sign,
      signMessage,
    }),
    [
      publicKey,
      connecting,
      error,
      networkMismatch,
      walletId,
      connect,
      disconnect,
      sign,
      signMessage,
    ],
  );

  return (
    <WalletContext.Provider value={value}>
      {children}
      <WalletPicker open={pickerOpen} onSelect={selectWallet} onClose={closePicker} />
    </WalletContext.Provider>
  );
}
