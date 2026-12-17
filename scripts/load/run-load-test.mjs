#!/usr/bin/env node
/**
 * Reproducible API + SSE load/soak harness (issue #559).
 * Uses only Node built-ins (Node 20+). No production credentials required.
 *
 * Example:
 *   node scripts/load/run-load-test.mjs --base-url http://localhost:3000 \
 *     --scenario all --duration 15 --concurrency 10 \
 *     --jwt-secret "$JWT_SECRET"
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

const args = process.argv.slice(2);
function arg(name, fallback = "") {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] ? args[index + 1] : fallback;
}
function numArg(name, fallback) {
  const value = Number(arg(name, ""));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const baseUrl = arg("--base-url", process.env.BASE_URL || "http://localhost:3000").replace(/\/$/, "");
const scenario = arg("--scenario", "all");
const durationSec = numArg("--duration", 10);
const concurrency = numArg("--concurrency", 10);
const sseConnections = numArg("--sse-connections", 20);
const p95LimitMs = numArg("--p95-ms", 500);
const p99LimitMs = numArg("--p99-ms", 1500);
const errorRateLimit = numArg("--max-error-rate", 0.01);
const minThroughput = numArg("--min-rps", 1);
const maxMemoryGrowthMb = numArg("--max-memory-growth-mb", 64);
const maxFdGrowth = numArg("--max-fd-growth", 100);
const jwtSecret = arg("--jwt-secret", process.env.JWT_SECRET || "dev-only-insecure-secret-change-me-please");
const seedFile = arg("--seed-file", path.join(__dirname, ".seed.json"));
const outputFile = arg("--output", path.join(repoRoot, "load-results", "load-report.json"));

const seed = existsSync(seedFile)
  ? JSON.parse(readFileSync(seedFile, "utf8"))
  : {
      clientAddress: "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B",
      escrowId: "990001",
      jobId: "",
    };

function base64url(input) {
  return Buffer.from(input).toString("base64url");
}
function signJwt(sub) {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const payload = base64url(JSON.stringify({ sub, v: 0, iat: now, exp: now + 3600 }));
  const signature = crypto
    .createHmac("sha256", jwtSecret)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

async function parseMetrics() {
  try {
    const res = await fetch(`${baseUrl}/metrics`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return {};
    const text = await res.text();
    const read = (name) => {
      const match = new RegExp(`^${name}\\s+([0-9.eE+-]+)$`, "m").exec(text);
      return match ? Number(match[1]) : undefined;
    };
    return {
      rssBytes: read("process_resident_memory_bytes") ?? read("freelance_process_resident_memory_bytes"),
      openFds: read("process_open_fds") ?? read("freelance_process_open_fds"),
      heapBytes: read("process_heap_bytes") ?? read("freelance_process_heap_bytes"),
    };
  } catch {
    return {};
  }
}

const latencies = [];
const errors = [];
let totalRequests = 0;
let expectedRateLimited = 0;

async function timedFetch(url, init = {}, { allowStatuses = [] } = {}) {
  const started = performance.now();
  totalRequests++;
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
    const ms = performance.now() - started;
    latencies.push(ms);
    if (res.status === 429) expectedRateLimited++;
    const ok = (res.status >= 200 && res.status < 400) || allowStatuses.includes(res.status) || res.status === 429;
    if (!ok) errors.push({ url, status: res.status });
    // Consume body so connections are released.
    await res.arrayBuffer().catch(() => {});
    return res;
  } catch (err) {
    const ms = performance.now() - started;
    latencies.push(ms);
    errors.push({ url, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

async function runApiScenario() {
  const endpoints = [
    { path: "/health", allow: [] },
    { path: "/api/jobs/tags", allow: [] },
    { path: "/api/jobs?page=1&limit=20", allow: [] },
    { path: "/api/jobs?page=2&limit=20", allow: [] },
    { path: `/api/escrow/${encodeURIComponent(seed.escrowId)}/receipt`, allow: [404] },
    {
      path: `/api/users/challenge?address=${encodeURIComponent(seed.clientAddress)}`,
      allow: [429],
    },
  ];
  const deadline = Date.now() + durationSec * 1000;
  let index = 0;
  async function worker() {
    while (Date.now() < deadline) {
      const endpoint = endpoints[index++ % endpoints.length];
      await timedFetch(`${baseUrl}${endpoint.path}`, {}, { allowStatuses: endpoint.allow });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}

async function runSseScenario() {
  if (!seed.jobId) {
    errors.push({ scenario: "sse", error: "No seeded jobId; run scripts/load/seed.mjs first." });
    return;
  }
  const token = signJwt(seed.clientAddress);
  const sseStarted = performance.now();
  let connected = 0;
  let messagesReceived = 0;
  let reconnects = 0;
  const controllers = [];

  function openConnection() {
    const controller = new AbortController();
    controllers.push(controller);
    return fetch(
      `${baseUrl}/api/messages/${encodeURIComponent(seed.jobId)}/stream?token=${encodeURIComponent(token)}`,
      { headers: { Accept: "text/event-stream" }, signal: controller.signal },
    )
      .then(async (res) => {
        if (!res.ok || !res.body) {
          errors.push({ scenario: "sse", status: res.status });
          return;
        }
        connected++;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.includes("data:")) {
            messagesReceived += buffer.split("data:").length - 1;
            buffer = "";
          }
        }
      })
      .catch(() => {
        // Aborted at teardown or during reconnect test.
      });
  }

  await Promise.all(Array.from({ length: sseConnections }, () => openConnection()));
  await new Promise((resolve) => setTimeout(resolve, 500));

  // Exercise fanout with a few authenticated message posts.
  const fanoutCount = Math.min(5, Math.max(1, Math.floor(sseConnections / 5)));
  for (let i = 0; i < fanoutCount; i++) {
    await timedFetch(`${baseUrl}/api/messages/${encodeURIComponent(seed.jobId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ body: `load fanout ${i}` }),
    });
  }

  // Reconnect half of the connections once to verify clean teardown/reconnect.
  const reconnectCount = Math.min(5, sseConnections);
  for (let i = 0; i < reconnectCount; i++) {
    controllers[i]?.abort();
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (let i = 0; i < reconnectCount; i++) {
    reconnects++;
    await openConnection();
  }
  await new Promise((resolve) => setTimeout(resolve, 500));

  for (const controller of controllers) controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));

  const sseFailures = errors.filter((error) => error.scenario === "sse").length;
  if (connected === 0 || sseFailures > 0) {
    errors.push({ scenario: "sse", error: `SSE connectivity failed (connected=${connected}, failures=${sseFailures})` });
  }
  return {
    connectionsOpened: controllers.length,
    connected,
    reconnects,
    messagesReceived,
    fanoutCount,
    durationMs: Number((performance.now() - sseStarted).toFixed(1)),
  };
}

async function main() {
  mkdirSync(path.dirname(outputFile), { recursive: true });
  const before = await parseMetrics();
  const startedAt = Date.now();
  let sseResult;

  if (scenario === "api" || scenario === "all" || scenario === "soak") {
    await runApiScenario();
  }
  if (scenario === "sse" || scenario === "all" || scenario === "soak") {
    sseResult = await runSseScenario();
  }
  if (!["api", "sse", "all", "soak"].includes(scenario)) {
    console.error(`Unknown scenario "${scenario}". Use api, sse, all or soak.`);
    process.exit(2);
  }

  const after = await parseMetrics();
  const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const p99 = percentile(latencies, 99);
  const errorRate = totalRequests > 0 ? errors.length / totalRequests : 1;
  const rps = totalRequests / elapsedSec;
  const memoryGrowthBytes =
    before.rssBytes !== undefined && after.rssBytes !== undefined ? after.rssBytes - before.rssBytes : 0;
  const fdGrowth =
    before.openFds !== undefined && after.openFds !== undefined ? after.openFds - before.openFds : 0;

  const violations = [];
  if (p95 > p95LimitMs) violations.push(`p95 ${p95.toFixed(1)}ms > ${p95LimitMs}ms`);
  if (p99 > p99LimitMs) violations.push(`p99 ${p99.toFixed(1)}ms > ${p99LimitMs}ms`);
  if (errorRate > errorRateLimit) violations.push(`error rate ${(errorRate * 100).toFixed(2)}% > ${(errorRateLimit * 100).toFixed(2)}%`);
  if (scenario !== "sse" && rps < minThroughput) violations.push(`throughput ${rps.toFixed(1)} rps < ${minThroughput}`);
  if (memoryGrowthBytes > maxMemoryGrowthMb * 1024 * 1024) {
    violations.push(`memory growth ${(memoryGrowthBytes / 1024 / 1024).toFixed(1)}MB > ${maxMemoryGrowthMb}MB`);
  }
  if (fdGrowth > maxFdGrowth) violations.push(`open fd growth ${fdGrowth} > ${maxFdGrowth}`);

  const report = {
    scenario,
    baseUrl,
    generatedAt: new Date().toISOString(),
    durationSec: Number(elapsedSec.toFixed(2)),
    concurrency,
    requests: {
      total: totalRequests,
      expectedRateLimited,
      errors: errors.length,
      errorRate: Number(errorRate.toFixed(6)),
      throughputRps: Number(rps.toFixed(2)),
    },
    latencyMs: {
      p50: Number(p50.toFixed(2)),
      p95: Number(p95.toFixed(2)),
      p99: Number(p99.toFixed(2)),
    },
    resources: {
      memoryGrowthBytes,
      memoryGrowthMB: Number((memoryGrowthBytes / 1024 / 1024).toFixed(2)),
      fdGrowth,
    },
    sse: sseResult,
    thresholds: {
      p95Ms: p95LimitMs,
      p99Ms: p99LimitMs,
      maxErrorRate: errorRateLimit,
      minRps: minThroughput,
      maxMemoryGrowthMB: maxMemoryGrowthMb,
      maxFdGrowth,
    },
    violations,
    errorSamples: errors.slice(0, 10),
    passed: violations.length === 0,
  };

  writeFileSync(outputFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (violations.length > 0) {
    console.error(`Load test failed: ${violations.join("; ")}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
