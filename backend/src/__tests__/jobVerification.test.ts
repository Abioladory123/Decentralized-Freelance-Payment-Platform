import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { SignJWT } from "jose";

const h = vi.hoisted(() => ({
  secret: "test-secret-at-least-32-characters-long",
  verifierAddress: "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B",
  indexerAdminAddress: "GDMVLW7Y3L2R5G3U2SBNFFXN677OHZCRW3B2PZ6WJFF3TPLXJ5L4I2KJ",
  userAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  findUnique: vi.fn(),
  update: vi.fn(),
  findMany: vi.fn(),
  userFindUnique: vi.fn(),
  auditCreate: vi.fn(),
  auditFindMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("../config", () => ({
  config: {
    JWT_SECRET: h.secret,
    get INDEXER_ADMIN_ADDRESSES() {
      return h.indexerAdminAddress;
    },
    get JOB_VERIFIER_ADDRESSES() {
      return h.verifierAddress;
    },
    AUTH_RATE_LIMIT_WINDOW_MS: 60000,
    AUTH_RATE_LIMIT_MAX: 10,
    REMINDER_HORIZON_HOURS: 48,
    ARBITRATOR_ADDRESSES: "",
    CORS_ORIGIN: "",
    TRUST_PROXY: 0,
    STELLAR_NETWORK: "testnet",
    SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
  },
}));

vi.mock("../db", () => ({
  prisma: {
    $transaction: h.transaction,
    job: {
      findUnique: h.findUnique,
      update: h.update,
      findMany: h.findMany,
    },
    user: { findUnique: h.userFindUnique },
    jobVerificationAudit: {
      create: h.auditCreate,
      findMany: h.auditFindMany,
    },
  },
}));

let baseUrl: string;
let server: Server;

async function signToken(address: string, version = 1): Promise<string> {
  return new SignJWT({ sub: address, v: version })
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode(h.secret));
}

beforeAll(async () => {
  const { jobsRouter } = await import("../routes/jobs");
  const { errorHandler } = await import("../middleware/errorHandler");
  const app = express();
  app.use(express.json());
  app.use("/api/jobs", jobsRouter);
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port assigned");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

beforeEach(() => {
  vi.clearAllMocks();
  h.verifierAddress = "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B";
  h.userFindUnique.mockResolvedValue({ id: "user-1", sessions: [{ tokenVersion: 0 }] });
  h.auditCreate.mockResolvedValue({ id: "audit-1" });
  h.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      job: { findUnique: h.findUnique, update: h.update },
      jobVerificationAudit: { create: h.auditCreate },
    }),
  );
});

async function patchVerify(address: string, body: unknown) {
  const token = await signToken(address);
  return fetch(`${baseUrl}/api/jobs/job-1/verify`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

describe("Job Verification API (issue #314, #452)", () => {
  it("rejects unauthenticated requests to PATCH /api/jobs/:id/verify with 401", async () => {
    const res = await fetch(`${baseUrl}/api/jobs/job-1/verify`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isVerified: true }),
    });

    expect(res.status).toBe(401);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.auditCreate).not.toHaveBeenCalled();
  });

  it("fails closed with 503 when no verifier allowlist is configured", async () => {
    h.verifierAddress = "";

    const res = await patchVerify(h.indexerAdminAddress, { isVerified: true });

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBeTruthy();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.auditCreate).not.toHaveBeenCalled();
  });

  it("rejects a caller absent from the verifier allowlist with 403 and no job changes", async () => {
    const res = await patchVerify(h.userAddress, { isVerified: true });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { message?: string } };
    expect(body.error?.message).toContain("Only a configured verifier can verify jobs");
    expect(h.update).not.toHaveBeenCalled();
    expect(h.auditCreate).not.toHaveBeenCalled();
  });

  it("does not authorize verifier actions through INDEXER_ADMIN_ADDRESSES", async () => {
    const res = await patchVerify(h.indexerAdminAddress, { isVerified: true });

    expect(res.status).toBe(403);
    expect(h.update).not.toHaveBeenCalled();
  });

  it("returns 404 without writing an audit row when the job does not exist", async () => {
    h.findUnique.mockResolvedValueOnce(null);

    const res = await patchVerify(h.verifierAddress, { isVerified: true });

    expect(res.status).toBe(404);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.auditCreate).not.toHaveBeenCalled();
  });

  it("verifies a job with the default source and records attribution plus an audit row", async () => {
    h.findUnique.mockResolvedValueOnce({
      id: "job-1",
      title: "Grant Project",
      isVerified: false,
      verificationSource: null,
    });
    h.update.mockResolvedValueOnce({
      id: "job-1",
      title: "Grant Project",
      isVerified: true,
      verificationSource: "Stellar Community Fund",
      verifiedBy: h.verifierAddress,
      verifiedAt: new Date(),
      milestones: [],
      client: { id: "c-1", stellarAddress: "GCLIENT", displayName: "Client" },
      freelancer: null,
    });

    const res = await patchVerify(h.verifierAddress, { isVerified: true });

    expect(res.status).toBe(200);
    const updated = (await res.json()) as {
      isVerified?: boolean;
      verificationSource?: string;
      verifiedBy?: string;
    };
    expect(updated.isVerified).toBe(true);
    expect(updated.verificationSource).toBe("Stellar Community Fund");
    expect(updated.verifiedBy).toBe(h.verifierAddress);

    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job-1" },
        data: expect.objectContaining({
          isVerified: true,
          verificationSource: "Stellar Community Fund",
          verifiedBy: h.verifierAddress,
          verifiedAt: expect.any(Date),
        }),
      }),
    );
    expect(h.auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        jobId: "job-1",
        actorAddress: h.verifierAddress,
        previousIsVerified: false,
        previousVerificationSource: null,
        newIsVerified: true,
        newVerificationSource: "Stellar Community Fund",
        reason: null,
        createdAt: expect.any(Date),
      }),
    });
  });

  it("sanitizes a custom verification source and reason before persisting them", async () => {
    h.findUnique.mockResolvedValueOnce({
      id: "job-1",
      isVerified: false,
      verificationSource: null,
    });
    h.update.mockResolvedValueOnce({ id: "job-1" });

    const res = await patchVerify(h.verifierAddress, {
      isVerified: true,
      verificationSource: "<b>Ecosystem Partner</b>\u0000 Grant",
      reason: "<script>alert(1)</script>Approved\nsecond line",
    });

    expect(res.status).toBe(200);
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          verificationSource: "Ecosystem Partner Grant",
        }),
      }),
    );
    expect(h.auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        newVerificationSource: "Ecosystem Partner Grant",
        reason: "Approved\nsecond line",
      }),
    });
  });

  it("rejects a verification source that becomes empty after sanitization", async () => {
    const res = await patchVerify(h.verifierAddress, {
      isVerified: true,
      verificationSource: "<script>alert(1)</script>",
    });

    expect(res.status).toBe(400);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.auditCreate).not.toHaveBeenCalled();
  });

  it("unsets verification provenance when isVerified is false but keeps the audit row", async () => {
    h.findUnique.mockResolvedValueOnce({
      id: "job-1",
      isVerified: true,
      verificationSource: "Stellar Community Fund",
    });
    h.update.mockResolvedValueOnce({
      id: "job-1",
      isVerified: false,
      verificationSource: null,
      verifiedBy: null,
      verifiedAt: null,
    });

    const res = await patchVerify(h.verifierAddress, {
      isVerified: false,
      reason: "Grant lapsed",
    });

    expect(res.status).toBe(200);
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isVerified: false,
          verificationSource: null,
          verifiedBy: null,
          verifiedAt: null,
        }),
      }),
    );
    expect(h.auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        jobId: "job-1",
        actorAddress: h.verifierAddress,
        previousIsVerified: true,
        previousVerificationSource: "Stellar Community Fund",
        newIsVerified: false,
        newVerificationSource: null,
        reason: "Grant lapsed",
      }),
    });
  });
});

