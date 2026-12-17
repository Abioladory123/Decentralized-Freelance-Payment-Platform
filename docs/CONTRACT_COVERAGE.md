# Contract Coverage Reporting (Issue #557)

Soroban contract tests (escrow, dispute, reputation) are instrumented with
`cargo-llvm-cov` in CI. The job produces an lcov report, an HTML report and
per-contract lcov files, uploads them as workflow artifacts and Codecov
(flag `contracts`), and fails when coverage is below the documented baseline.

## Local commands

```bash
rustup component add llvm-tools-preview
cargo install cargo-llvm-cov --locked

# Same gate as CI (defaults: 60% lines, 55% functions)
./scripts/coverage_contracts.sh

# Workspace summary only (no HTML/per-crate reports)
./scripts/coverage_contracts.sh --summary

# Run a single crate's tests with coverage
cd contracts
cargo llvm-cov -p escrow --all-targets --ignore-filename-regex '(contracts/interface/|/tests/|/src/test\.rs$)'
```

## Baseline and thresholds

| Crate | Initial line gate | Notes |
|-------|-------------------|-------|
| `escrow` | 60% workspace floor | Critical branches: pause/unpause, admin/config, reclaim/resolve edge cases, TTL |
| `dispute` | 60% workspace floor | Panel/threshold, approve/arbitrate, pause |
| `reputation` | 60% workspace floor | Anti-spam weighting, ratings, errors |
| `interface` | Excluded | ABI/trait definitions only, no executable bytecode |

The workspace gate is `CONTRACT_COVERAGE_MIN_LINES=60` and
`CONTRACT_COVERAGE_MIN_FUNCTIONS=55`. Both are implementation baselines for CI
and are intentionally visible in the workflow and script; raise them as the
baseline improves. Per-crate lcov files are emitted so reviewers can see each
contract separately.

## Exclusions

Only test harness and non-executable ABI files are excluded:

- `contracts/interface/**` — shared types/traits, no contract logic.
- `contracts/*/tests/**` and `contracts/*/src/test.rs` — test harness code.

No escrow, dispute or reputation production source file is excluded.

## CI

`.github/workflows/ci.yml` → `contracts` job runs the coverage step after unit
tests, enforces the line/function gate, uploads `contracts/target/coverage/**`
and `lcov.info` to Codecov. CI coverage is not allowed to drop below the
baseline silently.
