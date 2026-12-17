import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  config: {
    NODE_ENV: "development",
    METRICS_USER: "" as string | undefined,
    METRICS_PASSWORD: "" as string | undefined,
    METRICS_TOKEN: "" as string | undefined,
  },
}));

vi.mock("../config", () => ({ config: h.config }));

import { metricsAuth } from "../middleware/metricsAuth";

function invoke(authorization?: string) {
  const headers: Record<string, string | undefined> = { authorization };
  const req = { headers, query: {} } as unknown as Parameters<ReturnType<typeof metricsAuth>>[0];
  let statusCode = 200;
  let body: unknown;
  const res = {
    setHeader: vi.fn(),
    status(code: number) {
      statusCode = code;
      return this;
    },
    send(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Parameters<ReturnType<typeof metricsAuth>>[1];
  const next = vi.fn();
  metricsAuth()(req, res, next);
  return { statusCode, body, next };
}

describe("metricsAuth fail-closed behavior (issue #558)", () => {
  beforeEach(() => {
    h.config.NODE_ENV = "development";
    h.config.METRICS_USER = "";
    h.config.METRICS_PASSWORD = "";
    h.config.METRICS_TOKEN = "";
  });

  it("allows access in development when no credentials are configured", () => {
    const result = invoke();
    expect(result.next).toHaveBeenCalledTimes(1);
    expect(result.statusCode).toBe(200);
  });

  it("fails closed in production when no credentials are configured", () => {
    h.config.NODE_ENV = "production";
    const result = invoke();
    expect(result.next).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(503);
  });

  it("requires valid bearer token when configured", () => {
    h.config.NODE_ENV = "production";
    h.config.METRICS_TOKEN = "secret-token";
    expect(invoke("Bearer wrong").statusCode).toBe(401);
    const ok = invoke("Bearer secret-token");
    expect(ok.next).toHaveBeenCalledTimes(1);
  });
});
