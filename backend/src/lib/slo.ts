/**
 * slo.ts
 *
 * Service-level objective (SLO) definitions, lightweight in-memory sample
 * tracking, and threshold evaluation (issue #560).
 *
 * Samples are bounded and contain no user identifiers. They feed Prometheus
 * histograms/counters, the `checkSloAlerts()` webhook alerting path, and the
 * admin SLO summary endpoint. Production dashboards are documented in
 * docs/SLO_MONITORING.md.
 */

export const SLO_DEFINITIONS = [
  {
    id: "api_latency_p95",
    name: "API latency (P95)",
    target: 500,
    unit: "ms",
    direction: "below",
    description: "95th percentile API request duration",
  },
  {
    id: "api_error_rate",
    name: "API 5xx error rate",
    target: 0.01,
    unit: "ratio",
    direction: "below",
    description: "Share of API responses with status >= 500",
  },
  {
    id: "indexer_lag",
    name: "Indexer ledger lag",
    target: 1000,
    unit: "ledgers",
    direction: "below",
    description: "Chain tip ledger minus indexer cursor ledger",
  },
  {
    id: "webhook_failure_rate",
    name: "Webhook delivery failure rate",
    target: 0.05,
    unit: "ratio",
    direction: "below",
    description: "Share of webhook deliveries that failed after retries",
  },
  {
    id: "web_vitals_lcp_p75",
    name: "Browser LCP (P75)",
    target: 2500,
    unit: "ms",
    direction: "below",
    description: "75th percentile Largest Contentful Paint",
  },
  {
    id: "web_vitals_inp_p75",
    name: "Browser INP (P75)",
    target: 200,
    unit: "ms",
    direction: "below",
    description: "75th percentile Interaction to Next Paint",
  },
  {
    id: "web_vitals_cls_p75",
    name: "Browser CLS (P75)",
    target: 0.1,
    unit: "score",
    direction: "below",
    description: "75th percentile Cumulative Layout Shift",
  },
  {
    id: "web_vitals_ttfb_p75",
    name: "Browser TTFB (P75)",
    target: 800,
    unit: "ms",
    direction: "below",
    description: "75th percentile Time to First Byte",
  },
] as const;

export type SloId = (typeof SLO_DEFINITIONS)[number]["id"];

export interface SloSample {
  apiLatencyP95Ms?: number;
  apiErrorRate?: number;
  indexerLagLedgers?: number;
  webhookFailureRate?: number;
  lcpP75Ms?: number;
  inpP75Ms?: number;
  clsP75?: number;
  ttfbP75Ms?: number;
}

export interface SloTargets {
  apiLatencyP95Ms: number;
  apiErrorRate: number;
  indexerLagLedgers: number;
  webhookFailureRate: number;
  lcpP75Ms: number;
  inpP75Ms: number;
  clsP75: number;
  ttfbP75Ms: number;
}

export interface SloBreach {
  id: SloId;
  metric: string;
  observed: number;
  threshold: number;
  unit: string;
  message: string;
}

export function defaultSloTargets(): SloTargets {
  return {
    apiLatencyP95Ms: 500,
    apiErrorRate: 0.01,
    indexerLagLedgers: 1000,
    webhookFailureRate: 0.05,
    lcpP75Ms: 2500,
    inpP75Ms: 200,
    clsP75: 0.1,
    ttfbP75Ms: 800,
  };
}

function percentile(values: number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

// ---------------------------------------------------------------------------
// Bounded rolling sample windows (no identifiers, no PII)
// ---------------------------------------------------------------------------

interface WindowSample {
  at: number;
  value: number;
  failed?: boolean;
}

const WINDOW_MS = 5 * 60 * 1000;
const MAX_SAMPLES = 5000;
const apiSamples: WindowSample[] = [];
const webhookSamples: WindowSample[] = [];
const vitalSamples = new Map<string, WindowSample[]>();
let lastIndexerLag: number | undefined;

function pushSample(list: WindowSample[], sample: WindowSample): void {
  list.push(sample);
  if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES);
}

function prune(list: WindowSample[], now: number): WindowSample[] {
  while (list.length > 0 && now - list[0].at > WINDOW_MS) list.shift();
  return list;
}

/** Reset rolling state; used by tests to isolate cases. */
export function resetSloState(): void {
  apiSamples.length = 0;
  webhookSamples.length = 0;
  vitalSamples.clear();
  lastIndexerLag = undefined;
}

