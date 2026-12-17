import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { checkSloAlerts, resetSloAlertState, type SloAlertPayload } from "../lib/alerts";
import {
  evaluateSloBreaches,
  getSloSample,
  recordApiRequestSample,
  recordIndexerLagSample,
  recordWebVitalSample,
  recordWebhookSample,
  resetSloState,
  SLO_DEFINITIONS,
} from "../lib/slo";
import { sanitizeVitalRoute } from "../routes/telemetry";

describe("SLO evaluation and sample tracking (issue #560)", () => {
  beforeEach(() => {
    resetSloState();
    resetSloAlertState();
  });

  it("defines measurable targets for API, indexer, webhooks and Web Vitals", () => {
    const ids = SLO_DEFINITIONS.map((slo) => slo.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "api_latency_p95",
        "api_error_rate",
        "indexer_lag",
        "webhook_failure_rate",
        "web_vitals_lcp_p75",
        "web_vitals_inp_p75",
        "web_vitals_cls_p75",
        "web_vitals_ttfb_p75",
      ]),
    );
  });

  it("returns no breaches when samples are within targets", () => {
    expect(
      evaluateSloBreaches({
        apiLatencyP95Ms: 120,
        apiErrorRate: 0.001,
        indexerLagLedgers: 20,
        webhookFailureRate: 0,
        lcpP75Ms: 1200,
        inpP75Ms: 80,
        clsP75: 0.02,
        ttfbP75Ms: 200,
      }),
    ).toEqual([]);
  });

  it("evaluates each breached metric against its threshold", () => {
    const breaches = evaluateSloBreaches({
      apiLatencyP95Ms: 750,
      apiErrorRate: 0.04,
      indexerLagLedgers: 1500,
      webhookFailureRate: 0.2,
      lcpP75Ms: 5000,
      inpP75Ms: 400,
      clsP75: 0.3,
      ttfbP75Ms: 1200,
    });
    expect(breaches.map((breach) => breach.id).sort()).toEqual(
      [
        "api_error_rate",
        "api_latency_p95",
        "indexer_lag",
        "webhook_failure_rate",
        "web_vitals_cls_p75",
        "web_vitals_inp_p75",
        "web_vitals_lcp_p75",
        "web_vitals_ttfb_p75",
      ].sort(),
    );
  });

  it("aggregates rolling samples without storing user identifiers", () => {
    const now = Date.now();
    recordApiRequestSample(100, 200, now);
    recordApiRequestSample(300, 200, now);
    recordApiRequestSample(900, 500, now);
    recordWebhookSample(true, now);
    recordWebhookSample(false, now);
    recordIndexerLagSample(42);
    recordWebVitalSample("LCP", 2000, now);
    recordWebVitalSample("LCP", 3000, now);

    const sample = getSloSample(now);
    expect(sample.apiErrorRate).toBeCloseTo(1 / 3);
    expect(sample.apiLatencyP95Ms).toBeGreaterThanOrEqual(300);
    expect(sample.webhookFailureRate).toBe(0.5);
    expect(sample.indexerLagLedgers).toBe(42);
    expect(sample.lcpP75Ms).toBe(3000);
    expect(Object.keys(sample)).not.toEqual(expect.arrayContaining(["user", "address"]));
  });
});

