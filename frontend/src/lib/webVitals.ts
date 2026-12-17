/**
 * webVitals.ts
 *
 * Privacy-safe browser performance monitoring (issue #560).
 *
 * - Samples LCP, INP, CLS and TTFB (configurable via VITE_WEB_VITALS_*).
 * - Measures browser-observed API request timing and propagates a correlation
 *   ID (`X-Request-Id`) that the backend echoes.
 * - Never includes PII: payloads are whitelisted fields, route segments that
 *   look like ids/addresses are normalized, and no query strings are sent.
 */

export type WebVitalMetric = "LCP" | "INP" | "CLS" | "TTFB";
export type WebVitalRating = "good" | "needs-improvement" | "poor";

export interface WebVitalPayload {
  metric: WebVitalMetric;
  value: number;
  rating?: WebVitalRating;
  route?: string;
  navigationType?: string;
}

export interface ApiTimingPayload {
  method?: string;
  route: string;
  durationMs: number;
  statusCode?: number;
  ok?: boolean;
  requestId?: string;
}

export interface TelemetryOptions {
  enabled?: boolean;
  endpoint?: string;
  apiTimingEndpoint?: string;
  sampleRate?: number;
  apiSampleRate?: number;
  fetchFn?: typeof fetch;
  sendBeaconFn?: (url: string, data: Blob | string) => boolean;
  random?: () => number;
}

function envNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(1, Math.max(0, parsed));
}

export function resolveTelemetryOptions(overrides: TelemetryOptions = {}): TelemetryOptions {
  const env = import.meta.env;
  const apiBase = env.VITE_API_URL ?? "http://localhost:3000";
  const explicitlyEnabled = env.VITE_WEB_VITALS_ENABLED;
  const enabled =
    overrides.enabled ??
    (explicitlyEnabled === undefined || explicitlyEnabled === ""
      ? Boolean(env.PROD)
      : explicitlyEnabled === "true");
  const sampleRate =
    overrides.sampleRate ?? envNumber(env.VITE_WEB_VITALS_SAMPLE_RATE, 0.1);
  const apiSampleRate =
    overrides.apiSampleRate ??
    envNumber(env.VITE_API_TIMING_SAMPLE_RATE, sampleRate);
  return {
    enabled,
    endpoint: overrides.endpoint ?? (env.VITE_WEB_VITALS_ENDPOINT || `${apiBase}/api/telemetry/web-vitals`),
    apiTimingEndpoint:
      overrides.apiTimingEndpoint ??
      (env.VITE_API_TIMING_ENDPOINT || `${apiBase}/api/telemetry/api-timing`),
    sampleRate,
    apiSampleRate,
    fetchFn: overrides.fetchFn,
    sendBeaconFn: overrides.sendBeaconFn,
    random: overrides.random,
  };
}

/** Deterministic sampling check; rate 0 disables and 1 always samples. */
export function shouldSample(rate: number, random: () => number = Math.random): boolean {
  if (!Number.isFinite(rate) || rate <= 0) return false;
  if (rate >= 1) return true;
  return random() < rate;
}

/** Normalize a URL/path into a bounded route label without identifiers or query strings. */
export function sanitizeRoute(input: string | undefined): string {
  if (!input) return "/";
  let pathname = input;
  try {
    if (/^https?:\/\//i.test(input)) {
      pathname = new URL(input).pathname;
    } else if (typeof window !== "undefined" && window.location) {
      pathname = new URL(input, window.location.origin).pathname;
    }
  } catch {
    pathname = input;
  }
  pathname = pathname.split("?")[0].split("#")[0].trim();
  if (!pathname.startsWith("/")) pathname = `/${pathname}`;
  const segments = pathname.split("/").map((segment) => {
    if (
      /^\d+$/.test(segment) ||
      /^[0-9a-f]{8,}$/i.test(segment) ||
      /^G[A-Z2-7]{20,}$/.test(segment) ||
      /^C[A-Z2-7]{20,}$/.test(segment) ||
      segment.length > 48
    ) {
      return ":id";
    }
    return segment.replace(/[^A-Za-z0-9_.:-]/g, "");
  });
  const normalized = segments.join("/").slice(0, 120);
  return normalized || "/";
}

