import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWebVitalPayload,
  instrumentedFetch,
  rateVital,
  reportApiTiming,
  reportWebVital,
  resolveTelemetryOptions,
  sanitizeRoute,
  shouldSample,
} from "./webVitals";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("web vitals privacy and helpers (issue #560)", () => {
  it("normalizes routes and strips queries, ids and Stellar addresses", () => {
    expect(sanitizeRoute("/jobs/123?token=secret")).toBe("/jobs/:id");
    expect(sanitizeRoute("https://app.example.com/profile/GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUV?x=1")).toBe(
      "/profile/:id",
    );
    expect(sanitizeRoute("/profile/0123456789abcdef0123456789abcdef")).toBe("/profile/:id");
    expect(sanitizeRoute("")).toBe("/");
  });

  it("samples deterministically and supports 0/1 boundary rates", () => {
    expect(shouldSample(0, () => 0)).toBe(false);
    expect(shouldSample(1, () => 0.99)).toBe(true);
    expect(shouldSample(0.25, () => 0.2)).toBe(true);
    expect(shouldSample(0.25, () => 0.3)).toBe(false);
    expect(shouldSample(Number.NaN, () => 0)).toBe(false);
  });

  it("builds a whitelisted payload with no extra/PII fields", () => {
    const payload = createWebVitalPayload("LCP", 2400.12345, {
      route: "/jobs/123?secret=abc",
      navigationType: "navigate",
    });
    expect(payload).toEqual({
      metric: "LCP",
      value: 2400.123,
      rating: "good",
      route: "/jobs/:id",
      navigationType: "navigate",
    });
    expect(Object.keys(payload).sort()).toEqual(
      ["metric", "navigationType", "rating", "route", "value"].sort(),
    );
    expect(rateVital("CLS", 0.3)).toBe("poor");
    expect(rateVital("INP", 350)).toBe("needs-improvement");
    expect(rateVital("TTFB", 1900)).toBe("poor");
  });
});

describe("telemetry reporting", () => {
  it("is disabled by default in tests unless configured", async () => {
    const fetchMock = vi.fn();
    expect(resolveTelemetryOptions().enabled).toBe(false);
    const sent = await reportWebVital("LCP", 1000, {}, { fetchFn: fetchMock as unknown as typeof fetch });
    expect(sent).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips reports when sampling returns false", async () => {
    const fetchMock = vi.fn();
    const sent = await reportWebVital(
      "CLS",
      0.05,
      {},
      {
        enabled: true,
        endpoint: "https://api.example.com/api/telemetry/web-vitals",
        sampleRate: 0.5,
        random: () => 0.9,
        fetchFn: fetchMock as unknown as typeof fetch,
      },
    );
    expect(sent).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts a sanitized Web Vital payload with keepalive", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const sent = await reportWebVital(
      "INP",
      180,
      { route: "/jobs/42?email=user@example.com", navigationType: "navigate" },
      {
        enabled: true,
        endpoint: "https://api.example.com/api/telemetry/web-vitals",
        sampleRate: 1,
        fetchFn: fetchMock as unknown as typeof fetch,
      },
    );
    expect(sent).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.example.com/api/telemetry/web-vitals");
    expect(init.method).toBe("POST");
    expect(init.keepalive).toBe(true);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ metric: "INP", value: 180, rating: "good", route: "/jobs/:id" });
    expect(JSON.stringify(body)).not.toContain("email");
    expect(JSON.stringify(body)).not.toContain("example.com");
  });

  it("uses sendBeacon when available", async () => {
    const beacon = vi.fn().mockReturnValue(true);
    const sent = await reportWebVital(
      "TTFB",
      300,
      { route: "/" },
      {
        enabled: true,
        endpoint: "https://api.example.com/api/telemetry/web-vitals",
        sampleRate: 1,
        sendBeaconFn: beacon,
      },
    );
    expect(sent).toBe(true);
    expect(beacon).toHaveBeenCalledTimes(1);
    expect(beacon.mock.calls[0][0]).toBe("https://api.example.com/api/telemetry/web-vitals");
  });

  it("reports API timing with normalized route and correlation id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const sent = await reportApiTiming(
      {
        method: "post",
        route: "https://api.example.com/api/jobs/987?secret=1",
        durationMs: 123.456,
        statusCode: 201,
        ok: true,
        requestId: "req-12345678",
      },
      {
        enabled: true,
        apiTimingEndpoint: "https://api.example.com/api/telemetry/api-timing",
        apiSampleRate: 1,
        fetchFn: fetchMock as unknown as typeof fetch,
      },
    );
    expect(sent).toBe(true);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(body).toEqual({
      method: "POST",
      route: "/api/jobs/:id",
      durationMs: 123.456,
      statusCode: 201,
      ok: true,
      requestId: "req-12345678",
    });
    expect(body).not.toHaveProperty("email");
  });
});

describe("instrumentedFetch", () => {
  it("does not alter requests when telemetry is disabled", async () => {
    const response = new Response("ok", { status: 200 });
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const init: RequestInit = { method: "GET" };
    const res = await instrumentedFetch("http://localhost:3000/api/jobs", init, { enabled: false });
    expect(res).toBe(response);
    expect(fetchMock).toHaveBeenCalledWith("http://localhost:3000/api/jobs", init);
  });

  it("adds X-Request-Id and reports timing/status when enabled", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Request-Id")).toBeTruthy();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "X-Request-Id": "server-echo-123" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const telemetryFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));

    const res = await instrumentedFetch(
      "http://localhost:3000/api/jobs/55?token=secret",
      { method: "GET" },
      {
        enabled: true,
        apiTimingEndpoint: "http://localhost:3000/api/telemetry/api-timing",
        apiSampleRate: 1,
        fetchFn: telemetryFetch as unknown as typeof fetch,
      },
    );
    expect(res.status).toBe(200);
    // Allow the awaited telemetry report to run.
    await Promise.resolve();
    expect(telemetryFetch).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(telemetryFetch.mock.calls[0][1].body));
    expect(payload.route).toBe("/api/jobs/:id");
    expect(payload.statusCode).toBe(200);
    expect(payload.ok).toBe(true);
    expect(payload.requestId).toBe("server-echo-123");
    expect(JSON.stringify(payload)).not.toContain("secret");
  });

  it("reports failed network calls and rethrows", async () => {
    const error = new Error("network down");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));
    const telemetryFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await expect(
      instrumentedFetch(
        "http://localhost:3000/api/users/GABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
        { method: "GET" },
        {
          enabled: true,
          apiTimingEndpoint: "http://localhost:3000/api/telemetry/api-timing",
          apiSampleRate: 1,
          fetchFn: telemetryFetch as unknown as typeof fetch,
        },
      ),
    ).rejects.toBe(error);
    expect(telemetryFetch).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(telemetryFetch.mock.calls[0][1].body));
    expect(payload.ok).toBe(false);
    expect(payload.route).toBe("/api/users/:id");
  });
});