export function recordApiRequestSample(durationMs: number, statusCode: number, now = Date.now()): void {
  pushSample(apiSamples, { at: now, value: durationMs, failed: statusCode >= 500 });
}

export function recordWebhookSample(success: boolean, now = Date.now()): void {
  pushSample(webhookSamples, { at: now, value: success ? 0 : 1, failed: !success });
}

export function recordIndexerLagSample(lag: number): void {
  lastIndexerLag = Math.max(0, lag);
}

export function recordWebVitalSample(metric: string, value: number, now = Date.now()): void {
  const key = metric.toUpperCase();
  let list = vitalSamples.get(key);
  if (!list) {
    list = [];
    vitalSamples.set(key, list);
  }
  pushSample(list, { at: now, value });
}

/** Snapshot the current rolling window as an SLO sample. */
export function getSloSample(now = Date.now()): SloSample {
  const api = prune(apiSamples, now);
  const webhooks = prune(webhookSamples, now);
  const sample: SloSample = {};

  const apiLatency = percentile(api.map((s) => s.value), 95);
  if (apiLatency !== undefined) sample.apiLatencyP95Ms = apiLatency;
  if (api.length > 0) {
    sample.apiErrorRate = api.filter((s) => s.failed).length / api.length;
  }
  if (lastIndexerLag !== undefined) sample.indexerLagLedgers = lastIndexerLag;
  if (webhooks.length > 0) {
    sample.webhookFailureRate = webhooks.filter((s) => s.failed).length / webhooks.length;
  }

  const vital = (metric: string) => {
    const list = vitalSamples.get(metric);
    return list ? percentile(prune(list, now).map((s) => s.value), 75) : undefined;
  };
  const lcp = vital("LCP");
  const inp = vital("INP");
  const cls = vital("CLS");
  const ttfb = vital("TTFB");
  if (lcp !== undefined) sample.lcpP75Ms = lcp;
  if (inp !== undefined) sample.inpP75Ms = inp;
  if (cls !== undefined) sample.clsP75 = cls;
  if (ttfb !== undefined) sample.ttfbP75Ms = ttfb;

  return sample;
}

/** Evaluate a sample against SLO targets. Only defined metrics are checked. */
export function evaluateSloBreaches(
  sample: SloSample,
  targets: Partial<SloTargets> = {},
): SloBreach[] {
  const t = { ...defaultSloTargets(), ...targets };
  const checks: Array<{
    id: SloId;
    metric: string;
    observed: number | undefined;
    threshold: number;
    unit: string;
  }> = [
    { id: "api_latency_p95", metric: "api_latency_p95_ms", observed: sample.apiLatencyP95Ms, threshold: t.apiLatencyP95Ms, unit: "ms" },
    { id: "api_error_rate", metric: "api_error_rate", observed: sample.apiErrorRate, threshold: t.apiErrorRate, unit: "ratio" },
    { id: "indexer_lag", metric: "indexer_lag_ledgers", observed: sample.indexerLagLedgers, threshold: t.indexerLagLedgers, unit: "ledgers" },
    { id: "webhook_failure_rate", metric: "webhook_failure_rate", observed: sample.webhookFailureRate, threshold: t.webhookFailureRate, unit: "ratio" },
    { id: "web_vitals_lcp_p75", metric: "web_vitals_lcp_p75_ms", observed: sample.lcpP75Ms, threshold: t.lcpP75Ms, unit: "ms" },
    { id: "web_vitals_inp_p75", metric: "web_vitals_inp_p75_ms", observed: sample.inpP75Ms, threshold: t.inpP75Ms, unit: "ms" },
    { id: "web_vitals_cls_p75", metric: "web_vitals_cls_p75", observed: sample.clsP75, threshold: t.clsP75, unit: "score" },
    { id: "web_vitals_ttfb_p75", metric: "web_vitals_ttfb_p75_ms", observed: sample.ttfbP75Ms, threshold: t.ttfbP75Ms, unit: "ms" },
  ];

  return checks
    .filter((check): check is typeof check & { observed: number } =>
      check.observed !== undefined && check.observed > check.threshold,
    )
    .map((check) => ({
      id: check.id,
      metric: check.metric,
      observed: check.observed,
      threshold: check.threshold,
      unit: check.unit,
      message: `${check.metric} is ${check.observed}${check.unit === "ratio" ? "" : ` ${check.unit}`} (SLO threshold ${check.threshold}${check.unit === "ratio" ? "" : ` ${check.unit}`})`,
    }));
}
