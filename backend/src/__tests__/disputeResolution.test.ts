import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { SignJWT } from "jose";
import { recordImmutableDisputeResolution } from "../lib/disputeResolution";

const CLIENT = "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B";
const FREELANCER = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN";
const ARBITRATOR = "GDMVLW7Y3L2R5G3U2SBNFFXN677OHZCRW3B2PZ6WJFF3TPLXJ5L4I2KJ";
const OUTSIDER = "GCZST3XVCDTUJ76ZAV2HA72KYQODXXZ5PTQXPCPH3X3G5M7W2J6Q2V5K";
const JWT_SECRET = process.env.JWT_SECRET || "development-secret-change-in-production";

const h = vi.hoisted(() => ({
  dispute: { findUnique: vi.fn() },
  user: { findUnique: vi.fn() },
}));

vi.mock("../db", () => ({
  prisma: {
    dispute: h.dispute,
    user: h.user,
  },
}));

vi.mock("../lib/arbitratorPanel", () => ({
  getArbitratorPanel: async () => [ARBITRATOR],
}));

async function tokenFor(address: string): Promise<string> {
  return new SignJWT({ sub: address })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(JWT_SECRET));
}

describe("Immutable dispute resolution records (#533)", () => {
  it("persists resolution with evidence snapshot and approvers once, ignoring replays", async () => {
    const records = new Map<string, any>();
    const createSpy = vi.fn(async ({ data }: { data: any }) => {
      if (records.has(data.disputeId)) {
        const err = new Error("Unique constraint") as Error & { code?: string };
        err.code = "P2002";
        throw err;
      }
      const row = { id: "res_1", ...data };
      records.set(data.disputeId, row);
      return row;
    });

    const store = {
      disputeResolution: {
        findUnique: async ({ where }: { where: { disputeId: string } }) =>
          records.get(where.disputeId) ?? null,
        create: createSpy,
      },
      disputeEvidence: {
        findMany: async () => [
          {
            id: "ev_1",
            authorId: "u_1",
            note: "Milestone screenshots",
            fileName: "proof.png",
            fileType: "image/png",
            checksum: "abc123",
            createdAt: new Date("2026-12-17T00:00:00.000Z"),
          },
        ],
      },
      disputeApproval: {
        findMany: async () => [{ arbitrator: ARBITRATOR }],
      },
    };

    const first = await recordImmutableDisputeResolution(store, {
      disputeId: "d_1",
      contractDisputeId: 7n,
      txHash: "tx_abc",
      eventId: "ev_chain_1",
      ledger: 1000,
      clientShareBase: "40000000",
      freelancerShareBase: "60000000",
      clientShare: "4",
      freelancerShare: "6",
      priorReleasedBase: "0",
      resolvedByAddress: ARBITRATOR,
      approvalThreshold: 1,
      rationale: "Partial delivery verified against evidence ev_1",
      resolvedAt: new Date("2026-12-18T00:00:00.000Z"),
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(first.clientShareBase).toBe("40000000");
    expect(first.freelancerShareBase).toBe("60000000");
    expect(first.approvers).toEqual([ARBITRATOR]);
    expect(first.rationale).toBe("Partial delivery verified against evidence ev_1");
    expect(first.evidenceSnapshot).toHaveLength(1);

    // Replay with different shares/rationale must NOT overwrite the existing record.
    const replay = await recordImmutableDisputeResolution(store, {
      disputeId: "d_1",
      contractDisputeId: 7n,
      txHash: "tx_other",
      ledger: 1005,
      clientShareBase: "99999999",
      freelancerShareBase: "1",
      clientShare: "9.9999999",
      freelancerShare: "0.0000001",
      rationale: "Tampered rationale",
      resolvedAt: new Date("2026-12-18T01:00:00.000Z"),
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(replay.txHash).toBe("tx_abc");
    expect(replay.clientShareBase).toBe("40000000");
    expect(replay.rationale).toBe("Partial delivery verified against evidence ev_1");
  });

  describe("GET /api/disputes/:id/resolution", () => {
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      const { disputesRouter } = await import("../routes/disputes");
      const { errorHandler } = await import("../middleware/errorHandler");
      const { jsonReplacer } = await import("../lib/json");

      const app = express();
      app.set("json replacer", jsonReplacer);
      app.use(express.json());
      app.use("/api/disputes", disputesRouter);
      app.use(errorHandler);

      await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    });

    beforeEach(() => {
      h.dispute.findUnique.mockReset();
      h.user.findUnique.mockReset();
      h.user.findUnique.mockImplementation(({ where }: { where: { stellarAddress: string } }) =>
        Promise.resolve({
          id: `u_${where.stellarAddress}`,
          stellarAddress: where.stellarAddress,
          sessions: [{ tokenVersion: 0 }],
        }),
      );
    });

    it("authorizes participants and arbitrators and rejects outsiders", async () => {
      h.dispute.findUnique.mockResolvedValue({
        id: "d_1",
        job: {
          client: { stellarAddress: CLIENT },
          freelancer: { stellarAddress: FREELANCER },
        },
        resolution: {
          id: "res_1",
          disputeId: "d_1",
          clientShareBase: "40000000",
          freelancerShareBase: "60000000",
          rationale: "Split 40/60",
        },
      });

      const unauth = await fetch(`${baseUrl}/api/disputes/d_1/resolution`);
      expect(unauth.status).toBe(401);

      const outsiderRes = await fetch(`${baseUrl}/api/disputes/d_1/resolution`, {
        headers: { Authorization: `Bearer ${await tokenFor(OUTSIDER)}` },
      });
      expect(outsiderRes.status).toBe(403);

      const clientRes = await fetch(`${baseUrl}/api/disputes/d_1/resolution`, {
        headers: { Authorization: `Bearer ${await tokenFor(CLIENT)}` },
      });
      expect(clientRes.status).toBe(200);
      const body = (await clientRes.json()) as any;
      expect(body.rationale).toBe("Split 40/60");

      const arbRes = await fetch(`${baseUrl}/api/disputes/d_1/resolution`, {
        headers: { Authorization: `Bearer ${await tokenFor(ARBITRATOR)}` },
      });
      expect(arbRes.status).toBe(200);
    });
  });
});