describe("GET /api/jobs/:id/verification-audit (issue #452)", () => {
  it("returns verification provenance and audit rows to a configured verifier", async () => {
    const token = await signToken(h.verifierAddress);
    const createdAt = new Date("2026-12-17T12:00:00.000Z");
    h.findUnique.mockResolvedValueOnce({
      id: "job-1",
      isVerified: true,
      verificationSource: "Stellar Community Fund",
      verifiedBy: h.verifierAddress,
      verifiedAt: createdAt,
    });
    h.auditFindMany.mockResolvedValueOnce([
      {
        id: "audit-1",
        jobId: "job-1",
        actorAddress: h.verifierAddress,
        previousIsVerified: false,
        previousVerificationSource: null,
        newIsVerified: true,
        newVerificationSource: "Stellar Community Fund",
        reason: null,
        createdAt,
      },
    ]);

    const res = await fetch(`${baseUrl}/api/jobs/job-1/verification-audit`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      verifiedBy?: string;
      verificationSource?: string;
      audits?: Array<{ id: string; actorAddress: string }>;
    };
    expect(body.verifiedBy).toBe(h.verifierAddress);
    expect(body.verificationSource).toBe("Stellar Community Fund");
    expect(body.audits).toHaveLength(1);
    expect(body.audits?.[0]).toMatchObject({
      id: "audit-1",
      actorAddress: h.verifierAddress,
    });
    expect(h.auditFindMany).toHaveBeenCalledWith({
      where: { jobId: "job-1" },
      orderBy: { createdAt: "desc" },
    });
  });

  it("rejects non-verifiers with 403", async () => {
    const token = await signToken(h.userAddress);
    const res = await fetch(`${baseUrl}/api/jobs/job-1/verification-audit`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(403);
    expect(h.auditFindMany).not.toHaveBeenCalled();
  });

  it("fails closed with 503 when no verifier allowlist is configured", async () => {
    h.verifierAddress = "";
    const token = await signToken(h.userAddress);
    const res = await fetch(`${baseUrl}/api/jobs/job-1/verification-audit`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(503);
    expect(h.auditFindMany).not.toHaveBeenCalled();
  });
});
