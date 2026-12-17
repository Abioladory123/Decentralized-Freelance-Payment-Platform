# Web Vitals and API Latency SLO Monitoring (Issue #560)

## What is instrumented

| Signal | Source | Prometheus metric | SLO |
|--------|--------|-------------------|-----|
| API latency | express middleware | `freelance_http_request_duration_seconds` | P95 <= 500 ms |
| API error rate | express middleware | `freelance_http_requests_total{status_code=~"5.."}` | <= 1% |
| Indexer lag | `setIndexerMetrics` / alert check | `freelance_indexer_sync_lag_ledgers` | <= 1000 ledgers |
| Webhook delivery | `deliverWebhookWithRetry` | `freelance_webhook_deliveries_total`, `freelance_webhook_delivery_duration_seconds` | failure rate <= 5% |
| Browser LCP/INP/CLS/TTFB | sampled frontend beacon | `freelance_frontend_web_vitals{metric,route}` | LCP P75 <= 2500 ms, INP P75 <= 200 ms, CLS P75 <= 0.1, TTFB P75 <= 800 ms |
| Browser API timing | `instrumentedFetch` beacon | `freelance_frontend_api_request_duration_seconds`, `freelance_frontend_api_requests_total` | informational + P95 alerting |
| SLO alert outcomes | `checkSloAlerts` | `freelance_slo_alerts_total{slo,outcome}` | dedup/cooldown visibility |

Thresholds are configurable in `backend/.env`:
`API_LATENCY_SLO_MS`, `API_ERROR_RATE_SLO`, `INDEXER_LAG_ALERT_THRESHOLD`,
`WEBHOOK_FAILURE_SLO`, `WEB_VITALS_*_SLO_*`, `SLO_ALERT_COOLDOWN_MS`.

## Privacy and configuration

Frontend telemetry (`frontend/src/lib/webVitals.ts`) is controlled by:

- `VITE_WEB_VITALS_ENABLED` (`true`/`false`; default enabled in production builds)
- `VITE_WEB_VITALS_SAMPLE_RATE` and `VITE_API_TIMING_SAMPLE_RATE` (0..1, default `0.1`)
- `VITE_WEB_VITALS_ENDPOINT` and `VITE_API_TIMING_ENDPOINT` (default derived from `VITE_API_URL`)

Payloads contain only metric name, value, rating, normalized route, navigation
type and an optional correlation id. Query strings, Stellar addresses, long
hex ids and numeric ids are stripped or replaced with `:id` on both the
frontend and backend (`POST /api/telemetry/web-vitals` and
`/api/telemetry/api-timing` reject unknown fields with 400).

`instrumentedFetch` adds an `X-Request-Id` correlation header. The backend
echoes it (`X-Request-Id`) and also sets `X-Trace-Id` from tracing.

## Alerting

`checkSloAlerts()` runs on every indexer poll (and is callable from tests). A
single webhook payload (`event: "slo_alert"`) lists all due breaches.
Repeated breaches for the same SLO are suppressed for `SLO_ALERT_COOLDOWN_MS`
(default 15 minutes); once a breach resolves its dedup state clears so a new
incident alerts immediately. Without `ALERT_WEBHOOK_URL` the breach is still
logged and visible in `freelance_slo_alerts_total`.

Admin summary: `GET /api/admin/indexer/slo` (requires an admin address from
`INDEXER_ADMIN_ADDRESSES`) returns SLO definitions, current rolling-window
sample and thresholds.

## Dashboard and investigation runbook

A Grafana-compatible dashboard skeleton is in
`docs/observability/dashboards/freelance-slo.json`.

1. **API P95 high**: check `freelance_http_request_duration_seconds` by route.
   Compare with DB latency (`/api/admin/db-health`) and RPC health (`/health`).
   If one route dominates, check its query plan and any upstream Soroban calls.
2. **API 5xx rate high**: inspect structured access logs (`event: http_request`)
   filtered by `X-Request-Id`/`traceId`; check `/metrics` for the failing route.
3. **Indexer lag high**: check `/health` indexer state, RPC availability,
   `IndexerDeadLetter` count via `/api/admin/indexer/dead-letters`, and cursor
   row `IndexerCursor("main")`. Replay dead letters after fixing the cause.
4. **Webhook failures high**: inspect `WebhookDelivery` rows with
   `status = PENDING_RETRY` / `DEAD_LETTER`, verify subscriber endpoint and HMAC
   secret, check retry worker logs.
5. **Web Vitals poor on a route**: check the normalized route label in
   `freelance_frontend_web_vitals`; reproduce with browser throttling, inspect
   bundle size and API timings for that route.
6. **Alert noise**: verify `SLO_ALERT_COOLDOWN_MS`; `suppressed` counts in
   `freelance_slo_alerts_total` show dedup working as intended.
