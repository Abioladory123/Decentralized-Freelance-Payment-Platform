/**
 * webhooks.ts
 *
 * Real-time event notifications for external systems (issue #313).
 *
 * Dispatches signed HMAC-SHA256 HTTP POST payloads to active subscriber URLs
 * with exponential backoff and persistent retry worker / dead-letter queue (issue #379).
 */

import crypto from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import { prisma } from "../db";
import { recordWebhookDeliveryMetrics } from "./metrics";
import { recordWebhookSample } from "./slo";

/**
 * Outbound webhook URL policy (issue #492).
 *
 * Webhook targets are attacker-controlled, so every URL must be validated
 * before a subscription is stored and again immediately before each delivery.
 * Validation covers:
 *  - scheme (HTTPS required unless an explicit development exception is set)
 *  - embedded credentials (rejected)
 *  - port policy (standard 443 only unless explicitly allowed)
 *  - hostname deny-list (localhost, metadata hostnames, internal suffixes)
 *  - resolved IP addresses (loopback, private, link-local, multicast, reserved)
 *
 * Deployments can extend the policy via environment variables:
 *  - WEBHOOK_ALLOW_HTTP=true            allow plain HTTP (development only)
 *  - WEBHOOK_ALLOW_NON_STANDARD_PORTS=true  allow ports other than 443
 *  - WEBHOOK_ALLOWED_HOSTS=a.com,b.com  optional allow-list (exact or *.suffix)
 *  - WEBHOOK_DENIED_HOSTS=x.com,y.com   additional deny-list entries
 */
export interface WebhookUrlPolicy {
  allowHttp?: boolean;
  allowNonStandardPorts?: boolean;
  allowedHosts?: string[];
  deniedHosts?: string[];
  /** Custom DNS resolver, primarily for tests. */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

const DEFAULT_DENIED_HOSTNAMES = [
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
];

const DEFAULT_DENIED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
];

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function envFlag(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

export function getDefaultWebhookUrlPolicy(): WebhookUrlPolicy {
  return {
    allowHttp: envFlag(process.env.WEBHOOK_ALLOW_HTTP),
    allowNonStandardPorts: envFlag(process.env.WEBHOOK_ALLOW_NON_STANDARD_PORTS),
    allowedHosts: parseList(process.env.WEBHOOK_ALLOWED_HOSTS),
    deniedHosts: parseList(process.env.WEBHOOK_DENIED_HOSTS),
  };
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((p) => Number(p));
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isBlockedIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  const inRange = (base: string, bits: number): boolean => {
    const baseValue = ipv4ToInt(base);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (baseValue & mask);
  };
  return (
    inRange("0.0.0.0", 8) || // "this" network
    inRange("10.0.0.0", 8) || // RFC1918
    inRange("100.64.0.0", 10) || // CGNAT
    inRange("127.0.0.0", 8) || // loopback
    inRange("169.254.0.0", 16) || // link-local incl. 169.254.169.254 metadata
    inRange("172.16.0.0", 12) || // RFC1918
    inRange("192.0.0.0", 24) || // IETF protocol assignments
    inRange("192.0.2.0", 24) || // TEST-NET-1
    inRange("192.168.0.0", 16) || // RFC1918
    inRange("198.18.0.0", 15) || // benchmarking
    inRange("198.51.100.0", 24) || // TEST-NET-2
    inRange("203.0.113.0", 24) || // TEST-NET-3
    inRange("224.0.0.0", 4) || // multicast
    inRange("240.0.0.0", 4) // reserved + broadcast
  );
}

function expandIpv6(ip: string): number[] | null {
  let address = ip.toLowerCase();
  const zoneIndex = address.indexOf("%");
  if (zoneIndex !== -1) address = address.slice(0, zoneIndex);

  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = address.lastIndexOf(":");
  const tail = address.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!net.isIPv4(tail)) return null;
    const octets = tail.split(".").map((p) => Number(p));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    address = `${address.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tailGroups = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (head.length + tailGroups.length);
  if (halves.length === 1 && head.length !== 8) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tailGroups];
  if (groups.length !== 8) return null;

  const result: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    result.push(parseInt(group, 16));
  }
  return result;
}

function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return true; // unparseable -> fail closed

  const isZeroPrefix = (count: number): boolean => groups.slice(0, count).every((g) => g === 0);

  // ::/128 unspecified and ::1/128 loopback
  if (isZeroPrefix(7) && (groups[7] === 0 || groups[7] === 1)) return true;
  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96
  if (isZeroPrefix(5) && groups[5] === 0xffff) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  if (isZeroPrefix(6)) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // NAT64 64:ff9b::/96
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // Unique local fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // Site-local fec0::/10 (deprecated)
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  // Discard 100::/64
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  // 6to4 2002::/16 embedding a private IPv4
  if (groups[0] === 0x2002) {
    const v4 = `${groups[1] >> 8}.${groups[1] & 0xff}.${groups[2] >> 8}.${groups[2] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const normalized = ip.trim();
  if (net.isIPv4(normalized)) return isBlockedIpv4(normalized);
  if (net.isIPv6(normalized)) return isBlockedIpv6(normalized);
  return true; // unknown format -> fail closed
}

function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const normalized = pattern.toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === normalized || host.endsWith(`.${normalized}`);
}

