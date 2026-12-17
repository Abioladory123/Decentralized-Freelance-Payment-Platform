# Load and Soak Testing (Issue #559)

Reproducible performance tests for the payment-critical paths:

- auth challenge / rate limiting
- job listing and pagination
- escrow receipt
- SSE connections, fanout and reconnect
- indexer event bursts
- webhook fanout and retry
- admin/Prometheus metrics and process resources

No production credentials are needed. The suite uses seeded local data in
PostgreSQL and Node built-ins only (no extra npm dependency).

## Targets and thresholds

| Area | Metric | Initial threshold |
|------|--------|-------------------|
| API | P95 latency | <= 500 ms |
| API | P99 latency | <= 1500 ms |
| API | Error rate (5xx/network) | <= 1% |
| API | Throughput | >= 1 req/s in CI smoke |
| SSE | Connections connect/reconnect | 100% |
| Resources | Backend memory growth during soak | <= 64 MB |
| Resources | Backend open FD growth | <= 100 |
| Indexer | 2,000 synthetic events processed | <= 5 s |
| Webhooks | 50-subscription fanout (20% failure + retry) | <= 10 s, all deliveries attempted |

Thresholds are CLI/env flags so a soak can tighten or relax them explicitly:

- `--p95-ms`, `--p99-ms`, `--max-error-rate`, `--min-rps`,
  `--max-memory-growth-mb`, `--max-fd-growth`
- `MAX_INDEXER_BURST_MS`, `MAX_WEBHOOK_FANOUT_MS`

## Local run

```bash
# 1. Start PostgreSQL and migrate (docker compose or local Postgres)
export DATABASE_URL="postgresql://postgres:postgres@localhost:5432/freelance_stellar"
(cd backend && npx prisma generate && npx prisma migrate deploy)

# 2. Seed deterministic load data
node scripts/load/seed.mjs

# 3. Start the backend (development env, no production creds)
(cd backend && npx tsx src/server.ts)

# 4. API + SSE load/soak (writes load-results/load-report.json)
node scripts/load/run-load-test.mjs \
  --base-url http://localhost:3000 \
  --scenario all --duration 30 --concurrency 20 --sse-connections 50 \
  --jwt-secret "$JWT_SECRET"

# 5. Synthetic indexer burst and webhook fanout/retry
(cd backend && npx tsx ../scripts/load/backend-load.ts)
```

Individual scenarios:

```bash
node scripts/load/run-load-test.mjs --scenario api --duration 15
node scripts/load/run-load-test.mjs --scenario sse --sse-connections 100
```

The harness exits non-zero when a threshold is violated and writes a JSON
artifact with latency percentiles, error rate, throughput, SSE results and
resource deltas (parsed from `/metrics`).

## CI

`.github/workflows/load-test.yml` runs nightly and on demand
(`workflow_dispatch`). It starts a Postgres service, applies migrations, seeds
data, starts the API locally, runs both harnesses, uploads `load-results/*.json`
as an artifact and fails the job when thresholds are breached.

## Baseline results

Baseline thresholds above were chosen for local/CI hardware. Each CI run
records the measured baseline in `load-results/load-report.json` and
`load-results/backend-load-report.json`; download the workflow artifact to
compare runs. Update thresholds only with a recorded artifact that shows the new
baseline.

## Known follow-ups

- Multi-replica/Redis rate-limit store behavior and indexer lag under real
  Soroban RPC traffic need a staging run; this suite intentionally isolates
  deterministic local paths.
- SSE load currently uses a single seeded job; multi-job fanout can be added
  once the baseline is stable.
