import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_BASE_URL,
  SESSION_RECOVERY_TIMEOUT_MS,
  authenticate,
  authTokenStorageKey,
  clearAuthToken,
  fetchMessages,
  fetchUnreadCounts,
  getCachedAuthToken,
  logoutAndClearAuth,
  onSessionExpired,
  rejectSessionExpired,
  resolveSessionExpired,
  type SessionExpiredRequest,
} from "./api";

afterEach(() => {
  rejectSessionExpired("test cleanup");
  clearAuthToken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const authHeader = (init?: RequestInit): string | null => {
  const headers = init?.headers;
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get("Authorization");
  if (Array.isArray(headers)) {
    const entry = headers.find(([key]) => key.toLowerCase() === "authorization");
    return entry ? entry[1] : null;
  }
  return (headers as Record<string, string>).Authorization ?? null;
};

describe("fetchWithAuth concurrent 401 recovery (issue #505)", () => {
  it("broadcasts one recovery to all concurrent 401s and resolves every caller", async () => {
    const listener = vi.fn((_request: SessionExpiredRequest) => {});
    const unsubscribe = onSessionExpired(listener);

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (authHeader(init) === "Bearer fresh-token") {
        return jsonResponse({ total: 2, byJob: [] });
      }
      return jsonResponse({ error: "unauthorized" }, 401);
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = [
      fetchUnreadCounts("stale-1"),
      fetchUnreadCounts("stale-2"),
      fetchUnreadCounts("stale-3"),
    ];

    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ url: expect.stringContaining("/api/messages/unread") }),
    );

    await resolveSessionExpired("fresh-token");
    const results = await Promise.all(pending);
    expect(results).toEqual([
      { total: 2, byJob: [] },
      { total: 2, byJob: [] },
      { total: 2, byJob: [] },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    unsubscribe();
  });

  it("allows mixed success and failure without ceasing to settle other callers", async () => {
    const listener = vi.fn((_request: SessionExpiredRequest) => {});
    const unsubscribe = onSessionExpired(listener);

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (authHeader(init) !== "Bearer fresh-token") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      if (url.includes("/api/messages/job-fail")) {
        return jsonResponse({ error: "server exploded" }, 500);
      }
      return jsonResponse([{ id: "m1", body: "hi" }]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const ok = fetchMessages("job-ok", "stale");
    const bad = fetchMessages("job-fail", "stale");
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));

    await resolveSessionExpired("fresh-token");
    await expect(ok).resolves.toEqual([{ id: "m1", body: "hi" }]);
    await expect(bad).rejects.toThrow(/HTTP 500/);
    unsubscribe();
  });

  it("settles every caller with the recovery error when the user rejects recovery", async () => {
    const listener = vi.fn((_request: SessionExpiredRequest) => {});
    const unsubscribe = onSessionExpired(listener);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401)),
    );

    const first = fetchUnreadCounts("stale-1");
    const second = fetchUnreadCounts("stale-2");
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));

    rejectSessionExpired("Session dismissed");
    await expect(first).rejects.toThrow("Session dismissed");
    await expect(second).rejects.toThrow("Session dismissed");
    unsubscribe();
  });

  it("times out every pending caller instead of leaving promises hanging", async () => {
    vi.useFakeTimers();
    const listener = vi.fn((_request: SessionExpiredRequest) => {});
    const unsubscribe = onSessionExpired(listener);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401)),
    );

    const first = fetchUnreadCounts("stale-1");
    const second = fetchUnreadCounts("stale-2");
    const firstOutcome = first.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    const secondOutcome = second.then(
      () => "resolved",
      (error: Error) => error.message,
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SESSION_RECOVERY_TIMEOUT_MS);

    await expect(firstOutcome).resolves.toMatch(/timed out/i);
    await expect(secondOutcome).resolves.toMatch(/timed out/i);
    unsubscribe();
  });

  it("does not loop when a retried request also returns 401", async () => {
    const listener = vi.fn((_request: SessionExpiredRequest) => {});
    const unsubscribe = onSessionExpired(listener);
    const fetchMock = vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401));
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetchUnreadCounts("stale");
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    await resolveSessionExpired("still-stale");

    await expect(pending).rejects.toThrow(/HTTP 401/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("rejects pending 401 callers when auth is cleared (logout)", async () => {
    const listener = vi.fn((_request: SessionExpiredRequest) => {});
    const unsubscribe = onSessionExpired(listener);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/users/logout")) return jsonResponse({ ok: true });
      void init;
      return jsonResponse({ error: "unauthorized" }, 401);
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetchUnreadCounts("stale");
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));

    await logoutAndClearAuth();
    await expect(pending).rejects.toThrow(/signed out/i);
    unsubscribe();
  });
});