export function rateVital(metric: WebVitalMetric, value: number): WebVitalRating {
  switch (metric) {
    case "LCP":
      return value <= 2500 ? "good" : value <= 4000 ? "needs-improvement" : "poor";
    case "INP":
      return value <= 200 ? "good" : value <= 500 ? "needs-improvement" : "poor";
    case "CLS":
      return value <= 0.1 ? "good" : value <= 0.25 ? "needs-improvement" : "poor";
    case "TTFB":
      return value <= 800 ? "good" : value <= 1800 ? "needs-improvement" : "poor";
  }
}

export function createWebVitalPayload(
  metric: WebVitalMetric,
  value: number,
  options: { route?: string; navigationType?: string } = {},
): WebVitalPayload {
  return {
    metric,
    value: Number.isFinite(value) ? Number(Math.max(0, value).toFixed(3)) : 0,
    rating: rateVital(metric, value),
    route: sanitizeRoute(options.route),
    ...(options.navigationType
      ? { navigationType: options.navigationType.slice(0, 32) }
      : {}),
  };
}

async function postTelemetry(
  url: string,
  payload: unknown,
  options: TelemetryOptions,
): Promise<boolean> {
  if (!url) return false;
  const body = JSON.stringify(payload);
  try {
    const beacon =
      options.sendBeaconFn ??
      (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function"
        ? navigator.sendBeacon.bind(navigator)
        : undefined);
    if (beacon) {
      const blob = typeof Blob !== "undefined" ? new Blob([body], { type: "application/json" }) : body;
      return beacon(url, blob);
    }
    const fetcher = options.fetchFn ?? fetch;
    await fetcher(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    });
    return true;
  } catch {
    // Telemetry must never break the application.
    return false;
  }
}

/** Report one Web Vital if enabled and selected by sampling. */
export async function reportWebVital(
  metric: WebVitalMetric,
  value: number,
  details: { route?: string; navigationType?: string } = {},
  options: TelemetryOptions = {},
): Promise<boolean> {
  const resolved = resolveTelemetryOptions(options);
  if (!resolved.enabled || !resolved.endpoint) return false;
  if (!shouldSample(resolved.sampleRate ?? 0, resolved.random)) return false;
  return postTelemetry(
    resolved.endpoint,
    createWebVitalPayload(metric, value, details),
    resolved,
  );
}

/** Report browser-observed API timing (sampled, no PII). */
export async function reportApiTiming(
  timing: ApiTimingPayload,
  options: TelemetryOptions = {},
): Promise<boolean> {
  const resolved = resolveTelemetryOptions(options);
  if (!resolved.enabled || !resolved.apiTimingEndpoint) return false;
  if (!shouldSample(resolved.apiSampleRate ?? 0, resolved.random)) return false;
  const safe: ApiTimingPayload = {
    method: timing.method?.toUpperCase().slice(0, 10) ?? "GET",
    route: sanitizeRoute(timing.route),
    durationMs: Number.isFinite(timing.durationMs)
      ? Number(Math.max(0, timing.durationMs).toFixed(3))
      : 0,
    ...(timing.statusCode !== undefined ? { statusCode: timing.statusCode } : {}),
    ...(timing.ok !== undefined ? { ok: timing.ok } : {}),
    ...(timing.requestId ? { requestId: timing.requestId } : {}),
  };
  return postTelemetry(resolved.apiTimingEndpoint, safe, resolved);
}

function withRequestId(init: RequestInit, requestId: string): HeadersInit {
  const headers = new Headers(init.headers);
  if (!headers.has("X-Request-Id")) headers.set("X-Request-Id", requestId);
  return headers;
}

function createRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Fetch wrapper that measures duration and propagates a correlation ID.
 * Existing response/error behaviour is unchanged; telemetry is best effort.
 */
