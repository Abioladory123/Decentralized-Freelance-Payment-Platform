#!/usr/bin/env node
/**
 * Idempotent seed data for the load/soak suite (issue #559).
 * Usage: node scripts/load/seed.mjs
 * Requires DATABASE_URL (backend/.env is loaded when present).
 */
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

// Load backend/.env when present (dotenv lives in backend/node_modules).
try {
  const requireFromBackend = createRequire(path.resolve(repoRoot, "backend/package.json"));
  try {
    requireFromBackend("dotenv").config({ path: path.resolve(repoRoot, "backend/.env") });
  } catch {
    // dotenv is optional for seeding; environment may already provide DATABASE_URL.
  }
} catch {
  // ignore
}

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required to seed load-test data.");
  process.exit(1);
}

const require = createRequire(path.resolve(repoRoot, "backend/package.json"));
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();

const CLIENT_ADDRESS = "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B";
const FREELANCER_ADDRESS = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const JOB_COUNT = Number(process.env.LOAD_SEED_JOBS ?? 60);
const FIRST_ESCROW_ID = 990001n;

async function main() {
  const client = await prisma.user.upsert({
    where: { stellarAddress: CLIENT_ADDRESS },
    update: { displayName: "Load Client" },
    create: { stellarAddress: CLIENT_ADDRESS, displayName: "Load Client" },
  });
  const freelancer = await prisma.user.upsert({
    where: { stellarAddress: FREELANCER_ADDRESS },
    update: { displayName: "Load Freelancer" },
    create: { stellarAddress: FREELANCER_ADDRESS, displayName: "Load Freelancer" },
  });

  const jobIds = [];
  for (let i = 0; i < JOB_COUNT; i++) {
    const escrowId = FIRST_ESCROW_ID + BigInt(i);
    const existing = await prisma.job.findUnique({ where: { escrowId } });
    if (existing) {
      jobIds.push(existing.id);
      continue;
    }
    const job = await prisma.job.create({
      data: {
        escrowId,
        title: `Load test job ${i + 1}`,
        description: "Seeded job for load and soak testing. Safe to delete.",
        status: i % 4 === 0 ? "COMPLETED" : "FUNDED",
        asset: "XLM",
        totalAmount: "10",
        clientId: client.id,
        freelancerId: freelancer.id,
        milestones: {
          create: [
            { index: 0, amount: "5", status: i % 4 === 0 ? "RELEASED" : "PENDING", description: "Milestone 1" },
            { index: 1, amount: "5", status: i % 4 === 0 ? "RELEASED" : "PENDING", description: "Milestone 2" },
          ],
        },
      },
    });
    jobIds.push(job.id);
  }

  // Healthy indexer cursor so /health reports ok during load tests.
  await prisma.indexerCursor.upsert({
    where: { id: "main" },
    update: { lastLedger: 100, updatedAt: new Date() },
    create: { id: "main", lastLedger: 100 },
  });

  const state = {
    clientAddress: CLIENT_ADDRESS,
    freelancerAddress: FREELANCER_ADDRESS,
    escrowId: FIRST_ESCROW_ID.toString(),
    jobId: jobIds[0],
    jobIds,
    seededJobs: jobIds.length,
  };
  writeFileSync(path.join(__dirname, ".seed.json"), JSON.stringify(state, null, 2));
  console.log(`Seeded ${jobIds.length} jobs (escrow ${state.escrowId}, job ${state.jobId}).`);
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