describe("auth token cache and logout revocation (issue #506)", () => {
  it("persists the token in sessionStorage and clears it with backend logout", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/api/users/challenge")) return jsonResponse({ nonce: "nonce-1" });
      if (url.includes("/api/users/auth")) return jsonResponse({ token: "jwt-1" });
      if (url === `${API_BASE_URL}/api/users/logout`) {
        expect(authHeader(init)).toBe("Bearer jwt-1");
        return jsonResponse({ ok: true });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const token = await authenticate("GADDR1", async () => "signature");
    expect(token).toBe("jwt-1");
    expect(sessionStorage.getItem(authTokenStorageKey("GADDR1"))).toBe("jwt-1");
    expect(getCachedAuthToken("GADDR1")).toBe("jwt-1");

    await logoutAndClearAuth();
    expect(sessionStorage.getItem(authTokenStorageKey("GADDR1"))).toBeNull();
    expect(getCachedAuthToken("GADDR1")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      `${API_BASE_URL}/api/users/logout`,
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer jwt-1" }),
      }),
    );
  });

  it("clears every address token and notification storage key on full logout", async () => {
    sessionStorage.setItem(authTokenStorageKey("GADDR1"), "token-1");
    sessionStorage.setItem(authTokenStorageKey("GADDR2"), "token-2");
    sessionStorage.setItem("unrelated_key", "keep-me");
    const revoked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === `${API_BASE_URL}/api/users/logout`) {
          revoked.push(authHeader(init) ?? "");
          return jsonResponse({ ok: true });
        }
        return jsonResponse({}, 404);
      }),
    );

    await logoutAndClearAuth();

    expect(revoked.sort()).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(sessionStorage.getItem(authTokenStorageKey("GADDR1"))).toBeNull();
    expect(sessionStorage.getItem(authTokenStorageKey("GADDR2"))).toBeNull();
    expect(sessionStorage.getItem("unrelated_key")).toBe("keep-me");
    expect(getCachedAuthToken("GADDR1")).toBeNull();
    expect(getCachedAuthToken("GADDR2")).toBeNull();
  });

  it("still clears local auth state when the backend logout call fails", async () => {
    sessionStorage.setItem(authTokenStorageKey("GADDR1"), "token-1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "down" }, 503)),
    );

    await expect(logoutAndClearAuth()).resolves.toBeUndefined();
    expect(getCachedAuthToken("GADDR1")).toBeNull();
    expect(sessionStorage.getItem(authTokenStorageKey("GADDR1"))).toBeNull();
  });

  it("cancels an in-flight authentication when auth is cleared", async () => {
    let releaseAuth!: (response: Response) => void;
    let authWaiting = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/api/users/challenge")) return jsonResponse({ nonce: "nonce" });
        if (url.includes("/api/users/auth")) {
          return new Promise<Response>((resolve) => {
            releaseAuth = resolve;
            authWaiting = true;
          });
        }
        return jsonResponse({}, 404);
      }),
    );

    const pending = authenticate("GADDR1", async () => "signature");
    await vi.waitFor(() => expect(authWaiting).toBe(true));
    clearAuthToken();
    releaseAuth(jsonResponse({ token: "late-token" }));

    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(getCachedAuthToken("GADDR1")).toBeNull();
  });
});