export async function instrumentedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: TelemetryOptions = {},
): Promise<Response> {
  const resolved = resolveTelemetryOptions(options);
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const requestId = createRequestId();
  const method = (init.method ?? (typeof input !== "string" && "method" in input ? input.method : "GET"))
    .toUpperCase();
  const isTelemetry = url.includes("/api/telemetry/");
  const shouldInstrument = Boolean(resolved.enabled) && !isTelemetry;

  const startedAt =
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();

  let response: Response;
  try {
    response = await fetch(
      input,
      shouldInstrument ? { ...init, headers: withRequestId(init, requestId) } : init,
    );
  } catch (error) {
    if (shouldInstrument) {
      const durationMs =
        (typeof performance !== "undefined" && typeof performance.now === "function"
          ? performance.now()
          : Date.now()) - startedAt;
      await reportApiTiming(
        { method, route: url, durationMs, ok: false, requestId },
        resolved,
      );
    }
    throw error;
  }

  if (shouldInstrument) {
    const durationMs =
      (typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now()) - startedAt;
    const responseRequestId = response.headers?.get?.("X-Request-Id") || requestId;
    await reportApiTiming(
      {
        method,
        route: url,
        durationMs,
        statusCode: response.status,
        ok: response.ok,
        requestId: responseRequestId,
      },
      resolved,
    );
  }
  return response;
}

export interface WebVitalsHandle {
  stop: () => void;
}

/**
 * Start browser Web Vitals observers (LCP, INP, CLS, TTFB). Safe no-op when
 * disabled, in SSR, or when PerformanceObserver is unavailable.
 */
export function initWebVitals(options: TelemetryOptions = {}): WebVitalsHandle {
  const resolved = resolveTelemetryOptions(options);
  if (!resolved.enabled) return { stop: () => {} };
  if (typeof window === "undefined" || typeof PerformanceObserver === "undefined") {
    return { stop: () => {} };
  }

  let lcp: number | undefined;
  let inp: number | undefined;
  let cls = 0;
  let sent = false;
  const route = sanitizeRoute(window.location.pathname);
  const navigationType =
    (performance.getEntriesByType?.("navigation")?.[0] as PerformanceNavigationTiming | undefined)
      ?.type ?? undefined;

  const observers: PerformanceObserver[] = [];

  const observe = (type: string, callback: (entry: PerformanceEntry) => void) => {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) callback(entry);
      });
      observer.observe({ type, buffered: true } as PerformanceObserverInit);
      observers.push(observer);
    } catch {
      // Unsupported entry type in this browser.
    }
  };

  observe("largest-contentful-paint", (entry) => {
    lcp = entry.startTime;
  });
  observe("layout-shift", (entry) => {
    const shift = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
    if (!shift.hadRecentInput && typeof shift.value === "number") cls += shift.value;
  });
  observe("event", (entry) => {
    const eventEntry = entry as PerformanceEntry & { duration: number };
    if (Number.isFinite(eventEntry.duration)) {
      inp = Math.max(inp ?? 0, eventEntry.duration);
    }
  });

  // TTFB is available as soon as the navigation timing entry exists.
  const navEntry = performance.getEntriesByType?.("navigation")?.[0] as
    | PerformanceNavigationTiming
    | undefined;
  if (navEntry && Number.isFinite(navEntry.responseStart)) {
    void reportWebVital("TTFB", navEntry.responseStart, { route, navigationType }, resolved);
  }

  const flush = () => {
    if (sent) return;
    sent = true;
    if (lcp !== undefined) void reportWebVital("LCP", lcp, { route, navigationType }, resolved);
    if (inp !== undefined) void reportWebVital("INP", inp, { route, navigationType }, resolved);
    void reportWebVital("CLS", cls, { route, navigationType }, resolved);
    stop();
  };

  const onVisibility = () => {
    if (document.visibilityState === "hidden") flush();
  };
  const stop = () => {
    for (const observer of observers) observer.disconnect();
    observers.length = 0;
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", flush);
  };

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", flush);
  return { stop };
}
