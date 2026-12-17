#!/usr/bin/env node
/**
 * Depot CI workflow definition.
 *
 * Holds the workflow that mirrors the test/lint jobs of
 * `.github/workflows/ci.yml` under `.depot/workflows/ci.yml`. The GitHub
 * Actions workflow stays intact and keeps running in parallel.
 *
 * Run with `node scripts/depot_ci_workflow.mjs --write` to regenerate
 * `.depot/workflows/ci.yml`; run without flags to print it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const WORKFLOW_PATH = path.join(ROOT, ".depot", "workflows", "ci.yml");

export const workflowYaml = `name: CI (Depot)

# Depot CI copy of the test/lint jobs in \`.github/workflows/ci.yml\`. The GitHub
# Actions workflow stays intact and keeps running in parallel.
#
# Differences from \`.github/workflows/ci.yml\`:
# - Runners use the Depot CI sandbox label \`depot-ubuntu-24.04\` (same Ubuntu
#   24.04 image as \`ubuntu-latest\`, on Depot compute).
# - No credentials and no publish steps: the Codecov uploads (they need a
#   repository secret), the coverage/artifact uploads, the Docker image build
#   job, the dependency audit job and the wasm/stellar-cli build (its
#   \`attestations: read\` permission is not supported by Depot CI) are omitted.
# - The backend Postgres service uses trust auth for the throwaway local
#   database instead of a hard-coded credential.
#
# Enforced conventions follow CONTRIBUTING.md → CI workflows: every action is
# pinned to a full commit SHA with the version in a trailing comment, and
# permissions are scoped to \`contents: read\`.
permissions:
  contents: read

on:
  push:
    branches: [main, integration/staging]
  pull_request:
    branches: [main, integration/staging]

jobs:
  contracts:
    name: Contracts – fmt, clippy, test
    runs-on: depot-ubuntu-24.04
    defaults:
      run:
        working-directory: contracts
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0

      - uses: dtolnay/rust-toolchain@b725eda525362e7cf34af9a7243cac1e3f01a7ec # stable branch head, 2026-10-16
        with:
          # The \`stable\` branch's action.yml defaults the toolchain to
          # \`stable\`; once pinned by SHA, say it outright.
          toolchain: stable
          components: rustfmt, clippy

      - uses: Swatinem/rust-cache@6323deb102c322ba6fcbdcafc7e3dddab59af2b6 # v2.9.2
        with:
          workspaces: contracts

      - name: Format
        run: cargo fmt --all -- --check

      - name: Clippy
        run: cargo clippy --all-targets -- -D warnings

      - name: Test
        run: cargo test

  frontend:
    name: Frontend – lint, typecheck, test, coverage, build
    runs-on: depot-ubuntu-24.04
    defaults:
      run:
        working-directory: frontend
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0

      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: 20
          cache: npm
          cache-dependency-path: frontend/package-lock.json

      - run: npm ci
      - run: npm run lint
      - run: npx tsc --noEmit
      - run: npm run test:coverage
      - run: npm run build

  backend:
    name: Backend – typecheck, migrations, test & coverage
    runs-on: depot-ubuntu-24.04
    defaults:
      run:
        working-directory: backend
    # \`backend/Dockerfile\` runs \`prisma migrate deploy\` when the container
    # starts, so a broken or drifted migration is otherwise only discovered in
    # production. A real Postgres lets us apply the committed migrations and
    # prove they reproduce \`schema.prisma\` exactly.
    services:
      postgres:
        image: postgres:16-alpine
        env:
          POSTGRES_USER: postgres
          POSTGRES_DB: freelance_stellar
          # Throwaway local database for this job only; no credential needed.
          POSTGRES_HOST_AUTH_METHOD: trust
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U postgres -d freelance_stellar"
          --health-interval 5s
          --health-timeout 5s
          --health-retries 12
    env:
      DATABASE_URL: postgresql://postgres@localhost:5432/freelance_stellar
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0

      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: 20
          cache: npm
          cache-dependency-path: backend/package-lock.json

      - run: npm ci
      - run: npx prisma generate

      # Issue #551: fail when contract event definitions, docs/EVENTS.md, the
      # backend indexer mappings or README contract test counts drift apart.
      - name: Contract event docs drift check
        run: node ../scripts/check_docs.mjs

      # Issue #549: validate the committed deployment record and the complete
      # evidence sample so manifest schema/evidence cannot silently regress.
      - name: Verify deployment manifests
        run: |
          node ../scripts/verify_deployment.mjs --manifest ../deployments/testnet.json
          node ../scripts/verify_deployment.mjs --manifest ../deployments/testnet.example.json --profile testnet --require-evidence

      # Apply every committed migration to an empty database. A migration that
      # does not run (broken SQL, a bad ordering) fails the build here, exactly
      # as it would fail the container's start-up command (#53).
      - name: Apply migrations
        run: npx prisma migrate deploy

      # \`--exit-code\` makes \`migrate diff\` exit non-zero when the migration
      # history and \`schema.prisma\` disagree, so editing the schema without a
      # matching migration fails instead of reaching production as drift.
      - name: Migrations reproduce the schema (drift check)
        run: >-
          npx prisma migrate diff
          --from-url "$DATABASE_URL"
          --to-schema-datamodel prisma/schema.prisma
          --exit-code

      - run: npx tsc --noEmit
      - run: npm run test:coverage
`;

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  if (process.argv.includes("--write")) {
    mkdirSync(path.dirname(WORKFLOW_PATH), { recursive: true });
    writeFileSync(WORKFLOW_PATH, workflowYaml);
    console.log(`Wrote ${path.relative(ROOT, WORKFLOW_PATH)}`);
  } else {
    process.stdout.write(workflowYaml);
  }
}
