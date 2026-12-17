#!/usr/bin/env node
/**
 * Offline deployment/configuration preflight (issue #558).
 *
 * Usage:
 *   node scripts/preflight.mjs \
 *     --env-file backend/.env.contracts \
 *     --deployments deployments/testnet.json \
 *     [--require-network testnet]
 *
 * Validates contract IDs (format + distinctness), that the deployment record
 * matches the environment, and that the configured network matches. Never
 * prints secret values. Exit code 0 means valid; 1 means at least one problem.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function arg(name, fallback = "") {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] ? args[index + 1] : fallback;
}

const envFile = arg("--env-file");
const deploymentsFile = arg("--deployments");
const requireNetwork = arg("--require-network");

function parseEnvFile(file) {
  const env = {};
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

const errors = [];
const env = envFile ? parseEnvFile(envFile) : process.env;
const isContractId = (value) => /^C[A-Z2-7]{55}$/.test(value);
const isAccountId = (value) => /^G[A-Z2-7]{55}$/.test(value);

const contractFields = [
  ["ESCROW_CONTRACT_ID", true],
  ["DISPUTE_CONTRACT_ID", true],
  ["REPUTATION_CONTRACT_ID", true],
  ["USDC_CONTRACT_ID", false],
  ["XLM_CONTRACT_ID", false],
];

const seen = new Map();
for (const [field, required] of contractFields) {
  const value = (env[field] ?? "").trim();
  if (!value) {
    if (required) errors.push(`${field}: required but empty`);
    continue;
  }
  if (!isContractId(value)) errors.push(`${field}: not a valid contract strkey (C...)`);
  if (seen.has(value)) {
    errors.push(`${field}: duplicates ${seen.get(value)} (${value})`);
  } else {
    seen.set(value, field);
  }
}
if (!(env.USDC_CONTRACT_ID ?? "").trim() && !(env.XLM_CONTRACT_ID ?? "").trim()) {
  errors.push("USDC_CONTRACT_ID: set USDC_CONTRACT_ID or XLM_CONTRACT_ID");
}

for (const field of ["ARBITRATOR_ADDRESSES", "INDEXER_ADMIN_ADDRESSES"]) {
  for (const address of (env[field] ?? "").split(",").map((v) => v.trim()).filter(Boolean)) {
    if (!isAccountId(address)) errors.push(`${field}: invalid Stellar account address ${address}`);
  }
}

if (requireNetwork && env.STELLAR_NETWORK && env.STELLAR_NETWORK !== requireNetwork) {
  errors.push(`STELLAR_NETWORK: expected ${requireNetwork}, got ${env.STELLAR_NETWORK}`);
}

if (deploymentsFile && existsSync(deploymentsFile)) {
  let record;
  try {
    record = JSON.parse(readFileSync(deploymentsFile, "utf8"));
  } catch (err) {
    errors.push(`${deploymentsFile}: invalid JSON (${err.message})`);
  }
  if (record) {
    for (const [envKey, recordKey] of [
      ["ESCROW_CONTRACT_ID", "escrow_contract_id"],
      ["DISPUTE_CONTRACT_ID", "dispute_contract_id"],
      ["REPUTATION_CONTRACT_ID", "reputation_contract_id"],
    ]) {
      const deployed = String(record[recordKey] ?? "");
      const configured = (env[envKey] ?? "").trim();
      if (deployed && configured && configured !== deployed) {
        errors.push(`${envKey}: ${configured} does not match deployment record ${deployed}`);
      }
      if (deployed && !configured) errors.push(`${envKey}: missing but deployment record has ${deployed}`);
    }
    if (requireNetwork && record.network && record.network !== requireNetwork) {
      errors.push(`${deploymentsFile}: network ${record.network} does not match ${requireNetwork}`);
    }
  }
} else if (deploymentsFile) {
  errors.push(`${deploymentsFile}: deployment record not found`);
}

if (errors.length > 0) {
  console.error(`Preflight failed (${errors.length} problem${errors.length === 1 ? "" : "s"}):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log("Preflight passed: configuration and deployment record are consistent.");
