/**
 * telemetry.ts
 *
 * Privacy-safe browser Web Vitals ingestion (issue #560).
 *
 * The frontend samples LCP/INP/CLS/TTFB and posts a small, strictly validated
 * payload. Route labels are normalized to remove identifiers, and unknown
 * fields are rejected so no PII can ride along.
 */
import { Router } from "express";
import { z } from "zod";
import { AppError } from "../middleware/errorHandler";
import { recordFrontendApiTiming, recordWebVitalMetric } from "../lib/metrics";

export const webVitalSchema = z
  .object({
    metric: z.enum(["LCP", "INP", "CLS", "TTFB"]),
    value: z.number().finite().nonnegative().max(600_000),
    rating: z.enum(["good", "needs-improvement", "poor"]).optional(),
    route: z.string().max(160).optional(),
    navigationType: z.enum(["navigate", "reload", "back_forward", "prerender"]).optional(),
  })
  .strict();

/** Normalize a pathname: strip query/hash and replace identifier-like segments. */
export function sanitizeVitalRoute(input: string | undefined): string {
  if (!input) return "/";
  const pathname = input.split("?")[0].split("#")[0].trim();
  if (!pathname.startsWith("/")) return "/";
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
  return normalized.startsWith("/") ? normalized || "/" : `/${normalized}`;
}

export const apiTimingSchema = z
  .object({
    method: z.string().max(10).optional(),
    route: z.string().max(160),
    durationMs: z.number().finite().nonnegative().max(600_000),
    statusCode: z.number().int().min(0).max(599).optional(),
    ok: z.boolean().optional(),
    requestId: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/).optional(),
  })
  .strict();

export const telemetryRouter = Router();

telemetryRouter.post("/web-vitals", (req, res, next) => {
  try {
    const parsed = webVitalSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "Invalid Web Vitals payload");
    }
    const { metric, value, route } = parsed.data;
    recordWebVitalMetric(metric, value, sanitizeVitalRoute(route));
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

telemetryRouter.post("/api-timing", (req, res, next) => {
  try {
    const parsed = apiTimingSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "Invalid API timing payload");
    }
    const { method, route, durationMs, statusCode, ok } = parsed.data;
    recordFrontendApiTiming({
      method: method ?? "GET",
      route: sanitizeVitalRoute(route),
      durationMs,
      statusCode,
      ok,
    });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
