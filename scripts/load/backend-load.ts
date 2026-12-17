/**
 * Synthetic indexer burst + webhook fanout/retry load harness (issue #559).
 *
 * Run with backend dependencies:
 *   cd backend && npx tsx ../scripts/load/backend-load.ts
 *
 * No chain, credentials or external network are required: the HTTP receiver
 * runs on localhost, indexer events are synthetic, and webhook stores are
 * in-memory.
 */
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

process.env.NODE_ENV ??= "test";
process.env.DATABASE_URL ??= "postgresql://postgres:postgres@localhost:5432/freelance_stellar";
process.env.JWT_SECRET ??= "load_test_secret_that_is_at_least_32_chars_long!";
process.env.SOROBAN_RPC_URL ??= "https://soroban-testnet.stellar.org";

const EVENT_COUNT = Number(process.env.LOAD_EVENTS ?? 2000);
const WEBHOOK_SUBSCRIPTIONS = Number(process.env.LOAD_WEBHOOK_SUBSCRIPTIONS ?? 50);
const WEBHOOK_FAILURE_RATE = Number(process.env.LOAD_WEBHOOK_FAILURE_RATE ?? 0.2);
const MAX_INDEXER_MS = Number(process.env.MAX_INDEXER_BURST_MS ?? 5000);
const MAX_WEBHOOK_MS = Number(process.env.MAX_WEBHOOK_FANOUT_MS ?? 10000);

async function main() {
  const { processContractEvents } = await import("../../backend/src/indexer");
  const { dispatchWebhooksForEvent } = await import("../../backend/src/lib/webhooks");

  // --- Indexer event burst ------------------------------------------------
  const events = Array.from({ length: EVENT_COUNT }, (_, index) => ({
    id: `load-event-${index}`,
    ledger: 1000 + Math.floor(index / 10),
  }));
  let dispatchCount = 0;
  const source = {
    getLatestLedger: async () => 5000,
    getEvents: async (request: { startLedger?: number; cursor?: string }) => {
      if (request.startLedger !== undefined || request.cursor === undefined) {
        return { events: events.slice(0, 100), latestLedger: 5000 };
      }
      const match = /load-event-(\d+)/.exec(request.cursor);
      const next = match ? Number(match[1]) + 1 : events.length;
      return { events: events.slice(next, next + 100), latestLedger: 5000 };
    },
  };
  let cursorValue = 900;
  const cursor = {
    get: async () => cursorValue,
    set: async (ledger: number) => {
      cursorValue = ledger;
    },
  };
  const indexerStarted = performance.now();
  await processContractEvents(
    source as any,
    cursor,
    ["CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM"],
    async () => {
      dispatchCount++;
    },
    async () => {},
  );
  const indexerMs = performance.now() - indexerStarted;

  // --- Webhook fanout + retry --------------------------------------------
  let received = 0;
  const receiver = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received++;
      const shouldFail = received % Math.max(2, Math.round(1 / WEBHOOK_FAILURE_RATE)) === 0;
      if (shouldFail) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "simulated failure" }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const address = receiver.address();
  if (!address || typeof address === "string") throw new Error("receiver did not bind");
  const receiverUrl = `http://127.0.0.1:${address.port}/hook`;

  const subscriptions = Array.from({ length: WEBHOOK_SUBSCRIPTIONS }, (_, index) => ({
    id: `sub-${index}`,
    url: receiverUrl,
    secret: "load-test-secret-123456",
    events: ["*"],
    isActive: true,
  }));
  let pendingRetries = 0;
  const store = {
    webhookSubscription: {
      findMany: async () => subscriptions,
    },
    webhookDelivery: {
      create: async () => {
        pendingRetries++;
        return { id: `delivery-${pendingRetries}` };
      },
    },
  };

  const webhookStarted = performance.now();
  await dispatchWebhooksForEvent(
    "load.test",
    { synthetic: true },
    store as any,
    {
      maxRetries: 2,
      initialDelayMs: 1,
      backoffFactor: 1,
      sleepFn: async () => {},
    },
  );
  const webhookMs = performance.now() - webhookStarted;
  await new Promise<void>((resolve) => receiver.close(() => resolve()));

  const violations: string[] = [];
  if (dispatchCount !== EVENT_COUNT) {
    violations.push(`indexer dispatched ${dispatchCount}/${EVENT_COUNT} events`);
  }
  if (indexerMs > MAX_INDEXER_MS) violations.push(`indexer burst took ${indexerMs.toFixed(0)}ms > ${MAX_INDEXER_MS}ms`);
  if (received < WEBHOOK_SUBSCRIPTIONS) {
    violations.push(`webhook fanout received ${received}/${WEBHOOK_SUBSCRIPTIONS} initial deliveries`);
  }
  if (webhookMs > MAX_WEBHOOK_MS) violations.push(`webhook fanout took ${webhookMs.toFixed(0)}ms > ${MAX_WEBHOOK_MS}ms`);

  const report = {
    generatedAt: new Date().toISOString(),
    indexer: {
      events: EVENT_COUNT,
      dispatched: dispatchCount,
      durationMs: Number(indexerMs.toFixed(2)),
      eventsPerSecond: Number((EVENT_COUNT / Math.max(0.001, indexerMs / 1000)).toFixed(1)),
      cursorAfter: cursorValue,
    },
    webhooks: {
      subscriptions: WEBHOOK_SUBSCRIPTIONS,
      receiverRequests: received,
      retryDeliveriesRecorded: pendingRetries,
      durationMs: Number(webhookMs.toFixed(2)),
    },
    thresholds: {
      maxIndexerMs: MAX_INDEXER_MS,
      maxWebhookMs: MAX_WEBHOOK_MS,
    },
    violations,
    passed: violations.length === 0,
  };

  const outputDir = path.resolve(process.cwd(), "..", "load-results");
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(path.join(outputDir, "backend-load-report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (violations.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