describe("SLO alert delivery, dedup and cooldown (issue #560)", () => {
  beforeEach(() => {
    resetSloAlertState();
  });

  function mockWebhook() {
    const payloads: SloAlertPayload[] = [];
    const fetchFn = vi.fn(async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (init?.body) payloads.push(JSON.parse(String(init.body)) as SloAlertPayload);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    return { fetchFn, payloads };
  }

  it("does not send an alert when no SLO is breached", async () => {
    const { fetchFn, payloads } = mockWebhook();
    const status = await checkSloAlerts({
      sample: { apiLatencyP95Ms: 100, apiErrorRate: 0 },
      webhookUrl: "https://alerts.example.com/hook",
      fetchFn,
      log: () => {},
    });
    expect(status.breaches).toEqual([]);
    expect(status.alertsSent).toEqual([]);
    expect(payloads).toHaveLength(0);
  });

  it("sends a webhook on breach and suppresses duplicates during cooldown", async () => {
    const { fetchFn, payloads } = mockWebhook();
    const base = Date.parse("2026-12-16T00:00:00Z");
    const options = {
      sample: { apiLatencyP95Ms: 900, lcpP75Ms: 4200 },
      webhookUrl: "https://alerts.example.com/hook",
      cooldownMs: 60_000,
      fetchFn,
      log: () => {},
    };

    const first = await checkSloAlerts({ ...options, now: base });
    expect(first.sent.map((b) => b.id).sort()).toEqual(["api_latency_p95", "web_vitals_lcp_p75"]);
    expect(first.suppressed).toEqual([]);
    expect(first.alertsSent).toEqual(["https://alerts.example.com/hook"]);
    expect(payloads).toHaveLength(1);
    expect(payloads[0].event).toBe("slo_alert");
    expect(payloads[0].type).toBe("SLO_BREACH");
    expect(payloads[0].details.breaches).toHaveLength(2);

    const second = await checkSloAlerts({ ...options, now: base + 10_000 });
    expect(second.sent).toEqual([]);
    expect(second.suppressed).toHaveLength(2);
    expect(second.alertsSent).toEqual([]);
    expect(payloads).toHaveLength(1);

    const third = await checkSloAlerts({ ...options, now: base + 61_000 });
    expect(third.sent).toHaveLength(2);
    expect(payloads).toHaveLength(2);
  });

  it("clears dedup state once a breach resolves", async () => {
    const { fetchFn, payloads } = mockWebhook();
    const base = Date.parse("2026-12-16T00:00:00Z");
    const common = {
      webhookUrl: "https://alerts.example.com/hook",
      cooldownMs: 60_000,
      fetchFn,
      log: () => {},
    };

    await checkSloAlerts({ ...common, sample: { apiErrorRate: 0.02 }, now: base });
    const resolved = await checkSloAlerts({ ...common, sample: { apiErrorRate: 0.001 }, now: base + 1_000 });
    expect(resolved.resolved).toEqual(["api_error_rate"]);
    const again = await checkSloAlerts({ ...common, sample: { apiErrorRate: 0.02 }, now: base + 2_000 });
    expect(again.sent).toHaveLength(1);
    expect(payloads).toHaveLength(2);
  });
});

describe("Web Vitals telemetry endpoint (issue #560)", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const { createApp } = await import("../app");
    const app = await createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it("normalizes route identifiers in telemetry labels", () => {
    expect(sanitizeVitalRoute("/jobs/123?email=a@b.com")).toBe("/jobs/:id");
    expect(sanitizeVitalRoute("/profile/GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUV")).toBe(
      "/profile/:id",
    );
  });

  it("accepts a valid Web Vital and exposes it in Prometheus metrics", async () => {
    const res = await fetch(`${baseUrl}/api/telemetry/web-vitals`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ metric: "LCP", value: 1800, rating: "good", route: "/jobs/42" }),
    });
    expect(res.status).toBe(204);

    const metrics = await fetch(`${baseUrl}/metrics`);
    const text = await metrics.text();
    expect(text).toContain("freelance_frontend_web_vitals");
    expect(text).toContain('metric="LCP"');
    expect(text).toContain('route="/jobs/:id"');
    expect(text).not.toContain('route="/jobs/42"');
  });

  it("rejects payloads with unknown fields so PII cannot ride along", async () => {
    const res = await fetch(`${baseUrl}/api/telemetry/web-vitals`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ metric: "CLS", value: 0.05, email: "user@example.com" }),
    });
    expect(res.status).toBe(400);
  });

  it("accepts API timing telemetry and records metrics", async () => {
    const res = await fetch(`${baseUrl}/api/telemetry/api-timing`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        method: "GET",
        route: "/api/jobs/99",
        durationMs: 150,
        statusCode: 200,
        ok: true,
        requestId: "req-12345678",
      }),
    });
    expect(res.status).toBe(204);
    const metrics = await fetch(`${baseUrl}/metrics`);
    const text = await metrics.text();
    expect(text).toContain("freelance_frontend_api_request_duration_seconds");
    expect(text).toContain('route="/api/jobs/:id"');
  });
});