/**
 * Validates a webhook URL against the SSRF policy without performing DNS
 * resolution. Throws WebhookUrlError when the URL is not acceptable.
 */
export function validateWebhookUrlSyntax(
  rawUrl: string,
  policy: WebhookUrlPolicy = getDefaultWebhookUrlPolicy(),
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WebhookUrlError("Webhook URL is not a valid URL");
  }

  const allowHttp = policy.allowHttp ?? false;
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new WebhookUrlError("Webhook URL must use HTTPS");
  }

  if (parsed.username || parsed.password) {
    throw new WebhookUrlError("Webhook URL must not contain embedded credentials");
  }

  const allowNonStandardPorts = policy.allowNonStandardPorts ?? false;
  if (parsed.port) {
    const port = Number(parsed.port);
    const isStandard = parsed.protocol === "https:" ? port === 443 : port === 80;
    if (!isStandard && !allowNonStandardPorts) {
      throw new WebhookUrlError(`Webhook URL port ${port} is not allowed`);
    }
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new WebhookUrlError("Webhook URL must include a hostname");
  }

  // Literal IP addresses are checked directly.
  if (net.isIP(hostname)) {
    if (isBlockedIpAddress(hostname)) {
      throw new WebhookUrlError(`Webhook URL targets a disallowed IP address: ${hostname}`);
    }
  } else {
    const denied = [...DEFAULT_DENIED_HOSTNAMES, ...(policy.deniedHosts ?? [])];
    if (denied.some((entry) => hostMatchesPattern(hostname, entry))) {
      throw new WebhookUrlError(`Webhook URL targets a disallowed hostname: ${hostname}`);
    }
    if (DEFAULT_DENIED_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
      throw new WebhookUrlError(`Webhook URL targets a disallowed hostname: ${hostname}`);
    }
    if (hostname === "0.0.0.0" || hostname === "[::]") {
      throw new WebhookUrlError("Webhook URL targets a disallowed hostname");
    }
  }

  const allowedHosts = policy.allowedHosts ?? [];
  if (allowedHosts.length > 0) {
    const permitted = allowedHosts.some((entry) => hostMatchesPattern(hostname, entry));
    if (!permitted) {
      throw new WebhookUrlError(`Webhook URL host is not in the allow-list: ${hostname}`);
    }
  }

  return parsed;
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

/**
 * Validates a webhook URL including DNS resolution of the destination host.
 * Every resolved address must pass the IP policy, which prevents DNS
 * rebinding to internal addresses. Returns the parsed URL and resolved IPs.
 */
export async function validateWebhookUrl(
  rawUrl: string,
  policy: WebhookUrlPolicy = getDefaultWebhookUrlPolicy(),
): Promise<{ url: URL; addresses: string[] }> {
  const parsed = validateWebhookUrlSyntax(rawUrl, policy);
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");

  if (net.isIP(hostname)) {
    return { url: parsed, addresses: [hostname] };
  }

  const resolver = policy.resolveHost ?? defaultResolveHost;
  let addresses: string[];
  try {
    addresses = await resolver(hostname);
  } catch (err) {
    throw new WebhookUrlError(
      `Webhook URL hostname could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!addresses || addresses.length === 0) {
    throw new WebhookUrlError("Webhook URL hostname resolved to no addresses");
  }

  for (const address of addresses) {
    if (isBlockedIpAddress(address)) {
      throw new WebhookUrlError(
        `Webhook URL hostname ${hostname} resolved to a disallowed IP address: ${address}`,
      );
    }
  }

  return { url: parsed, addresses };
}

/**
 * Convenience boolean check for route-level validation.
 */
export async function isAllowedWebhookUrl(
  rawUrl: string,
  policy: WebhookUrlPolicy = getDefaultWebhookUrlPolicy(),
): Promise<boolean> {
  try {
    await validateWebhookUrl(rawUrl, policy);
    return true;
  } catch {
    return false;
  }
}

export interface WebhookPayload {
  event: string;
  timestamp: string;
  data: Record<string, unknown>;
}

/**
 * Computes an HMAC-SHA256 signature for a payload string using the given secret.
 */
export function computeWebhookSignature(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

export interface DeliveryResult {
  attempt: number;
  success: boolean;
  statusCode?: number;
  error?: string;
}

export interface DeliveryOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  backoffFactor?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  /** SSRF policy overrides (defaults to environment configuration). */
  urlPolicy?: WebhookUrlPolicy;
  /** Per-attempt outbound request timeout in milliseconds. */
  timeoutMs?: number;
  /** Maximum response body size in bytes that will be read. */
  maxResponseBytes?: number;
  /** Maximum number of redirects followed (each re-validated). Defaults to 0. */
  maxRedirects?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_MAX_REDIRECTS = 0;

async function readBoundedBody(response: Response, maxBytes: number): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? 0;
      if (total > maxBytes) {
        throw new Error(`Webhook response exceeded ${maxBytes} bytes`);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors
    }
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Delivers a signed payload to a subscriber URL, retrying with exponential
 * backoff if the endpoint is unreachable or returns a non-2xx status.
 */
export async function deliverWebhookWithRetry(
  url: string,
  payload: string,
  secret: string,
  event: string,
  options: DeliveryOptions = {},
): Promise<DeliveryResult> {
  const maxRetries = options.maxRetries ?? 3;
  const initialDelay = options.initialDelayMs ?? 1000;
  const backoffFactor = options.backoffFactor ?? 2;
  const fetcher = options.fetchFn ?? fetch;
  const sleeper = options.sleepFn ?? defaultSleep;
  const policy = options.urlPolicy ?? getDefaultWebhookUrlPolicy();
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  const signature = computeWebhookSignature(payload, secret);
  const startedAt = Date.now();

  let lastError: string | undefined;
  let lastStatus: number | undefined;
  const finish = (result: DeliveryResult): DeliveryResult => {
    recordWebhookDeliveryMetrics(event, result.success, Date.now() - startedAt);
    recordWebhookSample(result.success);
    return result;
  };

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Re-validate (including DNS resolution) immediately before each attempt
      // so DNS rebinding cannot redirect the request to an internal address.
      let currentUrl = (await validateWebhookUrl(url, policy)).url.toString();
      let redirects = 0;

      while (true) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response: Response;
        try {
          response = await fetcher(currentUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Signature-SHA256": signature,
              "X-Freelance-Event": event,
              "User-Agent": "Stellar-Freelance-Webhooks/1.0",
            },
            body: payload,
            redirect: "manual",
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers?.get?.("location");
          if (!location) {
            lastStatus = response.status;
            lastError = `HTTP ${response.status} redirect without Location header`;
            break;
          }
          if (redirects >= maxRedirects) {
            lastStatus = response.status;
            lastError = `Webhook redirect blocked (maxRedirects=${maxRedirects})`;
            break;
          }
          const nextUrl = new URL(location, currentUrl).toString();
          // Validate the redirect target against the same SSRF policy.
          currentUrl = (await validateWebhookUrl(nextUrl, policy)).url.toString();
          redirects++;
          continue;
        }

        lastStatus = response.status;
        if (response.ok) {
          await readBoundedBody(response, maxResponseBytes);
          return finish({ attempt, success: true, statusCode: response.status });
        }

        lastError = `HTTP ${response.status} ${response.statusText}`;
        break;
      }
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (attempt < maxRetries) {
      const delay = initialDelay * Math.pow(backoffFactor, attempt - 1);
      await sleeper(delay);
    }
  }

  return finish({
    attempt: maxRetries,
    success: false,
    statusCode: lastStatus,
    error: lastError,
  });
}

export interface WebhookSubscriptionRecord {
  id: string;
  url: string;
  secret: string;
  events: string[];
  isActive: boolean;
}

export interface WebhookDeliveryRecord {
  id: string;
  subscriptionId?: string | null;
  url: string;
  secret: string;
  event: string;
  payload: string;
  status: "PENDING_RETRY" | "SUCCESS" | "DEAD_LETTER";
  attempts: number;
  maxAttempts: number;
  nextRetryAt: Date;
  responseCode?: number | null;
  lastError?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookStore {
  webhookSubscription?: {
    findMany: (args: { where: { isActive: boolean } }) => Promise<WebhookSubscriptionRecord[]>;
  };
  webhookDelivery?: {
    create: (args: { data: any }) => Promise<any>;
    findMany: (args: { where: any; take?: number; orderBy?: any }) => Promise<any[]>;
    update: (args: { where: { id: string }; data: any }) => Promise<any>;
  };
}

/**
 * Dispatches an event to all active subscriptions matching the event type.
 * Records failed deliveries into WebhookDelivery with status PENDING_RETRY (issue #379).
 */
export async function dispatchWebhooksForEvent(
  event: string,
  data: Record<string, unknown>,
  store: WebhookStore = prisma,
  deliveryOptions: DeliveryOptions = {},
): Promise<void> {
  if (!store?.webhookSubscription?.findMany) return;

  let subscriptions: WebhookSubscriptionRecord[] = [];
  try {
    subscriptions = await store.webhookSubscription.findMany({
      where: { isActive: true },
    });
  } catch (err) {
    console.error("[webhooks] failed to query active subscriptions:", err);
    return;
  }

  if (!subscriptions || subscriptions.length === 0) return;

  const matching = subscriptions.filter((sub) => {
    if (!sub.events || sub.events.length === 0 || sub.events.includes("*")) {
      return true;
    }
    const normalized = event.replace(/_/g, ".");
    return sub.events.includes(event) || sub.events.includes(normalized);
  });

  if (matching.length === 0) return;

  const payloadObject: WebhookPayload = {
    event,
    timestamp: new Date().toISOString(),
    data,
  };
  const payloadString = JSON.stringify(payloadObject);

  await Promise.allSettled(
    matching.map(async (sub) => {
      try {
        const result = await deliverWebhookWithRetry(
          sub.url,
          payloadString,
          sub.secret,
          event,
          deliveryOptions,
        );

        if (!result.success && store.webhookDelivery?.create) {
          const initialDelay = deliveryOptions.initialDelayMs ?? 1000;
          const backoffFactor = deliveryOptions.backoffFactor ?? 2;
          const nextDelay = initialDelay * Math.pow(backoffFactor, result.attempt);
          await store.webhookDelivery.create({
            data: {
              subscriptionId: sub.id,
              url: sub.url,
              secret: sub.secret,
              event,
              payload: payloadString,
              status: "PENDING_RETRY",
              attempts: result.attempt,
              maxAttempts: 5,
              nextRetryAt: new Date(Date.now() + nextDelay),
              responseCode: result.statusCode ?? null,
              lastError: result.error ?? null,
            },
          });
        }
      } catch (err) {
        console.error(`[webhooks] delivery exception to ${sub.url}:`, err);
        if (store.webhookDelivery?.create) {
          try {
            await store.webhookDelivery.create({
              data: {
                subscriptionId: sub.id,
                url: sub.url,
                secret: sub.secret,
                event,
                payload: payloadString,
                status: "PENDING_RETRY",
                attempts: 1,
                maxAttempts: 5,
                nextRetryAt: new Date(Date.now() + 1000),
                lastError: err instanceof Error ? err.message : String(err),
              },
            });
          } catch (createErr) {
            console.error(`[webhooks] failed to persist fallback delivery:`, createErr);
          }
        }
      }
    }),
  );
}

/**
 * Retries failed webhook deliveries with exponential backoff and dead-letter queue (issue #379).
 */
export async function processPendingWebhookDeliveries(
  store: WebhookStore = prisma,
  options: DeliveryOptions & { maxAttempts?: number } = {},
): Promise<{ processed: number; succeeded: number; retried: number; deadLettered: number }> {
  if (!store?.webhookDelivery?.findMany || !store?.webhookDelivery?.update) {
    return { processed: 0, succeeded: 0, retried: 0, deadLettered: 0 };
  }

  const now = new Date();
  const maxAttempts = options.maxAttempts ?? 5;
  const initialDelay = options.initialDelayMs ?? 1000;
  const backoffFactor = options.backoffFactor ?? 2;

  let pending: any[] = [];
  try {
    pending = await store.webhookDelivery.findMany({
      where: {
        status: "PENDING_RETRY",
        nextRetryAt: { lte: now },
      },
      take: 20,
      orderBy: { nextRetryAt: "asc" },
    });
  } catch (err) {
    console.error("[webhooks] error finding pending deliveries:", err);
    return { processed: 0, succeeded: 0, retried: 0, deadLettered: 0 };
  }

  let succeeded = 0;
  let retried = 0;
  let deadLettered = 0;

  for (const delivery of pending) {
    const result = await deliverWebhookWithRetry(
      delivery.url,
      delivery.payload,
      delivery.secret,
      delivery.event,
      {
        maxRetries: 1,
        fetchFn: options.fetchFn,
        urlPolicy: options.urlPolicy,
        timeoutMs: options.timeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        maxRedirects: options.maxRedirects,
      },
    );

    const attempts = (delivery.attempts ?? 1) + 1;

    if (result.success) {
      await store.webhookDelivery.update({
        where: { id: delivery.id },
        data: {
          status: "SUCCESS",
          attempts,
          responseCode: result.statusCode ?? 200,
          lastError: null,
        },
      });
      succeeded++;
    } else {
      if (attempts >= (delivery.maxAttempts ?? maxAttempts)) {
        await store.webhookDelivery.update({
          where: { id: delivery.id },
          data: {
            status: "DEAD_LETTER",
            attempts,
            responseCode: result.statusCode ?? null,
            lastError: result.error ?? "Max retry attempts exceeded",
          },
        });
        deadLettered++;
      } else {
        const nextDelay = initialDelay * Math.pow(backoffFactor, attempts);
        await store.webhookDelivery.update({
          where: { id: delivery.id },
          data: {
            status: "PENDING_RETRY",
            attempts,
            nextRetryAt: new Date(Date.now() + nextDelay),
            responseCode: result.statusCode ?? null,
            lastError: result.error ?? null,
          },
        });
        retried++;
      }
    }
  }

  return {
    processed: pending.length,
    succeeded,
    retried,
    deadLettered,
  };
}

export interface WebhookWorkerHandle {
  stop: () => void;
  processOnce: () => Promise<{ processed: number; succeeded: number; retried: number; deadLettered: number }>;
}

/**
 * Runs a background worker retrying pending webhook deliveries periodically (issue #379).
 */
export function startWebhookRetryWorker(
  options: {
    store?: WebhookStore;
    intervalMs?: number;
    fetchFn?: typeof fetch;
    maxAttempts?: number;
    initialDelayMs?: number;
    backoffFactor?: number;
    urlPolicy?: WebhookUrlPolicy;
    timeoutMs?: number;
    maxResponseBytes?: number;
    maxRedirects?: number;
  } = {},
): WebhookWorkerHandle {
  const store = options.store ?? prisma;
  const intervalMs = options.intervalMs ?? 5000;
  let running = false;
  let timer: NodeJS.Timeout | null = null;

  const run = async () => {
    if (running) return;
    running = true;
    try {
      await processPendingWebhookDeliveries(store, options);
    } catch (err) {
      console.error("[webhooks-worker] unhandled cycle error:", err);
    } finally {
      running = false;
    }
  };

  timer = setInterval(() => {
    void run();
  }, intervalMs);
  if (timer.unref) timer.unref();

  return {
    stop: () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    processOnce: () => processPendingWebhookDeliveries(store, options),
  };
}
